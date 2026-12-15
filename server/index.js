'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const { WSServer } = require('./ws');
const { getOrCreateTlsCredentials } = require('./tls');
const { db } = require('./db');
const { generateId, computeMultiplayerEloDeltas } = require('./auth');
const { createApiHandler } = require('./api');
const { Okey101Game } = require('./engine/game');
const { executeSmartBotTurn, chooseSmartDiscard } = require('./engine/bot');

const IS_CLOUD =
  Boolean(process.env.RENDER) ||
  Boolean(process.env.KOYEB_APP_NAME) ||
  Boolean(process.env.FLY_APP_NAME) ||
  process.env.NODE_ENV === 'production' ||
  process.env.USE_HTTPS === 'false' ||
  (Boolean(process.env.PORT) && process.env.USE_HTTPS !== 'true');

let activePort = Number(process.env.PORT) || (IS_CLOUD ? 8080 : 443);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const CERTS_DIR = path.join(__dirname, '..', 'certs');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const BOT_NAMES = ['Usta Bot', 'Kıraathane Bot', 'Okey Bot', 'Çaycı Bot'];
const VALID_AVATARS = ['tea', 'crown', 'cat', 'coffee'];

function getLanUrls(port, useHttps) {
  const ifaces = os.networkInterfaces();
  const urls = [];
  const proto = useHttps ? 'https' : 'http';
  const defaultPort = useHttps ? 443 : 80;
  const portSuffix = port === defaultPort ? '' : `:${port}`;
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        urls.push({ name, ip: iface.address, url: `${proto}://${iface.address}${portSuffix}` });
      }
    }
  }
  urls.sort((a, b) => {
    const score = ip => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : 2);
    return score(a.ip) - score(b.ip);
  });
  return urls;
}

function sanitizeName(name) {
  const clean = String(name || '').trim().slice(0, 18);
  return clean || `Player ${Math.floor(100 + Math.random() * 900)}`;
}

function sanitizeRoomName(name) {
  const clean = String(name || '').trim().slice(0, 28);
  return clean || '101 Okey Table';
}

function sanitizeAvatar(avatar) {
  return VALID_AVATARS.includes(avatar) ? avatar : VALID_AVATARS[0];
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) {
    code += chars[bytes[i] % chars.length];
  }
  return code;
}

// === Multi-Room Manager ===
const rooms = new Map(); // roomId -> Room
const socketSession = new Map(); // socket.id -> { token, roomId, name, avatar, userId, photoUrl, country, isAdmin }

function kickUserSessions(userId, exceptSocketId = null) {
  if (!userId) return;
  for (const [sockId, sess] of socketSession.entries()) {
    if (sess.userId === userId && sockId !== exceptSocketId) {
      const sock = wss.clients.get(sockId);
      if (sock) {
        sock.emitEvent('session_kicked', {});
        sock.close();
      }
    }
  }
}

function getOnlineUserStatus(userId) {
  for (const sess of socketSession.values()) {
    if (sess.userId === userId) {
      const room = sess.roomId ? rooms.get(sess.roomId) : null;
      return {
        online: true,
        roomId: room ? room.id : null,
        roomName: room ? room.name : null
      };
    }
  }
  return { online: false, roomId: null, roomName: null };
}

function sendFriendInvite(fromUser, friendId, roomId) {
  const room = rooms.get(roomId);
  if (!room) return false;
  let sent = false;
  for (const [sockId, sess] of socketSession.entries()) {
    if (sess.userId === friendId) {
      const sock = wss.clients.get(sockId);
      if (sock) {
        sock.emitEvent('friend_invite', {
          fromUsername: fromUser.username,
          roomId: room.id,
          roomName: room.name,
          hasPassword: room.password.length > 0
        });
        sent = true;
      }
    }
  }
  return sent;
}

function closeRoomById(roomId) {
  const room = rooms.get(roomId);
  if (!room) return false;
  for (const [sockId, sess] of socketSession.entries()) {
    if (sess.roomId === roomId) {
      sess.roomId = null;
      const sock = wss.clients.get(sockId);
      if (sock) {
        sock.emitEvent('room_closed_by_admin', {});
        sock.emitEvent('left_room', {});
      }
    }
  }
  room.destroy();
  rooms.delete(roomId);
  broadcastRoomsList();
  return true;
}

function syncUserProfileInRooms(updatedUser) {
  if (!updatedUser) return;
  for (const sess of socketSession.values()) {
    if (sess.userId === updatedUser.id) {
      sess.name = updatedUser.username;
      sess.avatar = updatedUser.avatar;
      sess.photoUrl = updatedUser.photo_url || null;
      sess.country = updatedUser.country || 'AZ';
    }
  }
  for (const room of rooms.values()) {
    let changed = false;
    for (const s of room.seats) {
      if (s && s.userId === updatedUser.id) {
        s.name = updatedUser.username;
        s.avatar = updatedUser.avatar;
        s.photoUrl = updatedUser.photo_url || null;
        s.country = updatedUser.country || 'AZ';
        changed = true;
      }
    }
    for (const sp of room.spectators.values()) {
      if (sp.userId === updatedUser.id) {
        sp.name = updatedUser.username;
        sp.avatar = updatedUser.avatar;
        sp.photoUrl = updatedUser.photo_url || null;
        sp.country = updatedUser.country || 'AZ';
        changed = true;
      }
    }
    if (changed) room.broadcastState();
  }
}

