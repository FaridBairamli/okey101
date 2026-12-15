'use strict';

const { db } = require('./db');
const {
  SESSION_DURATION_MS,
  OTP_DURATION_MS,
  hashPassword,
  verifyPassword,
  generateId,
  generateSessionToken,
  generateOtpCode,
  sendAuthCodeEmail,
  verifyGoogleIdToken,
  checkRateLimit,
  toPublicProfile
} = require('./auth');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,18}$/;
const VALID_AVATARS = ['tea', 'crown', 'cat', 'coffee'];

function readJsonBody(req, maxBytes = 250 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (_) {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

async function authenticateRequest(req) {
  const token = getBearerToken(req);
  if (!token) return null;
  const user = await db.findUserBySession(token);
  if (!user) return null;
  if (user.is_banned) return null;
  if (user.session_expires_at && Date.now() > Number(user.session_expires_at)) return null;
  return user;
}

function createApiHandler(ctx) {
  const {
    rooms,
    kickUserSessions,
    getOnlineUserStatus,
    sendFriendInvite,
    closeRoomById,
    syncUserProfileInRooms
  } = ctx;

  return async function handleApi(req, res) {
    const urlObj = new URL(req.url, 'http://localhost');
    const pathname = urlObj.pathname;
    const method = req.method;
    const ip = getClientIp(req);

    try {
      // === Public Config ===
      if (method === 'GET' && pathname === '/api/config') {
        return sendJson(res, 200, {
          googleClientId: process.env.GOOGLE_CLIENT_ID || null,
          hasEmailProvider: Boolean(process.env.BREVO_API_KEY || process.env.RESEND_API_KEY),
          isSupabase: db.isSupabase
        });
      }

      // === Register (Email + Username + Password -> sends 6-digit auth code) ===
      if (method === 'POST' && pathname === '/api/auth/register') {
        if (!checkRateLimit(`reg:${ip}`, 10, 15 * 60 * 1000)) {
          return sendJson(res, 429, { error: 'rate_limited' });
        }
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const username = String(body.username || '').trim();
        const password = String(body.password || '');

        if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: 'invalid_email' });
        if (!USERNAME_RE.test(username)) return sendJson(res, 400, { error: 'invalid_username' });
        if (password.length < 6) return sendJson(res, 400, { error: 'password_too_short' });

        const existingEmail = await db.findUserByEmail(email);
        if (existingEmail && existingEmail.email_verified) {
          return sendJson(res, 409, { error: 'email_taken' });
        }

        const existingUser = await db.findUserByUsername(username);
        if (existingUser && (!existingEmail || existingUser.id !== existingEmail.id)) {
          return sendJson(res, 409, { error: 'username_taken' });
        }

        const otpCode = generateOtpCode();
        const otpExpires = Date.now() + OTP_DURATION_MS;
        const passHash = hashPassword(password);

        const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
        const totalUsers = await db.countUsers();
        const shouldBeAdmin = (adminEmail && email === adminEmail) || (!adminEmail && totalUsers === 0);

        if (existingEmail && !existingEmail.email_verified) {
          await db.updateUser(existingEmail.id, {
            username,
            username_lower: username.toLowerCase(),
            password_hash: passHash,
            otp_code: otpCode,
            otp_purpose: 'signup',
            otp_expires_at: otpExpires
          });
        } else {
          await db.createUser({
            id: generateId('usr'),
            email,
            username,
            username_lower: username.toLowerCase(),
            password_hash: passHash,
            google_id: null,
            email_verified: false,
            is_admin: shouldBeAdmin,
            is_banned: false,
            avatar: 'tea',
            photo_url: null,
            bio: '',
            country: 'AZ',
            elo: 1000,
            games_played: 0,
            wins: 0,
            losses: 0,
            okey_finishes: 0,
            total_penalties: 0,
            best_score: null,
            session_token: null,
            session_expires_at: null,
            otp_code: otpCode,
            otp_purpose: 'signup',
            otp_expires_at: otpExpires,
            created_at: Date.now()
          });
        }

        const mailRes = await sendAuthCodeEmail(email, otpCode, 'signup');
        return sendJson(res, 200, {
          ok: true,
          email,
          devCode: mailRes.devCode || undefined
        });
      }

      // === Verify 6-Digit Sign-up Auth Code ===
      if (method === 'POST' && pathname === '/api/auth/verify') {
        if (!checkRateLimit(`ver:${ip}`, 15, 5 * 60 * 1000)) {
          return sendJson(res, 429, { error: 'rate_limited' });
        }
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const code = String(body.code || '').trim();

        const user = await db.findUserByEmail(email);
        if (!user || user.otp_purpose !== 'signup' || user.otp_code !== code) {
          return sendJson(res, 400, { error: 'invalid_code' });
        }
        if (Date.now() > Number(user.otp_expires_at || 0)) {
          return sendJson(res, 400, { error: 'code_expired' });
        }

        const sessionToken = generateSessionToken();
        const updated = await db.updateUser(user.id, {
          email_verified: true,
          otp_code: null,
          otp_purpose: null,
          otp_expires_at: null,
          session_token: sessionToken,
          session_expires_at: Date.now() + SESSION_DURATION_MS
        });

        kickUserSessions(user.id, null);
        return sendJson(res, 200, {
          ok: true,
          sessionToken,
          user: toPublicProfile(updated)
        });
      }

      // === Login (Email + Password) ===
      if (method === 'POST' && pathname === '/api/auth/login') {
        if (!checkRateLimit(`log:${ip}`, 15, 5 * 60 * 1000)) {
          return sendJson(res, 429, { error: 'rate_limited' });
        }
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');

        const user = await db.findUserByEmail(email);
        if (!user || !verifyPassword(password, user.password_hash)) {
          return sendJson(res, 401, { error: 'invalid_credentials' });
        }
        if (!user.email_verified) {
          return sendJson(res, 403, { error: 'email_not_verified', email });
        }
        if (user.is_banned) {
          return sendJson(res, 403, { error: 'account_banned' });
        }

        const sessionToken = generateSessionToken();
        const updated = await db.updateUser(user.id, {
          session_token: sessionToken,
          session_expires_at: Date.now() + SESSION_DURATION_MS
        });

        // Q5: Kick any other device currently logged into this account
        kickUserSessions(user.id, null);

        return sendJson(res, 200, {
          ok: true,
          sessionToken,
          user: toPublicProfile(updated)
        });
      }

      // === Google Sign-In ===
      if (method === 'POST' && pathname === '/api/auth/google') {
        if (!checkRateLimit(`goog:${ip}`, 15, 5 * 60 * 1000)) {
          return sendJson(res, 429, { error: 'rate_limited' });
        }
        const clientId = process.env.GOOGLE_CLIENT_ID;
        if (!clientId) return sendJson(res, 501, { error: 'google_not_configured' });

        const body = await readJsonBody(req);
        const gUser = await verifyGoogleIdToken(body.credential, clientId);
        if (!gUser) return sendJson(res, 401, { error: 'invalid_google_token' });

        let user = (await db.findUserByGoogleId(gUser.googleId)) || (await db.findUserByEmail(gUser.email));
        const sessionToken = generateSessionToken();
        const expiresAt = Date.now() + SESSION_DURATION_MS;

        if (user) {
          if (user.is_banned) return sendJson(res, 403, { error: 'account_banned' });
          user = await db.updateUser(user.id, {
            google_id: gUser.googleId,
            email_verified: true,
            photo_url: user.photo_url || gUser.picture,
            session_token: sessionToken,
            session_expires_at: expiresAt
          });
        } else {
          // Generate unique clean username from Google name
          let base = gUser.name.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 14) || 'Player';
          if (base.length < 3) base += '101';
          let candidate = base;
          let suffix = 1;
          while (await db.findUserByUsername(candidate)) {
            candidate = `${base.slice(0, 14)}${suffix++}`;
          }

          const adminEmail = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
          const totalUsers = await db.countUsers();
          const shouldBeAdmin = (adminEmail && gUser.email === adminEmail) || (!adminEmail && totalUsers === 0);

          user = await db.createUser({
            id: generateId('usr'),
            email: gUser.email,
            username: candidate,
            username_lower: candidate.toLowerCase(),
            password_hash: null,
            google_id: gUser.googleId,
            email_verified: true,
            is_admin: shouldBeAdmin,
            is_banned: false,
            avatar: 'tea',
            photo_url: gUser.picture,
            bio: '',
            country: 'AZ',
            elo: 1000,
            games_played: 0,
            wins: 0,
            losses: 0,
            okey_finishes: 0,
            total_penalties: 0,
            best_score: null,
            session_token: sessionToken,
            session_expires_at: expiresAt,
            otp_code: null,
            otp_purpose: null,
            otp_expires_at: null,
            created_at: Date.now()
          });
        }

        kickUserSessions(user.id, null);
        return sendJson(res, 200, {
          ok: true,
          sessionToken,
          user: toPublicProfile(user)
        });
      }

      // === Forgot Password (sends 6-digit reset code) ===
      if (method === 'POST' && pathname === '/api/auth/forgot') {
        if (!checkRateLimit(`fgt:${ip}`, 5, 15 * 60 * 1000)) {
          return sendJson(res, 429, { error: 'rate_limited' });
        }
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const user = await db.findUserByEmail(email);
        if (!user) return sendJson(res, 200, { ok: true }); // don't leak account existence

        const otpCode = generateOtpCode();
        await db.updateUser(user.id, {
          otp_code: otpCode,
          otp_purpose: 'reset',
          otp_expires_at: Date.now() + OTP_DURATION_MS
        });
        const mailRes = await sendAuthCodeEmail(email, otpCode, 'reset');
        return sendJson(res, 200, { ok: true, devCode: mailRes.devCode || undefined });
      }

      // === Reset Password with 6-digit code ===
      if (method === 'POST' && pathname === '/api/auth/reset') {
        if (!checkRateLimit(`rst:${ip}`, 10, 15 * 60 * 1000)) {
          return sendJson(res, 429, { error: 'rate_limited' });
        }
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const code = String(body.code || '').trim();
        const newPassword = String(body.newPassword || '');
        if (newPassword.length < 6) return sendJson(res, 400, { error: 'password_too_short' });

        const user = await db.findUserByEmail(email);
        if (!user || user.otp_purpose !== 'reset' || user.otp_code !== code) {
          return sendJson(res, 400, { error: 'invalid_code' });
        }
        if (Date.now() > Number(user.otp_expires_at || 0)) {
          return sendJson(res, 400, { error: 'code_expired' });
        }

        await db.updateUser(user.id, {
          password_hash: hashPassword(newPassword),
          otp_code: null,
          otp_purpose: null,
          otp_expires_at: null,
          session_token: null,
          session_expires_at: null
        });
        kickUserSessions(user.id, null);
        return sendJson(res, 200, { ok: true });
      }

      // === Logout ===
      if (method === 'POST' && pathname === '/api/auth/logout') {
        const user = await authenticateRequest(req);
        if (user) {
          await db.updateUser(user.id, { session_token: null, session_expires_at: null });
        }
        return sendJson(res, 200, { ok: true });
      }

      // === Current User + Match History ===
      if (method === 'GET' && pathname === '/api/auth/me') {
        const user = await authenticateRequest(req);
        if (!user) return sendJson(res, 401, { error: 'unauthorized' });
        const matches = await db.getMatchesForUser(user.id, 20);
        return sendJson(res, 200, {
          user: toPublicProfile(user),
          matches
        });
      }

      // === Update Own Profile (Username, Custom Photo, Bio, Country Flag) ===
      if (method === 'PUT' && pathname === '/api/profile') {
        const user = await authenticateRequest(req);
        if (!user) return sendJson(res, 401, { error: 'unauthorized' });
        const body = await readJsonBody(req);
        const patch = {};

        if (typeof body.username === 'string' && body.username.trim() !== user.username) {
          const newU = body.username.trim();
          if (!USERNAME_RE.test(newU)) return sendJson(res, 400, { error: 'invalid_username' });
          const taken = await db.findUserByUsername(newU);
          if (taken && taken.id !== user.id) return sendJson(res, 409, { error: 'username_taken' });
          patch.username = newU;
          patch.username_lower = newU.toLowerCase();
        }
        if (typeof body.avatar === 'string' && VALID_AVATARS.includes(body.avatar)) {
          patch.avatar = body.avatar;
        }
        if (body.photoUrl === null || body.photoUrl === '') {
          patch.photo_url = null;
        } else if (typeof body.photoUrl === 'string') {
          if (body.photoUrl.length > 150000) return sendJson(res, 400, { error: 'photo_too_large' });
          if (body.photoUrl.startsWith('data:image/') || body.photoUrl.startsWith('https://')) {
            patch.photo_url = body.photoUrl;
          }
        }
        if (typeof body.bio === 'string') {
          patch.bio = body.bio.trim().slice(0, 100);
        }
        if (typeof body.country === 'string') {
          patch.country = body.country.trim().toUpperCase().slice(0, 4) || 'AZ';
        }

        const updated = await db.updateUser(user.id, patch);
        syncUserProfileInRooms(updated);
        return sendJson(res, 200, { ok: true, user: toPublicProfile(updated) });
      }

      // === Public User Profile Lookup (Q15: Click player's name) ===
      if (method === 'GET' && pathname.startsWith('/api/users/')) {
        const uname = decodeURIComponent(pathname.slice('/api/users/'.length));
        const target = await db.findUserByUsername(uname);
        if (!target) return sendJson(res, 404, { error: 'user_not_found' });
        const matches = await db.getMatchesForUser(target.id, 10);
        const online = getOnlineUserStatus(target.id);
        return sendJson(res, 200, {
          user: toPublicProfile(target),
          online,
          matches
        });
      }

      // === Global Leaderboard (Q13) ===
      if (method === 'GET' && pathname === '/api/leaderboard') {
        const sort = urlObj.searchParams.get('sort') || 'elo';
        const rows = await db.getLeaderboard(sort, 50);
        return sendJson(res, 200, {
          leaderboard: rows.map(toPublicProfile)
        });
      }

      // === Friends System (Q9) ===
      if (method === 'GET' && pathname === '/api/friends') {
        const user = await authenticateRequest(req);
        if (!user) return sendJson(res, 401, { error: 'unauthorized' });

        const rows = await db.getFriendshipsForUser(user.id);
        const friends = [];
        const incoming = [];
        const outgoing = [];

        for (const r of rows) {
          const otherId = r.user_id === user.id ? r.friend_id : r.user_id;
          const other = await db.findUserById(otherId);
          if (!other) continue;
          const entry = {
            friendshipId: r.id,
            user: toPublicProfile(other),
            online: getOnlineUserStatus(other.id)
          };
          if (r.status === 'accepted') friends.push(entry);
          else if (r.friend_id === user.id) incoming.push(entry);
          else outgoing.push(entry);
        }

        return sendJson(res, 200, { friends, incoming, outgoing });
      }

      if (method === 'POST' && pathname === '/api/friends/request') {
        const user = await authenticateRequest(req);
        if (!user) return sendJson(res, 401, { error: 'unauthorized' });
        const body = await readJsonBody(req);
        const target = await db.findUserByUsername(String(body.username || ''));
        if (!target) return sendJson(res, 404, { error: 'user_not_found' });
        if (target.id === user.id) return sendJson(res, 400, { error: 'cannot_friend_self' });

        const existing = await db.getFriendshipsForUser(user.id);
        const dup = existing.find(
          f =>
            (f.user_id === user.id && f.friend_id === target.id) ||
            (f.user_id === target.id && f.friend_id === user.id)
        );
        if (dup) {
          if (dup.status === 'pending' && dup.friend_id === user.id) {
            await db.updateFriendship(dup.id, { status: 'accepted' });
            return sendJson(res, 200, { ok: true, status: 'accepted' });
          }
          return sendJson(res, 409, { error: 'already_friends_or_pending' });
        }

        await db.createFriendship({
          id: generateId('fr'),
          user_id: user.id,
          friend_id: target.id,
          status: 'pending',
          created_at: Date.now()
        });
        return sendJson(res, 200, { ok: true, status: 'pending' });
      }

      if (method === 'POST' && pathname === '/api/friends/accept') {
        const user = await authenticateRequest(req);
        if (!user) return sendJson(res, 401, { error: 'unauthorized' });
        const body = await readJsonBody(req);
        const rows = await db.getFriendshipsForUser(user.id);
        const found = rows.find(r => r.id === body.friendshipId && r.friend_id === user.id);
        if (!found) return sendJson(res, 404, { error: 'request_not_found' });
        await db.updateFriendship(found.id, { status: 'accepted' });
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/friends/remove') {
        const user = await authenticateRequest(req);
        if (!user) return sendJson(res, 401, { error: 'unauthorized' });
        const body = await readJsonBody(req);
        const rows = await db.getFriendshipsForUser(user.id);
        const found = rows.find(r => r.id === body.friendshipId);
        if (!found) return sendJson(res, 404, { error: 'request_not_found' });
        await db.deleteFriendship(found.id);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/friends/invite') {
        const user = await authenticateRequest(req);
        if (!user) return sendJson(res, 401, { error: 'unauthorized' });
        const body = await readJsonBody(req);
        const sent = sendFriendInvite(user, body.friendId, body.roomId);
        return sendJson(res, 200, { ok: sent });
      }

      // === Admin Panel (Q10) ===
      if (pathname.startsWith('/api/admin/')) {
        const admin = await authenticateRequest(req);
        if (!admin || !admin.is_admin) return sendJson(res, 403, { error: 'admin_only' });

        if (method === 'GET' && pathname === '/api/admin/overview') {
          const allUsers = await db.listAllUsers(100);
          return sendJson(res, 200, {
            users: allUsers.map(u => ({
              ...toPublicProfile(u),
              email: u.email,
              emailVerified: Boolean(u.email_verified),
              createdAt: u.created_at
            })),
            rooms: Array.from(rooms.values()).map(r => r.getSummary())
          });
        }

        if (method === 'POST' && pathname === '/api/admin/ban') {
          const body = await readJsonBody(req);
          const target = await db.findUserById(body.userId);
          if (!target) return sendJson(res, 404, { error: 'user_not_found' });
          if (target.id === admin.id) return sendJson(res, 400, { error: 'cannot_ban_self' });
          const nextBanned = !target.is_banned;
          await db.updateUser(target.id, {
            is_banned: nextBanned,
            session_token: nextBanned ? null : target.session_token
          });
          if (nextBanned) kickUserSessions(target.id, null);
          return sendJson(res, 200, { ok: true, isBanned: nextBanned });
        }

        if (method === 'POST' && pathname === '/api/admin/reset-password') {
          const body = await readJsonBody(req);
          const target = await db.findUserById(body.userId);
          if (!target) return sendJson(res, 404, { error: 'user_not_found' });
          const tempPassword = `Okey${Math.floor(1000 + Math.random() * 9000)}`;
          await db.updateUser(target.id, {
            password_hash: hashPassword(tempPassword),
            session_token: null
          });
          kickUserSessions(target.id, null);
          return sendJson(res, 200, { ok: true, tempPassword });
        }

        if (method === 'POST' && pathname === '/api/admin/close-room') {
          const body = await readJsonBody(req);
          const closed = closeRoomById(body.roomId);
          return sendJson(res, 200, { ok: closed });
        }
      }

      return sendJson(res, 404, { error: 'api_not_found' });
    } catch (err) {
      if (err.message === 'payload_too_large') {
        return sendJson(res, 413, { error: 'photo_too_large' });
      }
      if (err.message === 'invalid_json') {
        return sendJson(res, 400, { error: 'invalid_json' });
      }
      console.error('[API ERROR]', err);
      return sendJson(res, 500, { error: 'server_error' });
    }
  };
}

module.exports = { createApiHandler };
