'use strict';

const crypto = require('crypto');

const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (Q4)
const OTP_DURATION_MS = 15 * 60 * 1000; // 15 minutes

// === Strong Password Hashing (Q18: Node.js built-in crypto.scrypt + random salt) ===
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const derived = crypto.scryptSync(String(password), salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function generateId(prefix = 'usr') {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function generateSessionToken() {
  return `sess_${crypto.randomBytes(24).toString('hex')}`;
}

function generateOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

// === Email Auth Code Delivery (Q2 & Q3) ===
// Supports Resend.com (free 3,000 emails/mo via RESEND_API_KEY) with clean console fallback for dev/testing
async function sendAuthCodeEmail(toEmail, code, purpose = 'signup') {
  const resendKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.EMAIL_FROM || '101 Okey Café <onboarding@resend.dev>';
  const subject =
    purpose === 'reset'
      ? `101 Okey — Password Reset Code: ${code}`
      : `101 Okey — Your Verification Code: ${code}`;
  const html = `
    <div style="font-family:sans-serif;max-width:460px;margin:0 auto;padding:24px;background:#24120a;color:#f6efe2;border-radius:12px;">
      <h2 style="color:#e5b84b;margin-top:0;">🎴 101 Okey — Café</h2>
      <p>${purpose === 'reset' ? 'Use this code to reset your password:' : 'Welcome! Enter this 6-digit code to verify your email:'}</p>
      <div style="font-size:32px;font-weight:800;letter-spacing:8px;text-align:center;background:#145a3b;color:#fff;padding:16px;border-radius:10px;margin:18px 0;">
        ${code}
      </div>
      <p style="font-size:12px;color:#c7b8a3;">This code expires in 15 minutes.</p>
    </div>
  `;

  const brevoKey = process.env.BREVO_API_KEY;
  if (brevoKey) {
    const senderEmail = process.env.EMAIL_FROM || process.env.ADMIN_EMAIL || 'noreply@okey101.app';
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'api-key': brevoKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        sender: { name: '101 Okey Café', email: senderEmail },
        to: [{ email: toEmail }],
        subject,
        htmlContent: html
      })
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Brevo email delivery failed (${res.status}): ${txt}`);
    }
    return { delivered: true, mode: 'brevo' };
  }

  if (resendKey) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ from: fromEmail, to: [toEmail], subject, html })
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Email delivery failed (${res.status}): ${txt}`);
    }
    return { delivered: true, mode: 'resend' };
  }

  // Dev / No-SMTP fallback: log clearly so host/developer can test immediately
  console.log(`\n[AUTH CODE] To: ${toEmail} | Purpose: ${purpose} | Code: ${code}\n`);
  return { delivered: false, mode: 'console', devCode: code };
}

// === Google ID Token Verification (Q2, zero npm packages) ===
async function verifyGoogleIdToken(idToken, expectedClientId) {
  if (!idToken || !expectedClientId) return null;
  const res = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
  );
  if (!res.ok) return null;
  const info = await res.json();
  if (info.aud !== expectedClientId) return null;
  if (info.email_verified !== 'true' && info.email_verified !== true) return null;
  return {
    googleId: info.sub,
    email: String(info.email || '').toLowerCase(),
    name: info.name || info.given_name || 'Player',
    picture: info.picture || null
  };
}

// === Sliding-Window IP Rate Limiter (Q19) ===
const rateBuckets = new Map();

function checkRateLimit(key, maxHits, windowMs) {
  const now = Date.now();
  let list = rateBuckets.get(key) || [];
  list = list.filter(ts => now - ts < windowMs);
  if (list.length >= maxHits) {
    rateBuckets.set(key, list);
    return false;
  }
  list.push(now);
  rateBuckets.set(key, list);
  return true;
}

// === Public Sanitized User Profile ===
function toPublicProfile(u) {
  if (!u) return null;
  const winRate = u.games_played > 0 ? Math.round((u.wins / u.games_played) * 100) : 0;
  return {
    id: u.id,
    username: u.username,
    avatar: u.avatar || 'tea',
    photoUrl: u.photo_url || null,
    bio: u.bio || '',
    country: u.country || 'AZ',
    isAdmin: Boolean(u.is_admin),
    isBanned: Boolean(u.is_banned),
    elo: u.elo ?? 1000,
    gamesPlayed: u.games_played ?? 0,
    wins: u.wins ?? 0,
    losses: u.losses ?? 0,
    winRate,
    okeyFinishes: u.okey_finishes ?? 0,
    totalPenalties: u.total_penalties ?? 0,
    bestScore: u.best_score ?? null
  };
}

// === Multiplayer ELO Adjustment for 4-Human Matches (Q13) ===
// `rankedPlayers`: array of 4 objects [{ userId, elo, score }] sorted ascending by score (index 0 = winner)
function computeMultiplayerEloDeltas(rankedPlayers) {
  const avgElo = rankedPlayers.reduce((s, p) => s + (p.elo || 1000), 0) / rankedPlayers.length;
  const baseByRank = [32, 10, -10, -32];
  const deltas = {};
  rankedPlayers.forEach((p, idx) => {
    const expected = 1 / (1 + Math.pow(10, (avgElo - (p.elo || 1000)) / 400));
    const adj = Math.round((0.5 - expected) * 16);
    deltas[p.userId] = baseByRank[idx] + adj;
  });
  return deltas;
}

module.exports = {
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
  toPublicProfile,
  computeMultiplayerEloDeltas
};