/**
 * Q11, Q12, Q13, Q14: Record official stats, ELO rating, and match history
 * ONLY when all 4 seats are registered human players (no bots, no guests).
 */
async function recordMatchStatsIfEligible(room) {
  try {
    if (!room || room.game.status !== 'match_end') return;
    if (room.seats.some(s => !s || s.isBot || !s.userId)) return;

    const users = [];
    for (let i = 0; i < 4; i++) {
      const u = await db.findUserById(room.seats[i].userId);
      if (!u) return;
      users.push(u);
    }

    const totalScores = room.game.totalScores;
    const ranked = [0, 1, 2, 3]
      .map(seat => ({
        seat,
        userId: users[seat].id,
        username: users[seat].username,
        elo: users[seat].elo ?? 1000,
        score: totalScores[seat]
      }))
      .sort((a, b) => a.score - b.score);

    const eloDeltas = computeMultiplayerEloDeltas(ranked);
    const winnerSeat = ranked[0].seat;
    const winnerPartner = room.game.settings.teamMode === 'esli' ? (winnerSeat + 2) % 4 : null;

    // Count Okey finishes & total in-round penalties per seat across the match
    const okeyFinishes = [0, 0, 0, 0];
    const totalPenalties = [0, 0, 0, 0];
    for (const r of room.game.roundHistory) {
      if (r.endedWithOkey && r.winnerSeat !== null) okeyFinishes[r.winnerSeat]++;
      if (Array.isArray(r.handDetails)) {
        for (const hd of r.handDetails) {
          totalPenalties[hd.seat] += hd.inRoundPenalties || 0;
        }
      }
    }

    const playersJson = [];
    for (let seat = 0; seat < 4; seat++) {
      const u = users[seat];
      const isWin = seat === winnerSeat || seat === winnerPartner;
      const delta = eloDeltas[u.id] || 0;
      const newElo = Math.max(100, (u.elo ?? 1000) + delta);
      const score = totalScores[seat];
      const bestScore = u.best_score === null || u.best_score === undefined ? score : Math.min(u.best_score, score);

      await db.updateUser(u.id, {
        elo: newElo,
        games_played: (u.games_played || 0) + 1,
        wins: (u.wins || 0) + (isWin ? 1 : 0),
        losses: (u.losses || 0) + (isWin ? 0 : 1),
        okey_finishes: (u.okey_finishes || 0) + okeyFinishes[seat],
        total_penalties: (u.total_penalties || 0) + totalPenalties[seat],
        best_score: bestScore
      });

      playersJson.push({
        seat,
        userId: u.id,
        username: u.username,
        score,
        eloDelta: delta,
        isWinner: isWin
      });
    }

    await db.createMatch({
      id: generateId('mch'),
      room_name: room.name,
      team_mode: room.game.settings.teamMode,
      rounds_played: room.game.roundNumber,
      winner_user_id: users[winnerSeat].id,
      players_json: playersJson,
      created_at: Date.now()
    });
  } catch (err) {
    console.error('[MATCH STATS ERROR]', err);
  }
}

class Room {
  constructor(id, name, password = '') {
    this.id = id;
    this.name = sanitizeRoomName(name);
    this.password = String(password || '').trim().slice(0, 32);
    this.createdAt = Date.now();

    this.game = new Okey101Game({ teamMode: 'tekli', totalRounds: 5, turnSeconds: 30 });
    this.seats = [null, null, null, null];
    this.spectators = new Map(); // token -> { token, name, avatar, connected, socketId }
    this.mutedTokens = new Set(); // tokens muted by host
    this.chatHistory = [];

    this.hostToken = null;
    this.turnTimerHandle = null;
    this.botTimerHandle = null;
    this.cleanupTimerHandle = null;
    this.turnDeadline = null;
    this.pausedRemainingMs = null;
  }

  getSummary() {
    const humanSeats = this.seats.filter(s => s && !s.isBot).length;
    const botSeats = this.seats.filter(s => s && s.isBot).length;
    const connectedSpecs = Array.from(this.spectators.values()).filter(sp => sp.connected).length;
    return {
      id: this.id,
      name: this.name,
      hasPassword: this.password.length > 0,
      status: this.game.status,
      playerCount: humanSeats + botSeats,
      humanCount: humanSeats,
      botCount: botSeats,
      spectatorCount: connectedSpecs,
      teamMode: this.game.settings.teamMode,
      totalRounds: this.game.settings.totalRounds
    };
  }

  findSeatByToken(token) {
    return this.seats.findIndex(s => s && s.token === token);
  }

  hasConnectedHumans() {
    const inSeats = this.seats.some(s => s && !s.isBot && s.connected);
    if (inSeats) return true;
    for (const sp of this.spectators.values()) {
      if (sp.connected) return true;
    }
    return false;
  }

