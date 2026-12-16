# 🎴 101 Okey Café — Multiplayer Web Game

[![Live Demo](https://img.shields.io/badge/Live%20Demo-okey--101--cafe.onrender.com-1f9d60?style=for-the-badge&logo=render&logoColor=white)](https://okey-101-cafe.onrender.com)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-e5b84b?style=for-the-badge)](#architecture)
[![Languages](https://img.shields.io/badge/Languages-AZ%20%7C%20TR%20%7C%20EN%20%7C%20RU-1565c0?style=for-the-badge)](#features)
[![Built with Antigravity](https://img.shields.io/badge/Built%20with-Antigravity%20AI-4285F4?style=for-the-badge&logo=google&logoColor=white)](#built-with-ai--antigravity)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge)](LICENSE)

A real-time multiplayer **101 Okey** web application built with **zero external npm dependencies**—featuring a custom RFC 6455 WebSocket server, authentic Turkish café visuals, smart AI bots, password-protected lobbies, full account & ELO leaderboard system, and responsive desktop + mobile browser support.

👉 **Play Live:** [https://okey-101-cafe.onrender.com](https://okey-101-cafe.onrender.com)

---

## ✨ Features

### 🎮 Authentic 101 Okey Gameplay
- **Standard Düz 101 Rules:** 106-tile deck (4 colors × 13 × 2 + 2 Fake Okeys), Indicator (`Gösterge`) & dynamic Okey joker, 101+ point `Seri` and 5+ pair `Çift` openings.
- **Game Modes:** Lobby toggle for **Tekli** (4-player free-for-all) and **Eşli** (2v2 partners), configurable round count (`5 / 7 / 11 / Endless`), and turn timer (`30s / 45s / 60s / Off`).
- **Smart Mechanics:** Shared center opened-tiles board, 4 corner discard piles (passing to the player on your right), one-click **Lay Off** (`▲`) button, Okey swapping on table melds, turn Undo before discarding, and automatic `+101` playable-discard (`işler taş`) penalty detection.
- **Smart AI Bots:** Strategic bots that evaluate discard pickups, run a branch-and-bound optimal meld solver, swap Okeys, lay off tiles, and avoid playable discards. Joining humans automatically replace bots.

### 🪵 Classic Café Table & Mobile UX
- **2×17 Wooden Rack (`Istaka`) + Virtual Overflow Row:** Drag-and-drop & click-to-move tiles, **Auto-Sort Runs / Pairs** with guaranteed 1-slot gaps, live point/pair meter, and highlighted playable layoff tiles.
- **Live Social & Host Controls:** Circular SVG countdown timer (clock-skew free), chat drawer + live speech pop-ups beside player names, quick café reactions, Web Audio synthesized sound effects, and host mid-game **Mute / Kick / Pause / Restart** controls.
- **4 Languages:** Instant switching between **Azərbaycan (AZ)**, **Türkçe (TR)**, **English (EN)**, and **Русский (RU)**.
- **Responsive Design:** Plays smoothly on both desktop and mobile browsers.

### 👤 Accounts, Social & Competitive Ranking
- **Flexible Auth:** Guest Mode, Email + Password with 6-digit verification & password-reset codes (via Brevo/Resend), and **Google Sign-In**.
- **Security:** `crypto.scrypt` salted password hashing, sliding-window IP rate limiting, 30-day sessions, and single active device enforcement.
- **Profiles & Friends:** Editable usernames, custom 128×128 profile photo uploads, bio & country flags, clickable public profile cards, friends list with live online/room status, and one-click room invites.
- **ELO Leaderboard & Match History:** Official stats (`Games`, `W/L`, `Win %`, `Okey Finishes`, `Penalties`, `Best Score`) and multiplayer ELO rating tracked strictly for 4-human registered matches.
- **Admin Panel:** User ban/unban, password resets, and remote room closing.

---

## 🏗️ Architecture

Zero external npm packages—everything runs on built-in Node.js modules (`http`, `https`, `crypto`, `fs`, `os`, `fetch`):

```text
├── server/
│   ├── index.js          # HTTP/HTTPS + multi-lobby WebSocket server & match lifecycle
│   ├── ws.js             # Custom RFC 6455 WebSocket server (fragmentation, keepalive)
│   ├── tls.js            # Pure Node.js X.509 v3 self-signed cert generator (local HTTPS)
│   ├── db.js             # Supabase PostgREST adapter + local JSON fallback
│   ├── auth.js           # scrypt hashing, 6-digit OTP email, Google OAuth, rate limiter, ELO
│   ├── api.js            # REST API (Auth, Profile, Friends, Leaderboard, Admin)
│   └── engine/
│       ├── tiles.js      # 106-tile deck, Indicator/Okey & Fake Okey helpers
│       ├── validator.js  # Set/Run/Pair validation, layoffs, Okey swap, optimal solver
│       ├── game.js       # Full Okey 101 round & match state machine
│       └── bot.js        # Smart AI bot decision engine
├── public/
│   ├── index.html        # Single-page app (Room Browser, Lobby, Table, Modals)
│   ├── css/style.css     # Classic café theme & mobile responsive styles
│   └── js/               # app.js, rack.js, accounts.js, i18n.js, sound.js
├── tests/
│   ├── engine.test.js    # Okey 101 rules & smart bot unit tests
│   └── accounts.test.js  # Auth, OTP, friends, ELO & admin integration tests
├── render.yaml           # One-click Render.com Blueprint config
├── Dockerfile            # Zero-dependency Node 22 Alpine container
└── supabase_schema.sql   # Postgres tables, indexes & service_role grants
```

---

## 🚀 Quick Start (Local)

Requires **Node.js 18+** (no `npm install` needed):

```bash
# Start server (runs local HTTPS on port 443 / fallback 4443)
node server/index.js

# Or run in plain HTTP mode
NODE_ENV=production PORT=4101 node server/index.js

# Run automated test suite (9/9 passing)
node --test tests/*.test.js
```

On Windows, you can also double-click `start.bat`.

---

## ☁️ Free Cloud Deployment (Render + Supabase + Brevo + Google)

1. Deploy directly on [Render.com](https://render.com) via **New → Blueprint** using `render.yaml`.
2. Run `supabase_schema.sql` in your free [Supabase](https://supabase.com) project's SQL Editor.
3. Configure these environment variables in Render:

| Variable | Required | Description |
|---|---|---|
| `NODE_ENV` | Yes | Set to `production` |
| `SUPABASE_URL` | Optional* | Supabase project URL (`https://xxxx.supabase.co`) |
| `SUPABASE_SERVICE_KEY` | Optional* | Supabase Secret / `service_role` key |
| `BREVO_API_KEY` | Optional | Free Brevo API key for 6-digit verification emails |
| `EMAIL_FROM` | Optional | Verified sender email address in Brevo |
| `GOOGLE_CLIENT_ID` | Optional | Google OAuth 2.0 Web Client ID for Google Sign-In |
| `ADMIN_EMAIL` | Optional | Email address granted Admin Panel privileges |

*\*Without Supabase variables, the server automatically falls back to a local JSON store (`data/db.json`).*

---

## 🤖 Built with AI — Antigravity

This project was designed, built, tested, and deployed end-to-end in collaboration with **[Antigravity](https://deepmind.google/)**, an agentic AI coding assistant developed by the **Google DeepMind** team, guided by [@FaridBairamli](https://github.com/FaridBairamli).

### How Antigravity Handled This Project
1. **Requirements-First Engineering:** Before writing code, Antigravity interviewed the project owner with **50 game-design questions** and **20 account-system questions** to lock down exact 101 Okey rules, scoring edge cases, UI layout, languages, and 100% free hosting constraints.
2. **Zero-Dependency Full-Stack Architecture:** Engineered the complete backend and frontend using only built-in Node.js modules—including a custom RFC 6455 WebSocket server, a branch-and-bound optimal meld solver for smart AI bots, a pure-Node.js X.509 v3 TLS generator for local HTTPS, `crypto.scrypt` authentication, and a Supabase PostgREST adapter.
3. **Automated Testing & Live Production Debugging:** Wrote automated unit and integration test suites (`node --test`), fixed real-world issues such as client/server countdown clock skew and rack overflow spacing, and diagnosed live Render deployment logs (e.g. resolving PostgreSQL `service_role` table permissions in Supabase).
4. **End-to-End Cloud Setup:** Assisted directly in the browser to provision **Supabase** (Postgres schema & grants), configure **Brevo** (free 6-digit verification emails), create the **Google Cloud OAuth 2.0** client for Google Sign-In, wire all environment variables on **Render**, and polish this GitHub repository.

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).
