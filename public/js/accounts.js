window.AccountUI = (() => {
  const AVATAR_EMOJI = { tea: '☕', crown: '👑', cat: '🐱', coffee: '🎲' };
  const COUNTRY_FLAGS = {
    AZ: '🇦🇿', TR: '🇹🇷', RU: '🇷🇺', US: '🇺🇸', GB: '🇬🇧',
    DE: '🇩🇪', FR: '🇫🇷', UA: '🇺🇦', GE: '🇬🇪', KZ: '🇰🇿'
  };

  let sessionToken = localStorage.getItem('okey101_session') || null;
  let currentUser = null;
  let currentMatches = [];
  let pendingEmail = null;
  let onAuthChangeCb = null;
  let getCurrentRoomIdCb = () => null;
  let joinRoomCb = () => {};
  let toastCb = (msg) => alert(msg);

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function flagFor(code) {
    return COUNTRY_FLAGS[code] || '';
  }

  function renderAvatarHtml(occ) {
    if (occ && occ.photoUrl) {
      return `<img class="avatar-img" src="${escapeHtml(occ.photoUrl)}" alt="" />`;
    }
    return AVATAR_EMOJI[occ?.avatar] || '☕';
  }

  async function api(url, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
    const res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const errKey = data.error ? `err_${data.error}` : 'server_error';
      throw new Error(I18N.t(errKey));
    }
    return data;
  }

  function setSession(token, user) {
    sessionToken = token;
    currentUser = user;
    if (token) localStorage.setItem('okey101_session', token);
    else localStorage.removeItem('okey101_session');
    if (user) {
      localStorage.setItem('okey101_name', user.username);
      localStorage.setItem('okey101_avatar', user.avatar || 'tea');
    }
    updateTopbarAccountUI();
    if (onAuthChangeCb) onAuthChangeCb(currentUser);
  }

  function updateTopbarAccountUI() {
    const pill = document.getElementById('btn-account-pill');
    const btnFriends = document.getElementById('btn-friends');
    const btnAdmin = document.getElementById('btn-admin');
    if (!pill) return;

    if (currentUser) {
      pill.textContent = `${flagFor(currentUser.country)} ${currentUser.username} (${currentUser.elo})`;
      btnFriends.classList.remove('hidden');
      btnAdmin.classList.toggle('hidden', !currentUser.isAdmin);
    } else {
      pill.textContent = I18N.t('signIn');
      btnFriends.classList.add('hidden');
      btnAdmin.classList.add('hidden');
    }
  }

  // === Auth Modal ===
  function showAuthForm(which) {
    ['form-signin', 'form-signup', 'form-verify', 'form-forgot', 'form-reset'].forEach(id => {
      document.getElementById(id).classList.toggle('hidden', id !== which);
    });
    document.getElementById('tab-signin').classList.toggle('active', which === 'form-signin');
    document.getElementById('tab-signup').classList.toggle('active', which === 'form-signup');
  }

  function openAuthModal(mode = 'signin') {
    showAuthForm(mode === 'signup' ? 'form-signup' : 'form-signin');
    document.getElementById('auth-modal').classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  // === Google Sign-In Dynamic Loader ===
  async function initGoogleSignIn() {
    try {
      const cfg = await api('/api/config');
      if (!cfg.googleClientId) return;
      document.getElementById('google-divider').classList.remove('hidden');
      const wrap = document.getElementById('google-signin-wrap');
      wrap.classList.remove('hidden');

      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.onload = () => {
        if (!window.google?.accounts?.id) return;
        window.google.accounts.id.initialize({
          client_id: cfg.googleClientId,
          callback: async resp => {
            try {
              const res = await api('/api/auth/google', {
                method: 'POST',
                body: { credential: resp.credential }
              });
              setSession(res.sessionToken, res.user);
              closeModal('auth-modal');
              toastCb(`✓ ${res.user.username}`, 'success');
            } catch (e) {
              toastCb(e.message, 'penalty');
            }
          }
        });
        window.google.accounts.id.renderButton(wrap, {
          theme: 'filled_black',
          size: 'large',
          width: 320
        });
      };
      document.head.appendChild(script);
    } catch (_) {}
  }

  // === Custom Photo Resize & Crop to 128x128 JPEG ===
  function resizePhotoFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          canvas.width = 128;
          canvas.height = 128;
          const ctx = canvas.getContext('2d');
          const minSide = Math.min(img.width, img.height);
          const sx = (img.width - minSide) / 2;
          const sy = (img.height - minSide) / 2;
          ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, 128, 128);
          resolve(canvas.toDataURL('image/jpeg', 0.8));
        };
        img.onerror = reject;
        img.src = reader.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  // === My Profile Modal ===
  async function openProfileModal() {
    if (!currentUser) return openAuthModal('signin');
    try {
      const res = await api('/api/auth/me');
      currentUser = res.user;
      currentMatches = res.matches || [];
      updateTopbarAccountUI();
    } catch (_) {}

    const u = currentUser;
    let draftPhoto = u.photoUrl || null;
    const body = document.getElementById('profile-modal-body');

    const countryOptions = Object.entries(COUNTRY_FLAGS)
      .map(([c, fl]) => `<option value="${c}" ${u.country === c ? 'selected' : ''}>${fl} ${c}</option>`)
      .join('');

    const matchesHtml =
      currentMatches.length === 0
        ? `<div class="muted-note">${I18N.t('noMatchesYet')}</div>`
        : currentMatches
            .map(m => {
              const meRow = (m.players_json || []).find(p => p.userId === u.id);
              const delta = meRow?.eloDelta ?? 0;
              const deltaStr = delta >= 0 ? `+${delta}` : String(delta);
              const dateStr = new Date(m.created_at).toLocaleDateString();
              return `
                <div class="match-row">
                  <div>
                    <strong>${meRow?.isWinner ? '🏆 ' : ''}${escapeHtml(m.room_name)}</strong>
                    <div class="muted-note" style="text-align:left;margin:0">${dateStr} • ${m.team_mode.toUpperCase()} • ${m.rounds_played} ${I18N.t('roundsUnit')}</div>
                  </div>
                  <div style="text-align:right">
                    <div class="${meRow?.isWinner ? 'score-neg' : 'score-pos'}">${meRow?.score ?? 0}</div>
                    <div style="font-size:0.74rem;color:var(--gold)">ELO ${deltaStr}</div>
                  </div>
                </div>
              `;
            })
            .join('');

    body.innerHTML = `
      <div class="profile-top-row">
        <div class="profile-photo-preview" id="prof-photo-preview">${renderAvatarHtml(u)}</div>
        <div style="flex:1">
          <input type="file" id="prof-photo-input" accept="image/*" class="hidden" />
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" id="btn-prof-upload" class="btn btn-sm btn-gold">${I18N.t('uploadPhoto')}</button>
            <button type="button" id="btn-prof-rm-photo" class="btn btn-sm btn-wood">${I18N.t('removePhoto')}</button>
            <button type="button" id="btn-prof-signout" class="btn btn-sm btn-danger-outline">${I18N.t('signOut')}</button>
          </div>
        </div>
      </div>

      <div class="stats-grid">
        <div class="stat-box"><div class="stat-val">${u.elo}</div><div class="stat-lbl">${I18N.t('eloLabel')}</div></div>
        <div class="stat-box"><div class="stat-val">${u.gamesPlayed}</div><div class="stat-lbl">${I18N.t('gamesPlayed')}</div></div>
        <div class="stat-box"><div class="stat-val">${u.wins}/${u.losses}</div><div class="stat-lbl">${I18N.t('winsLosses')}</div></div>
        <div class="stat-box"><div class="stat-val">${u.winRate}%</div><div class="stat-lbl">${I18N.t('winRateLabel')}</div></div>
        <div class="stat-box"><div class="stat-val">${u.okeyFinishes}</div><div class="stat-lbl">${I18N.t('okeyFinishesLabel')}</div></div>
        <div class="stat-box"><div class="stat-val">${u.totalPenalties}</div><div class="stat-lbl">${I18N.t('totalPenaltiesLabel')}</div></div>
      </div>

      <div class="form-group">
        <label>${I18N.t('usernameLabel')}</label>
        <input id="prof-username" type="text" maxlength="18" value="${escapeHtml(u.username)}" />
      </div>
      <div class="form-group">
        <label>${I18N.t('countryLabel')}</label>
        <select id="prof-country" class="profile-select">${countryOptions}</select>
      </div>
      <div class="form-group">
        <label>${I18N.t('bioLabel')}</label>
        <input id="prof-bio" type="text" maxlength="100" value="${escapeHtml(u.bio)}" />
      </div>
      <button type="button" id="btn-prof-save" class="btn btn-emerald btn-full">${I18N.t('saveProfile')}</button>

      <h3 style="color:var(--gold);margin:16px 0 8px;font-size:0.92rem">${I18N.t('matchHistoryTitle')}</h3>
      <div>${matchesHtml}</div>
    `;

    document.getElementById('btn-prof-upload').onclick = () => document.getElementById('prof-photo-input').click();
    document.getElementById('prof-photo-input').onchange = async ev => {
      const file = ev.target.files?.[0];
      if (!file) return;
      try {
        draftPhoto = await resizePhotoFile(file);
        document.getElementById('prof-photo-preview').innerHTML = `<img class="avatar-img" src="${draftPhoto}" alt="" />`;
      } catch (_) {}
    };
    document.getElementById('btn-prof-rm-photo').onclick = () => {
      draftPhoto = null;
      document.getElementById('prof-photo-preview').innerHTML = AVATAR_EMOJI[u.avatar] || '☕';
    };
    document.getElementById('btn-prof-save').onclick = async () => {
      try {
        const res = await api('/api/profile', {
          method: 'PUT',
          body: {
            username: document.getElementById('prof-username').value.trim(),
            country: document.getElementById('prof-country').value,
            bio: document.getElementById('prof-bio').value.trim(),
            photoUrl: draftPhoto
          }
        });
        setSession(sessionToken, res.user);
        toastCb('✓', 'success');
        closeModal('profile-modal');
      } catch (e) {
        toastCb(e.message, 'penalty');
      }
    };
    document.getElementById('btn-prof-signout').onclick = async () => {
      await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
      setSession(null, null);
      closeModal('profile-modal');
    };

    document.getElementById('profile-modal').classList.remove('hidden');
  }

  // === Public Player Profile Popup (Q15) ===
  async function openPublicProfile(username) {
    if (!username) return;
    try {
      const res = await api(`/api/users/${encodeURIComponent(username)}`);
      const u = res.user;
      document.getElementById('pub-prof-title').textContent = `${flagFor(u.country)} ${u.username}`;
      const onlineStr = res.online?.online
        ? `<span class="online-dot on"></span>${res.online.roomName ? `${I18N.t('inRoomStatus')}: ${escapeHtml(res.online.roomName)}` : I18N.t('onlineStatus')}`
        : `<span class="online-dot off"></span>${I18N.t('offlineStatus')}`;

      const canAddFriend = currentUser && currentUser.id !== u.id;
      document.getElementById('pub-prof-body').innerHTML = `
        <div class="profile-top-row">
          <div class="profile-photo-preview">${renderAvatarHtml(u)}</div>
          <div>
            <div style="font-weight:700;font-size:1.05rem">${escapeHtml(u.username)}</div>
            <div style="font-size:0.8rem;color:var(--text-muted);margin:2px 0">${onlineStr}</div>
            ${u.bio ? `<div style="font-size:0.82rem;margin-top:4px;font-style:italic">"${escapeHtml(u.bio)}"</div>` : ''}
          </div>
        </div>
        <div class="stats-grid">
          <div class="stat-box"><div class="stat-val">${u.elo}</div><div class="stat-lbl">${I18N.t('eloLabel')}</div></div>
          <div class="stat-box"><div class="stat-val">${u.gamesPlayed}</div><div class="stat-lbl">${I18N.t('gamesPlayed')}</div></div>
          <div class="stat-box"><div class="stat-val">${u.wins}/${u.losses}</div><div class="stat-lbl">${I18N.t('winsLosses')}</div></div>
          <div class="stat-box"><div class="stat-val">${u.winRate}%</div><div class="stat-lbl">${I18N.t('winRateLabel')}</div></div>
          <div class="stat-box"><div class="stat-val">${u.okeyFinishes}</div><div class="stat-lbl">${I18N.t('okeyFinishesLabel')}</div></div>
          <div class="stat-box"><div class="stat-val">${u.totalPenalties}</div><div class="stat-lbl">${I18N.t('totalPenaltiesLabel')}</div></div>
        </div>
        ${canAddFriend ? `<button type="button" id="btn-pub-add-friend" class="btn btn-gold btn-full">➕ ${I18N.t('addFriendBtn')}</button>` : ''}
      `;

      const addBtn = document.getElementById('btn-pub-add-friend');
      if (addBtn) {
        addBtn.onclick = async () => {
          try {
            await api('/api/friends/request', { method: 'POST', body: { username: u.username } });
            toastCb('✓', 'success');
          } catch (e) {
            toastCb(e.message, 'penalty');
          }
        };
      }
      document.getElementById('public-profile-modal').classList.remove('hidden');
    } catch (e) {
      toastCb(e.message, 'penalty');
    }
  }

  // === Leaderboard Modal ===
  async function loadLeaderboard(sort = 'elo') {
    document.querySelectorAll('[data-lb-sort]').forEach(b => {
      b.classList.toggle('active', b.dataset.lbSort === sort);
    });
    const body = document.getElementById('leaderboard-body');
    try {
      const res = await api(`/api/leaderboard?sort=${encodeURIComponent(sort)}`);
      const rows = res.leaderboard || [];
      if (rows.length === 0) {
        body.innerHTML = `<div class="muted-note">${I18N.t('noMatchesYet')}</div>`;
        return;
      }
      body.innerHTML = `
        <table class="score-table">
          <thead>
            <tr>
              <th>#</th>
              <th>${I18N.t('colPlayer')}</th>
              <th>${I18N.t('eloLabel')}</th>
              <th>${I18N.t('winsLosses')}</th>
              <th>${I18N.t('winRateLabel')}</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (u, i) => `
              <tr class="${i === 0 ? 'winner-row' : ''}">
                <td><strong>${i + 1}.</strong></td>
                <td>
                  <span class="clickable-name" data-open-user="${escapeHtml(u.username)}">
                    ${flagFor(u.country)} ${escapeHtml(u.username)}
                  </span>
                </td>
                <td><strong>${u.elo}</strong></td>
                <td>${u.wins}/${u.losses}</td>
                <td>${u.winRate}%</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      `;
      body.querySelectorAll('[data-open-user]').forEach(el => {
        el.onclick = () => openPublicProfile(el.dataset.openUser);
      });
    } catch (e) {
      body.innerHTML = `<div class="muted-note">${escapeHtml(e.message)}</div>`;
    }
  }

  // === Friends Modal ===
  async function loadFriendsModal() {
    if (!currentUser) return;
    const body = document.getElementById('friends-body');
    const curRoomId = getCurrentRoomIdCb();
    try {
      const res = await api('/api/friends');
      let html = '';

      if (res.incoming.length > 0) {
        html += `<h4 style="color:var(--gold);margin:8px 0 6px;font-size:0.82rem">${I18N.t('incomingRequests')}</h4>`;
        res.incoming.forEach(item => {
          html += `
            <div class="friend-row">
              <span>${flagFor(item.user.country)} ${escapeHtml(item.user.username)}</span>
              <div style="display:flex;gap:5px">
                <button class="btn btn-xs btn-emerald" data-fr-accept="${item.friendshipId}">${I18N.t('acceptBtn')}</button>
                <button class="btn btn-xs btn-danger-outline" data-fr-rm="${item.friendshipId}">${I18N.t('removeBtn')}</button>
              </div>
            </div>
          `;
        });
      }

      html += `<h4 style="color:var(--gold);margin:10px 0 6px;font-size:0.82rem">${I18N.t('myFriends')} (${res.friends.length})</h4>`;
      if (res.friends.length === 0) {
        html += `<div class="muted-note">-</div>`;
      } else {
        res.friends.forEach(item => {
          const on = item.online?.online;
          html += `
            <div class="friend-row">
              <div>
                <span class="online-dot ${on ? 'on' : 'off'}"></span>
                <span class="clickable-name" data-open-user="${escapeHtml(item.user.username)}">${flagFor(item.user.country)} ${escapeHtml(item.user.username)}</span>
              </div>
              <div style="display:flex;gap:5px">
                ${on && curRoomId ? `<button class="btn btn-xs btn-gold" data-fr-invite="${item.user.id}">${I18N.t('inviteBtn')}</button>` : ''}
                <button class="btn btn-xs btn-danger-outline" data-fr-rm="${item.friendshipId}">${I18N.t('removeBtn')}</button>
              </div>
            </div>
          `;
        });
      }

      body.innerHTML = html;
      body.querySelectorAll('[data-open-user]').forEach(el => {
        el.onclick = () => openPublicProfile(el.dataset.openUser);
      });
      body.querySelectorAll('[data-fr-accept]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/friends/accept', { method: 'POST', body: { friendshipId: btn.dataset.frAccept } });
          loadFriendsModal();
        };
      });
      body.querySelectorAll('[data-fr-rm]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/friends/remove', { method: 'POST', body: { friendshipId: btn.dataset.frRm } });
          loadFriendsModal();
        };
      });
      body.querySelectorAll('[data-fr-invite]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/friends/invite', {
            method: 'POST',
            body: { friendId: btn.dataset.frInvite, roomId: curRoomId }
          });
          toastCb('✓', 'success');
        };
      });
    } catch (e) {
      body.innerHTML = `<div class="muted-note">${escapeHtml(e.message)}</div>`;
    }
  }

  // === Admin Panel Modal ===
  async function loadAdminModal() {
    const body = document.getElementById('admin-body');
    try {
      const res = await api('/api/admin/overview');
      const roomsHtml =
        res.rooms.length === 0
          ? `<div class="muted-note">${I18N.t('noRoomsYet')}</div>`
          : res.rooms
              .map(
                r => `
            <div class="friend-row">
              <span><strong>${escapeHtml(r.name)}</strong> (${r.id}) • ${r.playerCount}/4</span>
              <button class="btn btn-xs btn-danger" data-adm-close="${r.id}">${I18N.t('closeRoomBtn')}</button>
            </div>`
              )
              .join('');

      const usersHtml = res.users
        .map(
          u => `
          <div class="friend-row">
            <div>
              <strong>${escapeHtml(u.username)}</strong> <span style="font-size:0.74rem;color:var(--text-muted)">(${escapeHtml(u.email)})</span>
              ${u.isBanned ? '<span class="mini-badge offline">BANNED</span>' : ''}
            </div>
            <div style="display:flex;gap:5px">
              ${
                !u.isAdmin
                  ? `<button class="btn btn-xs ${u.isBanned ? 'btn-emerald' : 'btn-danger'}" data-adm-ban="${u.id}">${u.isBanned ? I18N.t('unbanBtn') : I18N.t('banBtn')}</button>`
                  : ''
              }
              <button class="btn btn-xs btn-wood" data-adm-reset="${u.id}">${I18N.t('resetPassBtn')}</button>
            </div>
          </div>`
        )
        .join('');

      body.innerHTML = `
        <h4 style="color:var(--gold);margin-bottom:6px">${I18N.t('activeRoomsTitle')} (${res.rooms.length})</h4>
        <div>${roomsHtml}</div>
        <h4 style="color:var(--gold);margin:14px 0 6px">${I18N.t('allUsersTitle')} (${res.users.length})</h4>
        <div>${usersHtml}</div>
      `;

      body.querySelectorAll('[data-adm-close]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/admin/close-room', { method: 'POST', body: { roomId: btn.dataset.admClose } });
          loadAdminModal();
        };
      });
      body.querySelectorAll('[data-adm-ban]').forEach(btn => {
        btn.onclick = async () => {
          await api('/api/admin/ban', { method: 'POST', body: { userId: btn.dataset.admBan } });
          loadAdminModal();
        };
      });
      body.querySelectorAll('[data-adm-reset]').forEach(btn => {
        btn.onclick = async () => {
          const r = await api('/api/admin/reset-password', { method: 'POST', body: { userId: btn.dataset.admReset } });
          window.alert(`Temporary password: ${r.tempPassword}`);
        };
      });
    } catch (e) {
      body.innerHTML = `<div class="muted-note">${escapeHtml(e.message)}</div>`;
    }
  }

  // === Init & Event Bindings ===
  async function init(opts = {}) {
    onAuthChangeCb = opts.onAuthChange;
    getCurrentRoomIdCb = opts.getCurrentRoomId || (() => null);
    joinRoomCb = opts.joinRoom || (() => {});
    toastCb = opts.toast || toastCb;

    // Close modal buttons
    document.querySelectorAll('[data-close-modal]').forEach(btn => {
      btn.onclick = () => closeModal(btn.dataset.closeModal);
    });

    document.getElementById('tab-signin').onclick = () => showAuthForm('form-signin');
    document.getElementById('tab-signup').onclick = () => showAuthForm('form-signup');
    document.getElementById('btn-open-forgot').onclick = () => showAuthForm('form-forgot');
    document.getElementById('btn-continue-guest').onclick = () => closeModal('auth-modal');

    document.getElementById('btn-account-pill').onclick = () => {
      if (currentUser) openProfileModal();
      else openAuthModal('signin');
    };

    document.getElementById('btn-leaderboard').onclick = () => {
      document.getElementById('leaderboard-modal').classList.remove('hidden');
      loadLeaderboard('elo');
    };
    document.querySelectorAll('[data-lb-sort]').forEach(btn => {
      btn.onclick = () => loadLeaderboard(btn.dataset.lbSort);
    });

    document.getElementById('btn-friends').onclick = () => {
      document.getElementById('friend-add-input').placeholder = I18N.t('addFriendPlaceholder');
      document.getElementById('friends-modal').classList.remove('hidden');
      loadFriendsModal();
    };
    document.getElementById('btn-friend-add').onclick = async () => {
      const inp = document.getElementById('friend-add-input');
      const uname = inp.value.trim();
      if (!uname) return;
      try {
        await api('/api/friends/request', { method: 'POST', body: { username: uname } });
        inp.value = '';
        toastCb('✓', 'success');
        loadFriendsModal();
      } catch (e) {
        toastCb(e.message, 'penalty');
      }
    };

    document.getElementById('btn-admin').onclick = () => {
      document.getElementById('admin-modal').classList.remove('hidden');
      loadAdminModal();
    };

    // Auth form submissions
    document.getElementById('form-signin').onsubmit = async ev => {
      ev.preventDefault();
      try {
        const res = await api('/api/auth/login', {
          method: 'POST',
          body: {
            email: document.getElementById('signin-email').value.trim(),
            password: document.getElementById('signin-password').value
          }
        });
        setSession(res.sessionToken, res.user);
        closeModal('auth-modal');
        toastCb(`✓ ${res.user.username}`, 'success');
      } catch (e) {
        toastCb(e.message, 'penalty');
      }
    };

    document.getElementById('form-signup').onsubmit = async ev => {
      ev.preventDefault();
      try {
        const email = document.getElementById('signup-email').value.trim();
        const res = await api('/api/auth/register', {
          method: 'POST',
          body: {
            email,
            username: document.getElementById('signup-username').value.trim(),
            password: document.getElementById('signup-password').value
          }
        });
        pendingEmail = email;
        document.getElementById('verify-info-text').textContent = res.devCode
          ? `Code sent to ${email} (Dev code: ${res.devCode})`
          : `6-digit code sent to ${email}`;
        showAuthForm('form-verify');
      } catch (e) {
        toastCb(e.message, 'penalty');
      }
    };

    document.getElementById('form-verify').onsubmit = async ev => {
      ev.preventDefault();
      try {
        const res = await api('/api/auth/verify', {
          method: 'POST',
          body: {
            email: pendingEmail,
            code: document.getElementById('verify-code').value.trim()
          }
        });
        setSession(res.sessionToken, res.user);
        closeModal('auth-modal');
        toastCb(`✓ ${res.user.username}`, 'success');
      } catch (e) {
        toastCb(e.message, 'penalty');
      }
    };

    document.getElementById('form-forgot').onsubmit = async ev => {
      ev.preventDefault();
      try {
        const email = document.getElementById('forgot-email').value.trim();
        const res = await api('/api/auth/forgot', { method: 'POST', body: { email } });
        pendingEmail = email;
        document.getElementById('reset-info-text').textContent = res.devCode
          ? `Reset code sent to ${email} (Dev code: ${res.devCode})`
          : `Reset code sent to ${email}`;
        showAuthForm('form-reset');
      } catch (e) {
        toastCb(e.message, 'penalty');
      }
    };

    document.getElementById('form-reset').onsubmit = async ev => {
      ev.preventDefault();
      try {
        await api('/api/auth/reset', {
          method: 'POST',
          body: {
            email: pendingEmail,
            code: document.getElementById('reset-code').value.trim(),
            newPassword: document.getElementById('reset-new-password').value
          }
        });
        toastCb('✓', 'success');
        showAuthForm('form-signin');
      } catch (e) {
        toastCb(e.message, 'penalty');
      }
    };

    // Restore saved 30-day session on page load (Q4)
    if (sessionToken) {
      try {
        const res = await api('/api/auth/me');
        currentUser = res.user;
        currentMatches = res.matches || [];
      } catch (_) {
        sessionToken = null;
        localStorage.removeItem('okey101_session');
      }
    }
    updateTopbarAccountUI();
    initGoogleSignIn();
    return currentUser;
  }

  return {
    init,
    getSessionToken: () => sessionToken,
    getUser: () => currentUser,
    renderAvatarHtml,
    flagFor,
    openAuthModal,
    openProfileModal,
    openPublicProfile,
    updateTopbarAccountUI,
    onSessionKicked: () => {
      setSession(null, null);
      toastCb(I18N.t('sessionKickedMsg'), 'penalty');
    },
    onFriendInvite: data => {
      if (window.confirm(`${data.fromUsername} ${I18N.t('friendInviteReceived')} ${data.roomName} (${data.roomId})?`)) {
        joinRoomCb(data.roomId, data.hasPassword);
      }
    }
  };
})();