  ensureHost() {
    const hostSeat = this.findSeatByToken(this.hostToken);
    if (hostSeat !== -1 && !this.seats[hostSeat].isBot && this.seats[hostSeat].connected) return;
    if (this.hostToken && this.spectators.has(this.hostToken) && this.spectators.get(this.hostToken).connected) return;

    for (const s of this.seats) {
      if (s && !s.isBot && s.connected) {
        this.hostToken = s.token;
        return;
      }
    }
    for (const sp of this.spectators.values()) {
      if (sp.connected) {
        this.hostToken = sp.token;
        return;
      }
    }
  }

  clearTimers() {
    if (this.turnTimerHandle) {
      clearTimeout(this.turnTimerHandle);
      this.turnTimerHandle = null;
    }
    if (this.botTimerHandle) {
      clearTimeout(this.botTimerHandle);
      this.botTimerHandle = null;
    }
  }

  destroy() {
    this.clearTimers();
    if (this.cleanupTimerHandle) {
      clearTimeout(this.cleanupTimerHandle);
      this.cleanupTimerHandle = null;
    }
  }

  scheduleCleanupIfEmpty() {
    if (this.hasConnectedHumans()) {
      if (this.cleanupTimerHandle) {
        clearTimeout(this.cleanupTimerHandle);
        this.cleanupTimerHandle = null;
      }
      return;
    }
    if (!this.cleanupTimerHandle) {
      this.cleanupTimerHandle = setTimeout(() => {
        if (!this.hasConnectedHumans()) {
          this.destroy();
          rooms.delete(this.id);
          broadcastRoomsList();
        }
      }, 60000);
      if (this.cleanupTimerHandle.unref) this.cleanupTimerHandle.unref();
    }
  }

  broadcastEvent(event, data) {
    for (const [socketId, sess] of socketSession.entries()) {
      if (sess.roomId !== this.id) continue;
      const sock = wss.clients.get(socketId);
      if (sock) sock.emitEvent(event, data);
    }
  }

  getLobbyPayload() {
    return {
      roomId: this.id,
      roomName: this.name,
      hasPassword: this.password.length > 0,
      seats: this.seats.map((s, idx) =>
        s
          ? {
              seat: idx,
              name: s.name,
              avatar: s.avatar,
              photoUrl: s.photoUrl || null,
              country: s.country || null,
              userId: s.userId || null,
              isBot: s.isBot,
              connected: s.connected,
              isHost: s.token === this.hostToken,
              isMuted: this.mutedTokens.has(s.token)
            }
          : null
      ),
      spectators: Array.from(this.spectators.values())
        .filter(sp => sp.connected)
        .map(sp => ({
          name: sp.name,
          avatar: sp.avatar,
          photoUrl: sp.photoUrl || null,
          userId: sp.userId || null,
          isHost: sp.token === this.hostToken
        })),
      lanUrls: IS_CLOUD ? [] : getLanUrls(activePort, !IS_CLOUD),
      isCloud: IS_CLOUD,
      port: activePort,
      turnRemainingMs: this.turnDeadline ? Math.max(0, this.turnDeadline - Date.now()) : null,
      pausedRemainingMs: this.pausedRemainingMs
    };
  }

  emitStateToSocket(socket, token) {
    const viewerSeat = this.findSeatByToken(token);
    const seatOrNull = viewerSeat !== -1 ? viewerSeat : null;
    socket.emitEvent('state_update', {
      me: {
        token,
        seat: seatOrNull,
        isHost: token === this.hostToken,
        isSpectator: seatOrNull === null
      },
      lobby: this.getLobbyPayload(),
      game: this.game.getStateForViewer(seatOrNull)
    });
  }

  broadcastState() {
    for (const [socketId, sess] of socketSession.entries()) {
      if (sess.roomId !== this.id) continue;
      const sock = wss.clients.get(socketId);
      if (sock) this.emitStateToSocket(sock, sess.token);
    }
  }

  scheduleTurnAndBots(customDelayMs = null) {
    this.clearTimers();
    this.turnDeadline = null;

    if (this.game.status !== 'playing' || this.game.paused) return;

    const activeSeat = this.game.currentTurn;
    const occupant = this.seats[activeSeat];

    if (occupant && occupant.isBot) {
      const delay = 1000 + Math.floor(Math.random() * 450);
      this.botTimerHandle = setTimeout(() => {
        this.botTimerHandle = null;
        if (this.game.status !== 'playing' || this.game.paused || this.game.currentTurn !== activeSeat) return;
        const actions = executeSmartBotTurn(this.game, activeSeat);
        for (const act of actions) {
          if (act.result && act.result.penaltyTriggered) {
            this.broadcastEvent('game_event', {
              type: 'penalty',
              seat: activeSeat,
              amount: 101,
              reason: 'playable_discard'
            });
          }
        }
        this.broadcastState();
        this.scheduleTurnAndBots();
      }, delay);
      return;
    }

    if (this.game.settings.turnSeconds > 0) {
      const durationMs = customDelayMs !== null ? customDelayMs : this.game.settings.turnSeconds * 1000;
      this.turnDeadline = Date.now() + durationMs;
      this.turnTimerHandle = setTimeout(() => {
        this.turnTimerHandle = null;
        this.handleTurnTimeout(activeSeat);
      }, durationMs);
    }
  }

