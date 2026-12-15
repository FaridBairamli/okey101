'use strict';

const fs = require('fs');
const path = require('path');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY || '';
const USE_SUPABASE = Boolean(SUPABASE_URL && SUPABASE_KEY);

const LOCAL_DB_PATH = process.env.LOCAL_DB_PATH || path.join(__dirname, '..', 'data', 'db.json');

// === Supabase PostgREST Helper (Zero npm dependencies via built-in fetch) ===
async function sbFetch(table, query = '', options = {}) {
  const url = `${SUPABASE_URL}/rest/v1/${table}${query ? '?' + query : ''}`;
  const headers = {
    apikey: SUPABASE_KEY,
    // New Supabase opaque keys (sb_secret_...) are not JWTs; only send Bearer for legacy JWT keys
    ...(SUPABASE_KEY.startsWith('sb_') ? {} : { Authorization: `Bearer ${SUPABASE_KEY}` }),
    'Content-Type': 'application/json',
    Prefer: options.prefer || 'return=representation',
    ...(options.headers || {})
  };
  const res = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Supabase error ${res.status}: ${txt}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : [];
}

// === Local JSON Store Fallback (for local PC & automated tests) ===
let localCache = null;

function loadLocal() {
  if (localCache) return localCache;
  try {
    if (fs.existsSync(LOCAL_DB_PATH)) {
      localCache = JSON.parse(fs.readFileSync(LOCAL_DB_PATH, 'utf8'));
    }
  } catch (_) {}
  if (!localCache) {
    localCache = { users: [], friendships: [], matches: [] };
  }
  return localCache;
}

function saveLocal() {
  if (!localCache) return;
  try {
    fs.mkdirSync(path.dirname(LOCAL_DB_PATH), { recursive: true });
    fs.writeFileSync(LOCAL_DB_PATH, JSON.stringify(localCache, null, 2), 'utf8');
  } catch (_) {}
}

function resetLocalForTests() {
  localCache = { users: [], friendships: [], matches: [] };
}