  handleTurnTimeout(seat) {
    if (this.game.status !== 'playing' || this.game.paused || this.game.currentTurn !== seat) return;

    if (this.game.turnPhase === 'draw') {
      this.game.drawFromDeck(seat);
    }
    if (this.game.status === 'playing' && this.game.currentTurn === seat) {
      if (
        this.game.pickedDiscardTileId !== null &&
        this.game.hands[seat].some(t => t.id === this.game.pickedDiscardTileId)
      ) {
        this.game.returnPickedDiscard(seat);
        if (this.game.status === 'playing') {
          this.game.drawFromDeck(seat);
        }
      }
      if (this.game.status === 'playing' && this.game.hands[seat].length > 0) {
        const tile = chooseSmartDiscard(this.game, seat);
        const res = this.game.discardTile(seat, tile.id);
        this.broadcastEvent('game_event', {
          type: 'timeout_discard',
          seat,
          tile,
          penaltyTriggered: res.penaltyTriggered || null
        });
      }
    }

    this.broadcastState();
    this.scheduleTurnAndBots();
  }
}

function getRoomsList() {
  return Array.from(rooms.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(r => r.getSummary());
}

function broadcastRoomsList() {
  wss.broadcast('rooms_list', {
    rooms: getRoomsList(),
    isCloud: IS_CLOUD,
    lanUrls: IS_CLOUD ? [] : getLanUrls(activePort, !IS_CLOUD),
    port: activePort
  });
}

function getRoomForSocket(socket) {
  const sess = socketSession.get(socket.id);
  if (!sess || !sess.roomId) return { sess, room: null };
  return { sess, room: rooms.get(sess.roomId) || null };
}

function leaveCurrentRoom(socket, isDisconnect = false) {
  const { sess, room } = getRoomForSocket(socket);
  if (!sess || !room) return;

  const sIdx = room.findSeatByToken(sess.token);
  if (sIdx !== -1 && room.seats[sIdx].socketId === socket.id) {
    if (!isDisconnect && room.game.status === 'lobby') {
      room.seats[sIdx] = null;
    } else {
      room.seats[sIdx].connected = false;
      room.seats[sIdx].socketId = null;
    }
  } else if (room.spectators.has(sess.token) && room.spectators.get(sess.token).socketId === socket.id) {
    if (!isDisconnect) {
      room.spectators.delete(sess.token);
    } else {
      room.spectators.get(sess.token).connected = false;
      room.spectators.get(sess.token).socketId = null;
    }
  }

  sess.roomId = null;
  room.ensureHost();
  room.broadcastState();
  room.scheduleCleanupIfEmpty();
  broadcastRoomsList();
}

function joinRoomInternal(socket, room, token, name, avatar, account = null) {
  const sess = socketSession.get(socket.id) || {
    token,
    roomId: null,
    name,
    avatar,
    userId: account?.id || null,
    photoUrl: account?.photo_url || null,
    country: account?.country || null,
    isAdmin: Boolean(account?.is_admin)
  };
  if (sess.roomId && sess.roomId !== room.id) {
    leaveCurrentRoom(socket, false);
  }
  sess.token = token;
  sess.name = account ? account.username : name;
  sess.avatar = account ? account.avatar : avatar;
  if (account) {
    sess.userId = account.id;
    sess.photoUrl = account.photo_url || null;
    sess.country = account.country || null;
    sess.isAdmin = Boolean(account.is_admin);
  }
  sess.roomId = room.id;
  socketSession.set(socket.id, sess);

  const existingSeat = room.findSeatByToken(token);
  if (existingSeat !== -1) {
    room.seats[existingSeat].connected = true;
    room.seats[existingSeat].socketId = socket.id;
    room.seats[existingSeat].name = sess.name;
    room.seats[existingSeat].avatar = sess.avatar;
    room.seats[existingSeat].userId = sess.userId;
    room.seats[existingSeat].photoUrl = sess.photoUrl;
    room.seats[existingSeat].country = sess.country;
  } else {
    let seated = false;
    if (room.game.status === 'lobby') {
      // First try empty seat, then replace a bot seat so joining humans can always sit!
      let targetIdx = room.seats.findIndex(s => s === null);
      if (targetIdx === -1) {
        targetIdx = room.seats.findIndex(s => s && s.isBot);
      }
      if (targetIdx !== -1) {
        room.seats[targetIdx] = {
          token,
          name: sess.name,
          avatar: sess.avatar,
          userId: sess.userId,
          photoUrl: sess.photoUrl,
          country: sess.country,
          isBot: false,
          connected: true,
          socketId: socket.id
        };
        room.spectators.delete(token);
        seated = true;
      }
    }
    if (!seated) {
      room.spectators.set(token, {
        token,
        name: sess.name,
        avatar: sess.avatar,
        userId: sess.userId,
        photoUrl: sess.photoUrl,
        country: sess.country,
        connected: true,
        socketId: socket.id
      });
    }
  }

  room.ensureHost();
  room.scheduleCleanupIfEmpty();
  socket.emitEvent('chat_history', room.chatHistory);
  room.broadcastState();
  broadcastRoomsList();
}

const handleApi = createApiHandler({
  rooms,
  kickUserSessions,
  getOnlineUserStatus,
  sendFriendInvite,
  closeRoomById,
  syncUserProfileInRooms
});

// === HTTP / HTTPS Server ===
function requestHandler(req, res) {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }

  if (urlPath.startsWith('/api/')) {
    handleApi(req, res);
    return;
  }

  let safePath = path.normalize(urlPath === '/' ? '/index.html' : urlPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

let server;
if (IS_CLOUD) {
  server = http.createServer(requestHandler);
} else {
  const tlsCreds = getOrCreateTlsCredentials(
    CERTS_DIR,
    getLanUrls(activePort, true).map(u => u.ip)
  );
  server = https.createServer(tlsCreds, requestHandler);
}

const wss = new WSServer(server);

async function resolveAccountFromSession(sessionToken) {
  if (!sessionToken) return null;
  try {
    const user = await db.findUserBySession(sessionToken);
    if (!user || user.is_banned) return null;
    if (user.session_expires_at && Date.now() > Number(user.session_expires_at)) return null;
    return user;
  } catch (_) {
    return null;
  }
}

wss.on('connection', socket => {
  // Initial handshake: bind authenticated account if sessionToken provided + auto-reconnect
  socket.on('hello', async payload => {
    const account = await resolveAccountFromSession(payload?.sessionToken);
    const token = account ? account.id : String(payload?.token || '').trim() || `tok_${socket.id}`;
    const name = account ? account.username : sanitizeName(payload?.name);
    const avatar = account ? account.avatar : sanitizeAvatar(payload?.avatar);
    const preferredRoomId = payload?.preferredRoomId ? String(payload.preferredRoomId).trim().toUpperCase() : null;

    if (account) {
      kickUserSessions(account.id, socket.id);
    }

    socketSession.set(socket.id, {
      token,
      roomId: null,
      name,
      avatar,
      userId: account?.id || null,
      photoUrl: account?.photo_url || null,
      country: account?.country || null,
      isAdmin: Boolean(account?.is_admin)
    });

    // Check if player was already in a room (reconnect)
    for (const room of rooms.values()) {
      if (room.findSeatByToken(token) !== -1) {
        joinRoomInternal(socket, room, token, name, avatar, account);
        return;
      }
    }

    // If URL had ?room=CODE and room has no password, auto-join it!
    if (preferredRoomId && rooms.has(preferredRoomId)) {
      const target = rooms.get(preferredRoomId);
      if (!target.password) {
        joinRoomInternal(socket, target, token, name, avatar, account);
        return;
      }
    }

    socket.emitEvent('rooms_list', {
      rooms: getRoomsList(),
      isCloud: IS_CLOUD,
      lanUrls: IS_CLOUD ? [] : getLanUrls(activePort, !IS_CLOUD),
      port: activePort
    });
  });

  socket.on('list_rooms', () => {
    socket.emitEvent('rooms_list', {
      rooms: getRoomsList(),
      isCloud: IS_CLOUD,
      lanUrls: IS_CLOUD ? [] : getLanUrls(activePort, !IS_CLOUD),
      port: activePort
    });
  });

  socket.on('create_room', async payload => {
    const sess = socketSession.get(socket.id);
    const account = await resolveAccountFromSession(payload?.sessionToken);
    const token = account ? account.id : String(payload?.token || sess?.token || `tok_${socket.id}`).trim();
    const name = account ? account.username : sanitizeName(payload?.name || sess?.name);
    const avatar = account ? account.avatar : sanitizeAvatar(payload?.avatar || sess?.avatar);
    const roomName = sanitizeRoomName(payload?.roomName || `${name}'s Table`);
    const password = String(payload?.password || '').trim().slice(0, 32);

    let code = generateRoomCode();
    while (rooms.has(code)) code = generateRoomCode();

    const room = new Room(code, roomName, password);
    rooms.set(code, room);
    joinRoomInternal(socket, room, token, name, avatar, account);
  });

  socket.on('join_room', async payload => {
    const sess = socketSession.get(socket.id);
    const account = await resolveAccountFromSession(payload?.sessionToken);
    const token = account ? account.id : String(payload?.token || sess?.token || `tok_${socket.id}`).trim();
    const name = account ? account.username : sanitizeName(payload?.name || sess?.name);
    const avatar = account ? account.avatar : sanitizeAvatar(payload?.avatar || sess?.avatar);
    const roomId = String(payload?.roomId || '').trim().toUpperCase();
    const password = String(payload?.password || '').trim();

    const room = rooms.get(roomId);
    if (!room) {
      return socket.emitEvent('action_error', { error: 'room_not_found' });
    }

    // Bypass password if reconnecting to own seat
    const alreadySeated = room.findSeatByToken(token) !== -1;
    if (!alreadySeated && room.password && room.password !== password) {
      return socket.emitEvent('action_error', { error: 'wrong_password' });
    }

    joinRoomInternal(socket, room, token, name, avatar, account);
  });

  socket.on('leave_room', () => {
    leaveCurrentRoom(socket, false);
    socket.emitEvent('left_room', {});
  });

  // === Inside-Room Events ===
  socket.on('update_profile', payload => {
    const { sess, room } = getRoomForSocket(socket);
    if (!sess) return;
    sess.name = sanitizeName(payload?.name);
    sess.avatar = sanitizeAvatar(payload?.avatar);
    if (!room) return;

    const sIdx = room.findSeatByToken(sess.token);
    if (sIdx !== -1) {
      room.seats[sIdx].name = sess.name;
      room.seats[sIdx].avatar = sess.avatar;
    } else if (room.spectators.has(sess.token)) {
      room.spectators.get(sess.token).name = sess.name;
      room.spectators.get(sess.token).avatar = sess.avatar;
    }
    room.broadcastState();
  });

  socket.on('select_seat', ({ seatIndex }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    if (seatIndex < 0 || seatIndex > 3) return;
    const targetOcc = room.seats[seatIndex];

    // Allow sitting on an empty seat (in lobby) OR taking over a Bot's chair (in lobby or mid-game!)
    const canTakeBot = targetOcc && targetOcc.isBot;
    if (room.game.status === 'lobby') {
      if (targetOcc !== null && !canTakeBot) return;
    } else {
      // Mid-game: only spectators can take over a bot's chair
      if (!canTakeBot || room.findSeatByToken(sess.token) !== -1) return;
    }

    const currentSeat = room.findSeatByToken(sess.token);
    let profile = null;
    if (currentSeat !== -1) {
      profile = room.seats[currentSeat];
      room.seats[currentSeat] = null;
    } else if (room.spectators.has(sess.token)) {
      profile = room.spectators.get(sess.token);
      room.spectators.delete(sess.token);
    }
    if (!profile) return;

    room.seats[seatIndex] = {
      token: sess.token,
      name: profile.name,
      avatar: profile.avatar,
      userId: profile.userId || sess.userId || null,
      photoUrl: profile.photoUrl || sess.photoUrl || null,
      country: profile.country || sess.country || null,
      isBot: false,
      connected: true,
      socketId: socket.id
    };

    // If took over a bot mid-game on that bot's turn, switch from bot timer to human turn timer
    if (room.game.status === 'playing' && room.game.currentTurn === seatIndex) {
      room.scheduleTurnAndBots();
    }

    room.broadcastState();
    broadcastRoomsList();
  });

  socket.on('toggle_mute_player', ({ seatIndex }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken) return;
    if (seatIndex < 0 || seatIndex > 3) return;
    const target = room.seats[seatIndex];
    if (!target || target.isBot || target.token === room.hostToken) return;

    if (room.mutedTokens.has(target.token)) {
      room.mutedTokens.delete(target.token);
    } else {
      room.mutedTokens.add(target.token);
    }
    room.broadcastState();
  });

  socket.on('become_spectator', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || room.game.status !== 'lobby') return;
    const currentSeat = room.findSeatByToken(sess.token);
    if (currentSeat === -1) return;
    const profile = room.seats[currentSeat];
    room.seats[currentSeat] = null;
    room.spectators.set(sess.token, {
      token: sess.token,
      name: profile.name,
      avatar: profile.avatar,
      connected: true,
      socketId: socket.id
    });
    room.broadcastState();
    broadcastRoomsList();
  });

  socket.on('add_bot', ({ seatIndex }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken || room.game.status !== 'lobby') return;
    if (seatIndex < 0 || seatIndex > 3 || room.seats[seatIndex] !== null) return;
    room.seats[seatIndex] = {
      token: `bot_${seatIndex}_${Date.now()}`,
      name: BOT_NAMES[seatIndex],
      avatar: VALID_AVATARS[seatIndex % VALID_AVATARS.length],
      isBot: true,
      connected: true,
      socketId: null
    };
    room.broadcastState();
    broadcastRoomsList();
  });

  socket.on('remove_bot', ({ seatIndex }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken || room.game.status !== 'lobby') return;
    if (seatIndex < 0 || seatIndex > 3) return;
    if (room.seats[seatIndex] && room.seats[seatIndex].isBot) {
      room.seats[seatIndex] = null;
      room.broadcastState();
      broadcastRoomsList();
    }
  });

  socket.on('fill_bots', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken || room.game.status !== 'lobby') return;
    for (let i = 0; i < 4; i++) {
      if (room.seats[i] === null) {
        room.seats[i] = {
          token: `bot_${i}_${Date.now()}`,
          name: BOT_NAMES[i],
          avatar: VALID_AVATARS[i % VALID_AVATARS.length],
          isBot: true,
          connected: true,
          socketId: null
        };
      }
    }
    room.broadcastState();
    broadcastRoomsList();
  });

  socket.on('update_settings', settings => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken || room.game.status !== 'lobby') return;
    room.game.updateSettings(settings || {});
    room.broadcastState();
    broadcastRoomsList();
  });

  socket.on('kick_player', ({ seatIndex }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken) return;
    if (seatIndex < 0 || seatIndex > 3) return;
    const target = room.seats[seatIndex];
    if (!target || target.token === room.hostToken) return;

    if (target.socketId) {
      const targetSock = wss.clients.get(target.socketId);
      if (targetSock) {
        const targetSess = socketSession.get(target.socketId);
        if (targetSess) targetSess.roomId = null;
        targetSock.emitEvent('kicked');
        targetSock.emitEvent('left_room', {});
      }
    }

    if (room.game.status === 'lobby') {
      room.seats[seatIndex] = null;
    } else {
      room.seats[seatIndex] = {
        token: `bot_${seatIndex}_${Date.now()}`,
        name: BOT_NAMES[seatIndex],
        avatar: VALID_AVATARS[seatIndex % VALID_AVATARS.length],
        isBot: true,
        connected: true,
        socketId: null
      };
      room.scheduleTurnAndBots();
    }
    room.broadcastState();
    broadcastRoomsList();
  });

  socket.on('start_game', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken || room.game.status !== 'lobby') return;
    if (room.seats.some(s => s === null)) {
      return socket.emitEvent('action_error', { error: 'need_4_players' });
    }
    room.game.startMatch();
    room.broadcastEvent('game_event', { type: 'round_start', roundNumber: room.game.roundNumber });
    room.broadcastState();
    broadcastRoomsList();
    room.scheduleTurnAndBots();
  });

  socket.on('next_round', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken || room.game.status !== 'round_end') return;
    room.game.startNextRound();
    room.broadcastEvent('game_event', { type: 'round_start', roundNumber: room.game.roundNumber });
    room.broadcastState();
    room.scheduleTurnAndBots();
  });

  socket.on('restart_round', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken) return;
    if (room.game.status !== 'playing' && room.game.status !== 'round_end') return;
    room.game.restartCurrentRound();
    room.broadcastEvent('game_event', { type: 'round_start', roundNumber: room.game.roundNumber });
    room.broadcastState();
    room.scheduleTurnAndBots();
  });

  socket.on('toggle_pause', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken || room.game.status !== 'playing') return;
    if (!room.game.paused) {
      room.game.paused = true;
      room.pausedRemainingMs = room.turnDeadline ? Math.max(1000, room.turnDeadline - Date.now()) : null;
      room.clearTimers();
      room.turnDeadline = null;
    } else {
      room.game.paused = false;
      const resumeMs = room.pausedRemainingMs;
      room.pausedRemainingMs = null;
      room.scheduleTurnAndBots(resumeMs);
    }
    room.broadcastState();
  });

  socket.on('return_to_lobby', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room || sess.token !== room.hostToken) return;
    room.clearTimers();
    room.turnDeadline = null;
    room.pausedRemainingMs = null;
    room.game.status = 'lobby';
    room.game.paused = false;
    room.broadcastState();
    broadcastRoomsList();
  });

  // === Gameplay Actions ===
  socket.on('draw_deck', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    const seat = room.findSeatByToken(sess.token);
    if (seat === -1) return;
    const res = room.game.drawFromDeck(seat);
    if (!res.ok) return socket.emitEvent('action_error', res);
    room.broadcastState();
    if (res.roundEnded) {
      room.clearTimers();
      if (res.matchEnded) recordMatchStatsIfEligible(room);
    }
  });

  socket.on('draw_discard', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    const seat = room.findSeatByToken(sess.token);
    if (seat === -1) return;
    const res = room.game.drawFromDiscard(seat);
    if (!res.ok) return socket.emitEvent('action_error', res);
    room.broadcastState();
  });

  socket.on('return_discard', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    const seat = room.findSeatByToken(sess.token);
    if (seat === -1) return;
    const res = room.game.returnPickedDiscard(seat);
    if (!res.ok) return socket.emitEvent('action_error', res);
    room.broadcastState();
  });

  socket.on('auto_layoff', ({ tileId } = {}) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    const seat = room.findSeatByToken(sess.token);
    if (seat === -1) return;
    const res = room.game.autoLayOff(seat, tileId ?? null);
    if (!res.ok) return socket.emitEvent('action_error', res);
    room.broadcastEvent('game_event', { type: 'layoff', seat, count: res.movedCount });
    room.broadcastState();
    if (res.roundEnded) {
      room.clearTimers();
      room.broadcastEvent('game_event', { type: 'round_end', summary: res.summary });
      if (res.matchEnded) recordMatchStatsIfEligible(room);
    }
  });

  socket.on('play_melds', ({ groups, mode }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    const seat = room.findSeatByToken(sess.token);
    if (seat === -1) return;
    const res = room.game.playMelds(seat, groups, mode);
    if (!res.ok) return socket.emitEvent('action_error', res);
    room.broadcastEvent('game_event', {
      type: 'opened_melds',
      seat,
      mode,
      totalPoints: res.totalPoints
    });
    room.broadcastState();
    if (res.roundEnded) {
      room.clearTimers();
      if (res.matchEnded) recordMatchStatsIfEligible(room);
    }
  });

  socket.on('layoff_tile', ({ tileId, meldId }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    const seat = room.findSeatByToken(sess.token);
    if (seat === -1) return;
    const res = room.game.layOffTile(seat, tileId, meldId);
    if (!res.ok) return socket.emitEvent('action_error', res);
    room.broadcastEvent('game_event', { type: 'layoff', seat, meldId });
    room.broadcastState();
    if (res.roundEnded) {
      room.clearTimers();
      if (res.matchEnded) recordMatchStatsIfEligible(room);
    }
  });

  socket.on('swap_okey', ({ tileId, meldId }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    const seat = room.findSeatByToken(sess.token);
    if (seat === -1) return;
    const res = room.game.swapOkey(seat, tileId, meldId);
    if (!res.ok) return socket.emitEvent('action_error', res);
    room.broadcastEvent('game_event', { type: 'swap_okey', seat, meldId });
    room.broadcastState();
  });

  socket.on('undo_turn', () => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    const seat = room.findSeatByToken(sess.token);
    if (seat === -1) return;
    const res = room.game.undoTurn(seat);
    if (!res.ok) return socket.emitEvent('action_error', res);
    room.broadcastState();
  });

  socket.on('discard_tile', ({ tileId }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    const seat = room.findSeatByToken(sess.token);
    if (seat === -1) return;
    const res = room.game.discardTile(seat, tileId);
    if (!res.ok) {
      if (res.error === 'returned_unused_discard') {
        room.broadcastState();
      }
      return socket.emitEvent('action_error', res);
    }

    if (res.penaltyTriggered) {
      room.broadcastEvent('game_event', {
        type: 'penalty',
        seat,
        amount: 101,
        reason: 'playable_discard',
        tile: res.tile
      });
    }

    room.broadcastState();
    if (res.roundEnded) {
      room.clearTimers();
      room.broadcastEvent('game_event', { type: 'round_end', summary: res.summary });
      if (res.matchEnded) recordMatchStatsIfEligible(room);
    } else {
      room.scheduleTurnAndBots();
    }
  });

  // === Chat & Reactions ===
  socket.on('chat_message', ({ text }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    if (room.mutedTokens.has(sess.token)) {
      return socket.emitEvent('action_error', { error: 'you_are_muted' });
    }
    const clean = String(text || '').trim().slice(0, 200);
    if (!clean) return;
    const sIdx = room.findSeatByToken(sess.token);
    const sender = sIdx !== -1 ? room.seats[sIdx] : room.spectators.get(sess.token);
    if (!sender) return;

    const msg = {
      id: Date.now() + Math.random(),
      name: sender.name,
      avatar: sender.avatar,
      seat: sIdx !== -1 ? sIdx : null,
      text: clean,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };
    room.chatHistory.push(msg);
    if (room.chatHistory.length > 50) room.chatHistory.shift();
    room.broadcastEvent('chat_message', msg);
  });

  socket.on('send_reaction', ({ emoji, phraseKey }) => {
    const { sess, room } = getRoomForSocket(socket);
    if (!room) return;
    if (room.mutedTokens.has(sess.token)) {
      return socket.emitEvent('action_error', { error: 'you_are_muted' });
    }
    const sIdx = room.findSeatByToken(sess.token);
    const sender = sIdx !== -1 ? room.seats[sIdx] : room.spectators.get(sess.token);
    if (!sender) return;
    room.broadcastEvent('player_reaction', {
      seat: sIdx !== -1 ? sIdx : null,
      name: sender.name,
      emoji: String(emoji || '').slice(0, 8),
      phraseKey: phraseKey ? String(phraseKey).slice(0, 32) : null
    });
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket, true);
    socketSession.delete(socket.id);
  });
});

function startListening(port) {
  activePort = port;
  server.once('error', err => {
    if (!IS_CLOUD && (err.code === 'EACCES' || err.code === 'EADDRINUSE') && port === 443) {
      console.log(`Port 443 unavailable (${err.code}), falling back to HTTPS port 4443...`);
      startListening(4443);
    } else {
      throw err;
    }
  });

  server.listen(port, '0.0.0.0', () => {
    const proto = IS_CLOUD ? 'http' : 'https';
    const defaultPort = IS_CLOUD ? 80 : 443;
    const portSuffix = port === defaultPort ? '' : `:${port}`;
    console.log('\n=================================================');
    console.log(`   OKEY 101 MULTI-LOBBY SERVER RUNNING (${IS_CLOUD ? 'CLOUD' : 'LOCAL HTTPS'})`);
    console.log('=================================================');
    console.log(`   Address:  ${proto}://localhost${portSuffix}`);
    if (!IS_CLOUD) {
      const lanUrls = getLanUrls(port, true);
      if (lanUrls.length > 0) {
        console.log('   Share with friends on same Wi-Fi:');
        for (const u of lanUrls) {
          console.log(`     -> ${u.url}  (${u.name})`);
        }
      }
    }
    console.log('=================================================\n');
  });
}

if (require.main === module) {
  startListening(activePort);
}

module.exports = { server, wss, rooms, recordMatchStatsIfEligible };