// === Unified Async Database API ===
const db = {
  isSupabase: USE_SUPABASE,
  resetLocalForTests,

  async findUserById(id) {
    if (!id) return null;
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_users', `id=eq.${encodeURIComponent(id)}&limit=1`);
      return rows[0] || null;
    }
    return loadLocal().users.find(u => u.id === id) || null;
  },

  async findUserByEmail(email) {
    if (!email) return null;
    const norm = email.trim().toLowerCase();
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_users', `email=eq.${encodeURIComponent(norm)}&limit=1`);
      return rows[0] || null;
    }
    return loadLocal().users.find(u => u.email === norm) || null;
  },

  async findUserByUsername(username) {
    if (!username) return null;
    const norm = username.trim().toLowerCase();
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_users', `username_lower=eq.${encodeURIComponent(norm)}&limit=1`);
      return rows[0] || null;
    }
    return loadLocal().users.find(u => u.username_lower === norm) || null;
  },

  async findUserBySession(sessionToken) {
    if (!sessionToken) return null;
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_users', `session_token=eq.${encodeURIComponent(sessionToken)}&limit=1`);
      return rows[0] || null;
    }
    return loadLocal().users.find(u => u.session_token === sessionToken) || null;
  },

  async findUserByGoogleId(googleId) {
    if (!googleId) return null;
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_users', `google_id=eq.${encodeURIComponent(googleId)}&limit=1`);
      return rows[0] || null;
    }
    return loadLocal().users.find(u => u.google_id === googleId) || null;
  },

  async countUsers() {
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_users', 'select=id');
      return rows.length;
    }
    return loadLocal().users.length;
  },

  async listAllUsers(limit = 100) {
    if (USE_SUPABASE) {
      return sbFetch('okey_users', `order=created_at.desc&limit=${limit}`);
    }
    return loadLocal().users.slice().sort((a, b) => b.created_at - a.created_at).slice(0, limit);
  },

  async getLeaderboard(sortBy = 'elo', limit = 50) {
    const orderCol = sortBy === 'wins' ? 'wins.desc,elo.desc' : 'elo.desc,wins.desc';
    if (USE_SUPABASE) {
      const rows = await sbFetch(
        'okey_users',
        `email_verified=eq.true&is_banned=eq.false&order=${orderCol}&limit=${limit}`
      );
      if (sortBy === 'winrate') {
        rows.sort((a, b) => {
          const ra = a.games_played > 0 ? a.wins / a.games_played : 0;
          const rb = b.games_played > 0 ? b.wins / b.games_played : 0;
          return rb - ra || b.wins - a.wins;
        });
      }
      return rows;
    }
    const rows = loadLocal().users.filter(u => u.email_verified && !u.is_banned);
    if (sortBy === 'wins') {
      rows.sort((a, b) => b.wins - a.wins || b.elo - a.elo);
    } else if (sortBy === 'winrate') {
      rows.sort((a, b) => {
        const ra = a.games_played > 0 ? a.wins / a.games_played : 0;
        const rb = b.games_played > 0 ? b.wins / b.games_played : 0;
        return rb - ra || b.wins - a.wins;
      });
    } else {
      rows.sort((a, b) => b.elo - a.elo || b.wins - a.wins);
    }
    return rows.slice(0, limit);
  },

  async createUser(user) {
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_users', '', { method: 'POST', body: user });
      return rows[0];
    }
    const data = loadLocal();
    data.users.push({ ...user });
    saveLocal();
    return user;
  },

  async updateUser(id, patch) {
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_users', `id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: patch
      });
      return rows[0] || null;
    }
    const data = loadLocal();
    const idx = data.users.findIndex(u => u.id === id);
    if (idx === -1) return null;
    data.users[idx] = { ...data.users[idx], ...patch };
    saveLocal();
    return data.users[idx];
  },

  // === Friendships ===
  async getFriendshipsForUser(userId) {
    if (USE_SUPABASE) {
      return sbFetch(
        'okey_friendships',
        `or=(user_id.eq.${encodeURIComponent(userId)},friend_id.eq.${encodeURIComponent(userId)})`
      );
    }
    return loadLocal().friendships.filter(f => f.user_id === userId || f.friend_id === userId);
  },

  async createFriendship(record) {
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_friendships', '', { method: 'POST', body: record });
      return rows[0];
    }
    const data = loadLocal();
    data.friendships.push({ ...record });
    saveLocal();
    return record;
  },

  async updateFriendship(id, patch) {
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_friendships', `id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: patch
      });
      return rows[0] || null;
    }
    const data = loadLocal();
    const idx = data.friendships.findIndex(f => f.id === id);
    if (idx === -1) return null;
    data.friendships[idx] = { ...data.friendships[idx], ...patch };
    saveLocal();
    return data.friendships[idx];
  },

  async deleteFriendship(id) {
    if (USE_SUPABASE) {
      await sbFetch('okey_friendships', `id=eq.${encodeURIComponent(id)}`, {
        method: 'DELETE',
        prefer: 'return=minimal'
      });
      return true;
    }
    const data = loadLocal();
    data.friendships = data.friendships.filter(f => f.id !== id);
    saveLocal();
    return true;
  },

  // === Match History ===
  async createMatch(matchRecord) {
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_matches', '', { method: 'POST', body: matchRecord });
      return rows[0];
    }
    const data = loadLocal();
    data.matches.unshift({ ...matchRecord });
    if (data.matches.length > 500) data.matches.length = 500;
    saveLocal();
    return matchRecord;
  },

  async getMatchesForUser(userId, limit = 20) {
    if (USE_SUPABASE) {
      const rows = await sbFetch('okey_matches', `order=created_at.desc&limit=100`);
      return rows
        .filter(m => Array.isArray(m.players_json) && m.players_json.some(p => p.userId === userId))
        .slice(0, limit);
    }
    return loadLocal()
      .matches.filter(m => Array.isArray(m.players_json) && m.players_json.some(p => p.userId === userId))
      .slice(0, limit);
  }
};

module.exports = { db };
