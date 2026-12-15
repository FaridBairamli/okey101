(() => {
  const AVATAR_EMOJI = { tea: '☕', crown: '👑', cat: '🐱', coffee: '🎲' };

  // Persistent identity for reconnection (Q26, Q48)
  function getOrCreateToken() {
    let tok = localStorage.getItem('okey101_token');
    if (!tok) {
      tok = 'p_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem('okey101_token', tok);
    }
    return tok;
  }

  const myToken = getOrCreateToken();
  let myName = localStorage.getItem('okey101_name') || '';
  let myAvatar = localStorage.getItem('okey101_avatar') || 'tea';

  let ws = null;
  let reconnectTimer = null;
  let appState = null; // { me, lobby, game } when inside a room; null when in Room Browser
  let roomsDirectory = [];
  let selectedSlotIdx = null;
  let draggedSlotIdx = null;
  let lastKnownRound = 0;
  let lastKnownTurn = -1;
  let unreadChat = 0;
  let localTurnDeadline = null;
  let timerTickInterval = null;

  const urlParams = new URLSearchParams(location.search);
  const initialRoomParam = urlParams.get('room') ? urlParams.get('room').trim().toUpperCase() : null;

  // === DOM refs ===
  const elRoomsView = document.getElementById('rooms-view');
  const elLobbyView = document.getElementById('lobby-view');
  const elGameView = document.getElementById('game-view');
  const elGameMetaBar = document.getElementById('game-meta-bar');
  const elHostGameControls = document.getElementById('host-game-controls');
  const elBtnLeaveRoom = document.getElementById('btn-leave-room');
  const elBtnScoreboard = document.getElementById('btn-scoreboard');
  const elBtnChatToggle = document.getElementById('btn-chat-toggle');
  const elChatDrawer = document.getElementById('chat-drawer');
  const elChatUnread = document.getElementById('chat-unread');
  const elChatMessages = document.getElementById('chat-messages');
  const elScoreModal = document.getElementById('scoreboard-modal');

  // === WebSocket Client with Auto-Reconnect ===
  function connectWS() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}`);

    ws.addEventListener('open', () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      sendEvent('hello', {
        token: myToken,
        sessionToken: AccountUI.getSessionToken(),
        name: myName || undefined,
        avatar: myAvatar,
        preferredRoomId: initialRoomParam
      });
    });

    ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(ev.data);
        handleServerEvent(msg.event, msg.data);
      } catch (_) {}
    });

    ws.addEventListener('close', () => {
      reconnectTimer = setTimeout(connectWS, 1500);
    });
  }

  function sendEvent(event, data = {}) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ event, data }));
    }
  }

  // === Toast helper ===
  function showToast(text, kind = 'info') {
    const container = document.getElementById('toast-container');
    const div = document.createElement('div');
    div.className = `toast ${kind}`;
    div.textContent = text;
    container.appendChild(div);
    setTimeout(() => div.remove(), 3400);
  }

  // === Server Event Handling ===
  function handleServerEvent(event, data) {
    if (event === 'rooms_list') {
      roomsDirectory = data.rooms || [];
      if (!appState) {
        renderAll();
      }
      return;
    }

    if (event === 'left_room') {
      appState = null;
      selectedSlotIdx = null;
      lastKnownRound = 0;
      lastKnownTurn = -1;
      elChatDrawer.classList.add('hidden');
      elScoreModal.classList.add('hidden');
      if (history.replaceState) {
        history.replaceState(null, '', location.pathname);
      }
      sendEvent('list_rooms');
      renderAll();
      return;
    }

    if (event === 'state_update') {
      const prevStatus = appState?.game?.status;
      appState = data;
      // Compute local deadline from server-sent relative remaining ms (eliminates clock skew!)
      if (typeof data.lobby?.turnRemainingMs === 'number' && !data.game?.paused) {
        localTurnDeadline = Date.now() + data.lobby.turnRemainingMs;
      } else {
        localTurnDeadline = null;
      }
      if (data.lobby?.roomId && history.replaceState) {
        const expected = `?room=${data.lobby.roomId}`;
        if (location.search !== expected) {
          history.replaceState(null, '', `${location.pathname}${expected}`);
        }
      }

      // Sync rack when playing
      if (data.game.status === 'playing' && !data.me.isSpectator) {
        if (data.game.roundNumber !== lastKnownRound) {
          RackManager.clearRack();
          lastKnownRound = data.game.roundNumber;
          selectedSlotIdx = null;
        }
        RackManager.syncHand(data.game.myHand);

        // Chime when it becomes our turn
        if (data.game.currentTurn === data.me.seat && lastKnownTurn !== data.me.seat) {
          SoundFX.playTurnChime();
        }
        lastKnownTurn = data.game.currentTurn;
      } else {
        lastKnownTurn = -1;
      }

      renderAll();

      // Auto-open scoreboard modal on round_end / match_end
      if (
        (data.game.status === 'round_end' || data.game.status === 'match_end') &&
        prevStatus !== data.game.status
      ) {
        openScoreboardModal(true);
      } else if (data.game.status === 'playing' && prevStatus !== 'playing') {
        elScoreModal.classList.add('hidden');
      }
      return;
    }

    if (event === 'action_error') {
      const key = `err_${data.error}`;
      showToast(I18N.t(key), 'penalty');
      SoundFX.playPenalty();
      return;
    }

    if (event === 'game_event') {
      if (data.type === 'round_start') {
        SoundFX.playShuffle();
      } else if (data.type === 'opened_melds') {
        SoundFX.playOpenChord();
      } else if (data.type === 'layoff' || data.type === 'swap_okey') {
        SoundFX.playTileClack(1.25);
      } else if (data.type === 'penalty') {
        SoundFX.playPenalty();
        const seatInfo = appState?.lobby?.seats?.[data.seat];
        const who = seatInfo ? seatInfo.name : `Seat ${data.seat + 1}`;
        const msg =
          data.reason === 'playable_discard'
            ? `${who}: ${I18N.t('penaltyPlayable')}`
            : `${who}: ${I18N.t('penaltyDiscardPickup')}`;
        showToast(msg, 'penalty');
      } else if (data.type === 'timeout_discard') {
        const seatInfo = appState?.lobby?.seats?.[data.seat];
        const who = seatInfo ? seatInfo.name : '';
        showToast(`${who} — ${I18N.t('timeoutNotice')}`, 'info');
      } else if (data.type === 'round_end') {
        SoundFX.playWinFanfare();
      }
      return;
    }

    if (event === 'chat_history') {
      elChatMessages.innerHTML = '';
      (data || []).forEach(appendChatMessage);
      return;
    }

    if (event === 'chat_message') {
      appendChatMessage(data);
      showChatBubble(data);
      if (elChatDrawer.classList.contains('hidden')) {
        unreadChat++;
        elChatUnread.classList.remove('hidden');
      }
      return;
    }

    if (event === 'player_reaction') {
      showReactionBubble(data);
      return;
    }

    if (event === 'kicked') {
      showToast('You were removed from the seat by the host.', 'penalty');
      return;
    }

    if (event === 'session_kicked') {
      AccountUI.onSessionKicked();
      return;
    }

    if (event === 'room_closed_by_admin') {
      showToast(I18N.t('roomClosedAdminMsg'), 'penalty');
      return;
    }

    if (event === 'friend_invite') {
      AccountUI.onFriendInvite(data);
      return;
    }
  }

  // === Translations ===
  function applyI18nStatic() {
    document.querySelectorAll('[data-i18n]').forEach(el => {
      el.textContent = I18N.t(el.dataset.i18n);
    });
    document.getElementById('app-title').textContent = I18N.t('appTitle');
    document.getElementById('input-name').placeholder = I18N.t('nicknamePlaceholder');
    document.getElementById('browser-name').placeholder = I18N.t('nicknamePlaceholder');
    document.getElementById('input-room-name').placeholder = I18N.t('roomNamePlaceholder');
    document.getElementById('input-room-pass').placeholder = I18N.t('roomPassPlaceholder');
    document.getElementById('input-join-code').placeholder = I18N.t('roomCodePlaceholder');
    document.getElementById('chat-input').placeholder = I18N.t('chatPlaceholder');

    document.querySelectorAll('.lang-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.lang === I18N.getLang());
    });
  }

  // === Rendering ===
  function renderAll() {
    applyI18nStatic();
    AccountUI.updateTopbarAccountUI();

    if (!appState) {
      elRoomsView.classList.remove('hidden');
      elLobbyView.classList.add('hidden');
      elGameView.classList.add('hidden');
      elGameMetaBar.classList.add('hidden');
      elHostGameControls.classList.add('hidden');
      elBtnLeaveRoom.classList.add('hidden');
      elBtnScoreboard.classList.add('hidden');
      elBtnChatToggle.classList.add('hidden');
      renderRoomBrowser();
      return;
    }

    const { me, lobby, game } = appState;
    const inLobby = game.status === 'lobby';

    elRoomsView.classList.add('hidden');
    elLobbyView.classList.toggle('hidden', !inLobby);
    elGameView.classList.toggle('hidden', inLobby);
    elGameMetaBar.classList.toggle('hidden', inLobby);
    elBtnLeaveRoom.classList.remove('hidden');
    elBtnChatToggle.classList.remove('hidden');
    elBtnScoreboard.classList.toggle('hidden', inLobby);
    elHostGameControls.classList.toggle('hidden', inLobby || !me.isHost);

    if (inLobby) {
      renderLobby(me, lobby, game);
    } else {
      renderGame(me, lobby, game);
    }
  }

  function renderRoomBrowser() {
    const bName = document.getElementById('browser-name');
    if (document.activeElement !== bName) bName.value = myName;
    document.querySelectorAll('#browser-avatar-picker .avatar-opt').forEach(btn => {
      btn.classList.toggle('selected', btn.dataset.avatar === myAvatar);
    });

    const listEl = document.getElementById('rooms-list');
    listEl.innerHTML = '';

    if (roomsDirectory.length === 0) {
      listEl.innerHTML = `<div class="muted-note" style="padding:24px 0">${I18N.t('noRoomsYet')}</div>`;
      return;
    }

    roomsDirectory.forEach(room => {
      const card = document.createElement('div');
      card.className = 'room-row-card';
      const statusTxt = room.status === 'lobby' ? I18N.t('statusLobby') : I18N.t('statusPlaying');
      const modeTxt = room.teamMode === 'esli' ? I18N.t('modeEsli') : I18N.t('modeTekli');

      card.innerHTML = `
        <div class="room-row-main">
          <div class="room-row-title">
            <span>${room.hasPassword ? '🔒' : '🟢'}</span>
            <span>${escapeHtml(room.name)}</span>
            <span class="room-code-pill">${room.id}</span>
          </div>
          <div class="room-row-meta">
            <span>👥 ${room.playerCount}/4</span>
            <span>${modeTxt}</span>
            <span>${statusTxt}</span>
          </div>
        </div>
      `;

      const joinBtn = document.createElement('button');
      joinBtn.className = 'btn btn-sm btn-gold';
      joinBtn.textContent = I18N.t('joinRoomBtn');
      joinBtn.onclick = () => promptAndJoinRoom(room.id, room.hasPassword);
      card.appendChild(joinBtn);
      listEl.appendChild(card);
    });
  }

  function promptAndJoinRoom(roomId, hasPassword) {
    syncBrowserProfile();
    let password = '';
    if (hasPassword) {
      const entered = window.prompt(I18N.t('enterPasswordPrompt'));
      if (entered === null) return;
      password = entered;
    }
    sendEvent('join_room', {
      token: myToken,
      sessionToken: AccountUI.getSessionToken(),
      name: myName || undefined,
      avatar: myAvatar,
      roomId,
      password
    });
  }

  function syncBrowserProfile() {
    const bName = document.getElementById('browser-name');
    if (bName) {
      myName = bName.value.trim();
      localStorage.setItem('okey101_name', myName);
      localStorage.setItem('okey101_avatar', myAvatar);
    }
  }

  function renderLobby(me, lobby, game) {
    document.getElementById('room-header-title').textContent = `${lobby.hasPassword ? '🔒 ' : ''}${lobby.roomName}`;
    document.getElementById('room-header-sub').textContent = `${I18N.t('roomCodeLabel')}: ${lobby.roomId}`;

    // Profile inputs
    const nameInput = document.getElementById('input-name');
    if (document.activeElement !== nameInput) {
      const mySeatObj = me.seat !== null ? lobby.seats[me.seat] : null;
      if (mySeatObj && !myName) myName = mySeatObj.name;
      nameInput.value = myName;
    }
    document.querySelectorAll('#avatar-picker .avatar-opt').forEach(btn => {
      btn.classList.toggle('selected', btn.dataset.avatar === myAvatar);
    });

    // Shareable Room URLs (Public URL + Local LAN URLs if local)
    const urlsEl = document.getElementById('lan-urls-list');
    urlsEl.innerHTML = '';
    const shareUrls = [];
    const currentShare = `${location.origin}/?room=${lobby.roomId}`;
    shareUrls.push({ url: currentShare });
    if (!lobby.isCloud && lobby.lanUrls && lobby.lanUrls.length > 0) {
      lobby.lanUrls.forEach(u => {
        const full = `${u.url}/?room=${lobby.roomId}`;
        if (!shareUrls.some(x => x.url === full)) shareUrls.push({ url: full });
      });
    }
    shareUrls.forEach(u => {
      const chip = document.createElement('div');
      chip.className = 'lan-url-chip';
      chip.innerHTML = `<span>${u.url}</span>`;
      const copyBtn = document.createElement('button');
      copyBtn.className = 'btn btn-xs btn-gold';
      copyBtn.textContent = I18N.t('copyUrl');
      copyBtn.onclick = () => {
        navigator.clipboard?.writeText(u.url).catch(() => {});
        copyBtn.textContent = I18N.t('copied');
        setTimeout(() => (copyBtn.textContent = I18N.t('copyUrl')), 1500);
      };
      chip.appendChild(copyBtn);
      urlsEl.appendChild(chip);
    });

    // Seats
    const seatsEl = document.getElementById('lobby-seats');
    seatsEl.innerHTML = '';
    const isEsli = game.settings.teamMode === 'esli';

    lobby.seats.forEach((occ, idx) => {
      const card = document.createElement('div');
      card.className = `seat-card${me.seat === idx ? ' mine' : ''}`;
      const teamLabel = idx % 2 === 0 ? I18N.t('teamA') : I18N.t('teamB');
      const teamClass = idx % 2 === 0 ? 'team-a' : 'team-b';

      let html = `
        <div class="seat-top-row">
          <span>${I18N.t('seat')} ${idx + 1}</span>
          ${isEsli ? `<span class="team-tag ${teamClass}">${teamLabel}</span>` : ''}
        </div>
      `;

      if (occ) {
        const nameHtml = occ.userId
          ? `<span class="clickable-name" data-open-user="${escapeHtml(occ.name)}">${AccountUI.flagFor(occ.country)} ${escapeHtml(occ.name)}</span>`
          : escapeHtml(occ.name);
        html += `
          <div class="seat-occupant">
            <div class="seat-avatar">${AccountUI.renderAvatarHtml(occ)}</div>
            <div>
              <div class="seat-name">${nameHtml}</div>
              <div class="seat-badges">
                ${occ.isHost ? `<span class="mini-badge host">${I18N.t('hostBadge')}</span>` : ''}
                ${occ.isBot ? `<span class="mini-badge bot">${I18N.t('botBadge')}</span>` : ''}
                ${!occ.connected ? `<span class="mini-badge offline">${I18N.t('offlineBadge')}</span>` : ''}
              </div>
            </div>
          </div>
        `;
      } else {
        html += `<div class="muted-note" style="text-align:left">${I18N.t('emptySeat')}</div>`;
      }

      card.innerHTML = html;

      const actions = document.createElement('div');
      actions.className = 'seat-actions';

      if (!occ) {
        const sitBtn = document.createElement('button');
        sitBtn.className = 'btn btn-xs btn-emerald';
        sitBtn.textContent = I18N.t('sitHere');
        sitBtn.onclick = () => sendEvent('select_seat', { seatIndex: idx });
        actions.appendChild(sitBtn);

        if (me.isHost) {
          const botBtn = document.createElement('button');
          botBtn.className = 'btn btn-xs btn-wood';
          botBtn.textContent = I18N.t('addBot');
          botBtn.onclick = () => sendEvent('add_bot', { seatIndex: idx });
          actions.appendChild(botBtn);
        }
      } else if (occ.isBot) {
        // Any human can take a bot's chair (replacing & disabling the bot)
        if (me.seat !== idx) {
          const takeBtn = document.createElement('button');
          takeBtn.className = 'btn btn-xs btn-emerald';
          takeBtn.textContent = I18N.t('takeBotSeat');
          takeBtn.onclick = () => sendEvent('select_seat', { seatIndex: idx });
          actions.appendChild(takeBtn);
        }
        if (me.isHost) {
          const rmBtn = document.createElement('button');
          rmBtn.className = 'btn btn-xs btn-danger-outline';
          rmBtn.textContent = I18N.t('removeBot');
          rmBtn.onclick = () => sendEvent('remove_bot', { seatIndex: idx });
          actions.appendChild(rmBtn);
        }
      } else if (me.isHost && !occ.isHost) {
        const kickBtn = document.createElement('button');
        kickBtn.className = 'btn btn-xs btn-danger-outline';
        kickBtn.textContent = I18N.t('kick');
        kickBtn.onclick = () => sendEvent('kick_player', { seatIndex: idx });
        actions.appendChild(kickBtn);
      }

      card.appendChild(actions);
      card.querySelectorAll('[data-open-user]').forEach(el => {
        el.onclick = ev => {
          ev.stopPropagation();
          AccountUI.openPublicProfile(el.dataset.openUser);
        };
      });
      seatsEl.appendChild(card);
    });

    // Fill bots button
    const fillBotsBtn = document.getElementById('btn-fill-bots');
    const hasEmptySeat = lobby.seats.some(s => s === null);
    fillBotsBtn.classList.toggle('hidden', !me.isHost || !hasEmptySeat);

    // Spectators
    const specList = document.getElementById('spectators-list');
    specList.innerHTML = '';
    lobby.spectators.forEach(sp => {
      const chip = document.createElement('span');
      chip.className = 'spec-chip';
      chip.textContent = `${AVATAR_EMOJI[sp.avatar] || '☕'} ${sp.name}`;
      specList.appendChild(chip);
    });
    document.getElementById('btn-spectate').classList.toggle('hidden', me.isSpectator);

    // Settings buttons
    document.getElementById('set-mode-tekli').classList.toggle('active', game.settings.teamMode === 'tekli');
    document.getElementById('set-mode-esli').classList.toggle('active', game.settings.teamMode === 'esli');
    document.getElementById('set-mode-tekli').disabled = !me.isHost;
    document.getElementById('set-mode-esli').disabled = !me.isHost;

    document.querySelectorAll('#set-rounds-group .seg-btn').forEach(btn => {
      btn.classList.toggle('active', Number(btn.dataset.rounds) === game.settings.totalRounds);
      btn.disabled = !me.isHost;
    });

    document.querySelectorAll('#set-timer-group .seg-btn').forEach(btn => {
      btn.classList.toggle('active', Number(btn.dataset.timer) === game.settings.turnSeconds);
      btn.disabled = !me.isHost;
    });

    // Start button
    const startBtn = document.getElementById('btn-start-game');
    const waitMsg = document.getElementById('lobby-wait-msg');
    const allFilled = lobby.seats.every(s => s !== null);

    if (me.isHost) {
      startBtn.classList.remove('hidden');
      startBtn.disabled = !allFilled;
      waitMsg.textContent = allFilled ? '' : I18N.t('need4Players');
    } else {
      startBtn.classList.add('hidden');
      waitMsg.textContent = I18N.t('waitingHost');
    }
  }

  // Map absolute seat (0..3) to relative table position (0=bottom, 1=right, 2=top, 3=left)
  function getRelPos(absSeat, viewerSeat) {
    const base = viewerSeat !== null ? viewerSeat : 0;
    return (absSeat - base + 4) % 4;
  }

  function renderGame(me, lobby, game) {
    const viewerSeat = me.seat;
    const isMyTurn = !me.isSpectator && game.status === 'playing' && game.currentTurn === viewerSeat;

    // Header meta
    const roundStr =
      game.settings.totalRounds > 0
        ? `${I18N.t('round')} ${game.roundNumber}/${game.settings.totalRounds}`
        : `${I18N.t('round')} ${game.roundNumber}`;
    document.getElementById('meta-round').textContent = roundStr;
    document.getElementById('meta-mode').textContent =
      game.settings.teamMode === 'esli' ? I18N.t('modeEsli') : I18N.t('modeTekli');

    const turnSeatObj = lobby.seats[game.currentTurn];
    let statusText = '';
    if (game.paused) {
      statusText = I18N.t('pausedBanner');
    } else if (isMyTurn) {
      statusText = game.turnPhase === 'draw' ? I18N.t('yourTurnDraw') : I18N.t('yourTurnPlay');
    } else if (turnSeatObj) {
      statusText = `${I18N.t('waitingFor')} ${turnSeatObj.name}`;
    }
    document.getElementById('meta-turn-status').textContent = statusText;

    // Host pause/restart/lobby labels
    document.getElementById('btn-pause').textContent = game.paused ? `▶ ${I18N.t('resume')}` : `⏸ ${I18N.t('pause')}`;
    document.getElementById('btn-restart-round').textContent = `↺ ${I18N.t('restartRound')}`;
    document.getElementById('btn-back-lobby').textContent = I18N.t('backToLobby');
    document.getElementById('paused-overlay').classList.toggle('hidden', !game.paused);

    // Render 4 Player HUDs (with opened points badge, circular timer, and host/spectator click menu)
    for (let absSeat = 0; absSeat < 4; absSeat++) {
      const relPos = getRelPos(absSeat, viewerSeat);
      const hudEl = document.getElementById(`hud-pos-${relPos}`);
      const occ = lobby.seats[absSeat];
      const isActive = game.status === 'playing' && game.currentTurn === absSeat;
      hudEl.classList.toggle('active-turn', isActive);

      const openedPts = (game.openedPoints && game.openedPoints[absSeat]) || 0;
      const openedPairs = (game.openedPairCounts && game.openedPairCounts[absSeat]) || 0;
      let openText = I18N.t('notOpened');
      if (game.opened[absSeat]) {
        openText =
          game.openType[absSeat] === 'cift'
            ? `${I18N.t('openedCift')} (${openedPairs})`
            : `${I18N.t('openedSeri')} (${openedPts})`;
      }
      const openCls = game.opened[absSeat] ? 'opened' : 'closed';
      const teamBadge =
        game.settings.teamMode === 'esli'
          ? `<span class="team-tag ${absSeat % 2 === 0 ? 'team-a' : 'team-b'}">${absSeat % 2 === 0 ? 'A' : 'B'}</span>`
          : '';
      const mutedIcon = occ?.isMuted ? ' <span title="Muted">🔇</span>' : '';

      const canOpenMenu =
        (me.isHost && occ && !occ.isHost) ||
        (me.isSpectator && occ && occ.isBot);
      hudEl.classList.toggle('clickable-hud', Boolean(canOpenMenu));

      const timerCircleHtml =
        isActive && game.settings.turnSeconds > 0
          ? `<div class="timer-circle-wrap" title="Turn timer">
               <svg class="timer-svg" viewBox="0 0 36 36">
                 <circle class="timer-bg" cx="18" cy="18" r="15.5"></circle>
                 <circle class="timer-fg" id="active-timer-ring" cx="18" cy="18" r="15.5" stroke-dasharray="97.4" stroke-dashoffset="0"></circle>
               </svg>
               <span class="timer-sec" id="active-timer-sec">${game.settings.turnSeconds}</span>
             </div>`
          : '';

      // Preserve any active speech/reaction bubbles while updating inner HUD
      const existingBubbles = Array.from(hudEl.querySelectorAll('.reaction-bubble, .chat-bubble'));

      const hudNameHtml = occ?.userId
        ? `<span class="clickable-name" data-open-user="${escapeHtml(occ.name)}">${AccountUI.flagFor(occ.country)} ${escapeHtml(occ.name)}</span>`
        : escapeHtml(occ?.name || `Seat ${absSeat + 1}`);

      hudEl.innerHTML = `
        <div class="hud-avatar">${AccountUI.renderAvatarHtml(occ)}</div>
        <div class="hud-info">
          <div class="hud-name-row">
            <span>${hudNameHtml}${mutedIcon}</span>
            ${teamBadge}
          </div>
          <div class="hud-sub-row">
            <span class="hud-open-tag ${openCls}">${openText}</span>
            <span>${game.handCounts[absSeat]} ${I18N.t('tilesLeft')}</span>
            <span>★ ${game.totalScores[absSeat]}</span>
          </div>
        </div>
        ${timerCircleHtml}
      `;

      existingBubbles.forEach(b => hudEl.appendChild(b));

      hudEl.querySelectorAll('[data-open-user]').forEach(el => {
        el.onclick = ev => {
          ev.stopPropagation();
          AccountUI.openPublicProfile(el.dataset.openUser);
        };
      });

      hudEl.onclick = ev => {
        if (!canOpenMenu) return;
        ev.stopPropagation();
        openPlayerActionPopover(hudEl, absSeat, occ, me);
      };
    }

    // Center Indicator & Okey Badge (Q35)
    const indSlot = document.getElementById('indicator-tile-slot');
    indSlot.innerHTML = '';
    if (game.indicator) {
      indSlot.appendChild(createTileElement(game.indicator, game.okeyDef, { mini: true }));
    }
    const okeyLabel = document.getElementById('okey-badge-label');
    if (game.okeyDef) {
      const colorEmoji = { red: '🔴', black: '⚫', blue: '🔵', yellow: '🟡' }[game.okeyDef.color] || '';
      okeyLabel.textContent = `${I18N.t('okeyTile')}: ${colorEmoji} ${game.okeyDef.number}`;
    }

    // Draw Pile
    document.getElementById('deck-count').textContent = game.drawPileCount;
    const deckBtn = document.getElementById('draw-deck-btn');
    const canDraw = isMyTurn && game.turnPhase === 'draw' && !game.paused;
    deckBtn.classList.toggle('can-draw', canDraw);

    // 4 Corner Discard Piles (each player discards to the player on their right!)
    // relPos 0 (Bottom-Right): YOUR discard -> Right player (pos 1) can take
    // relPos 1 (Top-Right): Right player's discard -> Top player (pos 2) can take
    // relPos 2 (Top-Left): Top player's discard -> Left player (pos 3) can take
    // relPos 3 (Bottom-Left): Left player's discard -> YOU (pos 0) can take!
    const canDiscard = isMyTurn && game.turnPhase === 'play' && !game.paused;
    for (let absSeat = 0; absSeat < 4; absSeat++) {
      const relPos = getRelPos(absSeat, viewerSeat);
      const pile = game.discards[absSeat] || [];
      const topTile = pile.length > 0 ? pile[pile.length - 1] : null;
      const slotEl = document.getElementById(`discard-pos-${relPos}`);
      const tileWrap = document.getElementById(`discard-tile-${relPos}`);
      tileWrap.innerHTML = '';
      if (topTile) {
        tileWrap.appendChild(createTileElement(topTile, game.okeyDef, {}));
      }
      if (relPos !== 0) {
        const ownerEl = document.getElementById(`discard-owner-${relPos}`);
        if (ownerEl) ownerEl.textContent = lobby.seats[absSeat]?.name || '';
      }
      if (relPos === 3) {
        slotEl.classList.toggle('can-pickup', canDraw && Boolean(topTile));
      }
      if (relPos === 0) {
        slotEl.classList.toggle('can-discard', canDiscard);
      }
    }

    // Render ALL opened melds into the shared CENTER board
    const selectedTile = selectedSlotIdx !== null ? RackManager.getSlots()[selectedSlotIdx] : null;
    const selectedHints =
      selectedTile && game.playableHints && game.playableHints[selectedTile.id]
        ? game.playableHints[selectedTile.id]
        : [];

    const centerBoard = document.getElementById('center-melds-board');
    centerBoard.innerHTML = '';

    if (game.tableMelds.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'center-melds-empty';
      emptyEl.textContent = I18N.t('centerMeldsEmpty');
      centerBoard.appendChild(emptyEl);
    } else {
      game.tableMelds.forEach(meld => {
        const meldEl = document.createElement('div');
        meldEl.className = 'table-meld';
        meldEl.dataset.meldId = meld.id;

        const hintMatch = canDiscard ? selectedHints.find(h => h.meldId === meld.id) : null;
        if (hintMatch) {
          meldEl.classList.add(hintMatch.action === 'swap' ? 'swap-target' : 'targetable');
          meldEl.title = I18N.t('layoffHint');
        }

        const tilesRow = document.createElement('div');
        tilesRow.className = 'table-meld-tiles';
        meld.assignedTiles.forEach(slot => {
          tilesRow.appendChild(createTileElement(slot.tile, game.okeyDef, { mini: true }));
        });
        meldEl.appendChild(tilesRow);

        const ownerInfo = lobby.seats[meld.ownerSeat];
        const ownerTag = document.createElement('div');
        ownerTag.className = 'table-meld-owner';
        ownerTag.textContent = `${AVATAR_EMOJI[ownerInfo?.avatar] || '☕'} ${ownerInfo?.name || `Seat ${meld.ownerSeat + 1}`}`;
        meldEl.appendChild(ownerTag);

        // Click meld to lay off or swap Okey with selected tile
        meldEl.onclick = () => {
          if (!canDiscard || selectedSlotIdx === null) return;
          const tile = RackManager.getSlots()[selectedSlotIdx];
          if (!tile) return;
          const h = (game.playableHints[tile.id] || []).find(x => x.meldId === meld.id);
          if (h && h.action === 'swap') {
            sendEvent('swap_okey', { tileId: tile.id, meldId: meld.id });
            selectedSlotIdx = null;
          } else {
            sendEvent('layoff_tile', { tileId: tile.id, meldId: meld.id });
            selectedSlotIdx = null;
          }
        };

        // Drag-and-drop onto meld to lay off / swap Okey
        meldEl.ondragover = ev => {
          if (!canDiscard) return;
          ev.preventDefault();
        };
        meldEl.ondrop = ev => {
          ev.preventDefault();
          if (!canDiscard || draggedSlotIdx === null) return;
          const tile = RackManager.getSlots()[draggedSlotIdx];
          if (!tile) return;
          const h = (game.playableHints[tile.id] || []).find(x => x.meldId === meld.id);
          if (h && h.action === 'swap') {
            sendEvent('swap_okey', { tileId: tile.id, meldId: meld.id });
          } else {
            sendEvent('layoff_tile', { tileId: tile.id, meldId: meld.id });
          }
          draggedSlotIdx = null;
        };

        centerBoard.appendChild(meldEl);
      });
    }

    // Rack vs Spectator
    const rackSection = document.getElementById('rack-section');
    const specBanner = document.getElementById('spectator-banner');
    if (me.isSpectator) {
      rackSection.classList.add('hidden');
      specBanner.classList.remove('hidden');
    } else {
      rackSection.classList.remove('hidden');
      specBanner.classList.add('hidden');
      renderRack(me, game, canDiscard);
    }

    updateTimerBar();
  }

  function renderRack(me, game, canPlay) {
    const slots = RackManager.getSlots();
    const analysis = RackManager.analyzeRack(game.okeyDef);
    const alreadyOpened = game.opened[me.seat];
    const myOpenType = game.openType[me.seat];

    // Live point counters (Q33)
    const meterSeri = document.getElementById('meter-seri');
    meterSeri.textContent = `${I18N.t('seriScore')}: ${analysis.seriTotal}${alreadyOpened ? '' : ' / 101'}`;
    meterSeri.classList.toggle('ready', alreadyOpened ? analysis.seriGroups.length > 0 : analysis.seriTotal >= 101);

    const meterCift = document.getElementById('meter-cift');
    meterCift.textContent = `${I18N.t('ciftScore')}: ${analysis.pairCount}${alreadyOpened ? '' : ' / 5'}`;
    meterCift.classList.toggle('ready', alreadyOpened ? analysis.pairGroups.length > 0 : analysis.pairCount >= 5);

    // Picked discard warning
    const pickedWarn = document.getElementById('picked-discard-warning');
    const hasPickedDiscard = Boolean(game.pickedDiscardTileId);
    pickedWarn.classList.toggle('hidden', !hasPickedDiscard);

    // Action buttons
    const btnOpenSeri = document.getElementById('btn-open-seri');
    const btnOpenCift = document.getElementById('btn-open-cift');
    const btnLayoffAuto = document.getElementById('btn-layoff-auto');
    const btnUndo = document.getElementById('btn-undo');
    const btnReturnDiscard = document.getElementById('btn-return-discard');
    const btnDiscardSel = document.getElementById('btn-discard-selected');

    btnOpenSeri.textContent = alreadyOpened ? I18N.t('playMelds') : I18N.t('openSeri');
    btnOpenCift.textContent = alreadyOpened ? I18N.t('playPairs') : I18N.t('openCift');

    // Enforce Q4: if opened with çift, hide/disable seri button; if opened with seri, hide/disable çift button
    btnOpenSeri.classList.toggle('hidden', alreadyOpened && myOpenType === 'cift');
    btnOpenCift.classList.toggle('hidden', alreadyOpened && myOpenType === 'seri');

    btnOpenSeri.disabled =
      !canPlay || (alreadyOpened ? analysis.seriGroups.length === 0 : analysis.seriTotal < 101);
    btnOpenCift.disabled =
      !canPlay || (alreadyOpened ? analysis.pairGroups.length === 0 : analysis.pairCount < 5);

    // One-click Lay Off button (visible when opened with seri)
    const playableCount = Object.keys(game.playableHints || {}).length;
    const showLayoffBtn = alreadyOpened && myOpenType === 'seri';
    btnLayoffAuto.classList.toggle('hidden', !showLayoffBtn);
    btnLayoffAuto.disabled = !canPlay || playableCount === 0;
    btnLayoffAuto.textContent =
      playableCount > 0 ? `▲ ${I18N.t('layOffBtn')} (${playableCount})` : `▲ ${I18N.t('layOffBtn')}`;

    btnUndo.classList.toggle('hidden', !game.canUndo);
    btnReturnDiscard.classList.toggle('hidden', !canPlay || !hasPickedDiscard);
    btnDiscardSel.classList.toggle('hidden', !canPlay || selectedSlotIdx === null || !slots[selectedSlotIdx]);

    // Render 2x17 main wooden rack rows + conditional virtual 3rd overflow row
    const cols = RackManager.SLOTS_PER_ROW;
    const hasOverflow = RackManager.hasOverflowTiles();
    document.getElementById('rack-row-2-wrap').classList.toggle('hidden', !hasOverflow);

    for (let row = 0; row < RackManager.ROWS; row++) {
      if (row === 2 && !hasOverflow) continue;
      const rowEl = document.getElementById(`rack-row-${row}`);
      rowEl.innerHTML = '';
      for (let col = 0; col < cols; col++) {
        const idx = row * cols + col;
        const slotEl = document.createElement('div');
        slotEl.className = 'rack-slot';
        slotEl.dataset.slot = idx;

        const tile = slots[idx];
        if (tile) {
          const isLayoffReady = Boolean(game.playableHints && game.playableHints[tile.id]);
          const tileEl = createTileElement(tile, game.okeyDef, {
            selected: selectedSlotIdx === idx,
            validSeri: analysis.validSeriSlotIndices.has(idx),
            validPair: analysis.validPairSlotIndices.has(idx),
            layoffReady: isLayoffReady,
            isPickedDiscard: game.pickedDiscardTileId === tile.id
          });

          tileEl.draggable = true;
          tileEl.ondragstart = ev => {
            draggedSlotIdx = idx;
            ev.dataTransfer.setData('text/plain', String(idx));
          };
          tileEl.ondragend = () => {
            draggedSlotIdx = null;
          };

          // Click-to-select / click-to-swap (Q31)
          tileEl.onclick = ev => {
            ev.stopPropagation();
            if (selectedSlotIdx === null) {
              selectedSlotIdx = idx;
              SoundFX.playTileClack(1.1);
            } else if (selectedSlotIdx === idx) {
              selectedSlotIdx = null;
            } else {
              RackManager.moveTile(selectedSlotIdx, idx);
              selectedSlotIdx = null;
              SoundFX.playTileClack(0.95);
            }
            renderAll();
          };

          // Double-click to quick-discard during play phase
          tileEl.ondblclick = ev => {
            ev.stopPropagation();
            if (canPlay) {
              sendEvent('discard_tile', { tileId: tile.id });
              selectedSlotIdx = null;
              SoundFX.playTileClack(0.85);
            }
          };

          slotEl.appendChild(tileEl);
        }

        // Click empty slot to move selected tile there (Q31)
        slotEl.onclick = () => {
          if (selectedSlotIdx !== null && selectedSlotIdx !== idx) {
            RackManager.moveTile(selectedSlotIdx, idx);
            selectedSlotIdx = null;
            SoundFX.playTileClack(1.0);
            renderAll();
          }
        };

        // Drag-and-drop onto slot (Q31)
        slotEl.ondragover = ev => {
          ev.preventDefault();
          slotEl.classList.add('drag-over');
        };
        slotEl.ondragleave = () => slotEl.classList.remove('drag-over');
        slotEl.ondrop = ev => {
          ev.preventDefault();
          slotEl.classList.remove('drag-over');
          if (draggedSlotIdx !== null && draggedSlotIdx !== idx) {
            RackManager.moveTile(draggedSlotIdx, idx);
            selectedSlotIdx = null;
            draggedSlotIdx = null;
            SoundFX.playTileClack(1.0);
            renderAll();
          }
        };

        rowEl.appendChild(slotEl);
      }
    }
  }

  function createTileElement(tile, okeyDef, opts = {}) {
    const div = document.createElement('div');
    const isOkey = RackManager.isOkeyTile(tile, okeyDef);
    const colorClass = tile.isFakeOkey ? 'tile-color-fake' : `tile-color-${tile.color}`;

    div.className = `okey-tile ${colorClass}`;
    if (opts.mini) div.classList.add('mini');
    if (isOkey) div.classList.add('is-okey');
    if (opts.selected) div.classList.add('selected');
    if (opts.validSeri) div.classList.add('valid-seri');
    if (opts.validPair) div.classList.add('valid-pair');
    if (opts.layoffReady) div.classList.add('layoff-ready');
    if (opts.isPickedDiscard) div.classList.add('picked-discard-tile');

    const numText = tile.isFakeOkey ? '🃏' : String(tile.number);
    div.innerHTML = `<span class="tile-num">${numText}</span><span class="tile-dot"></span>`;
    return div;
  }

  // === Scoreboard & Round-End Modal (Q40) ===
  function openScoreboardModal(isRoundEnd = false) {
    if (!appState) return;
    const { me, lobby, game } = appState;
    const summary = game.lastRoundSummary;

    const titleEl = document.getElementById('modal-title');
    const subEl = document.getElementById('modal-subtitle');
    const teamWrap = document.getElementById('modal-team-scores');
    const tableWrap = document.getElementById('modal-table-wrap');
    const footerEl = document.getElementById('modal-footer');

    if (game.status === 'match_end') {
      titleEl.textContent = I18N.t('matchEndTitle');
    } else if (game.status === 'round_end' && isRoundEnd) {
      titleEl.textContent = `${I18N.t('roundEndTitle')} — ${I18N.t('round')} ${game.roundNumber}`;
    } else {
      titleEl.textContent = I18N.t('scoreboard');
    }

    if (summary && (game.status === 'round_end' || game.status === 'match_end')) {
      if (summary.winnerSeat !== null) {
        const wName = lobby.seats[summary.winnerSeat]?.name || `Seat ${summary.winnerSeat + 1}`;
        let reason = I18N.t('normalFinishReason');
        if (summary.endedWithOkey) reason = I18N.t('okeyFinishReason');
        else if (summary.winnerOpenedWithCift) reason = I18N.t('ciftFinishReason');
        subEl.textContent = `🏆 ${I18N.t('winnerLabel')}: ${wName} — ${reason}`;
      } else {
        subEl.textContent = I18N.t('deckEmptyReason');
      }
    } else {
      subEl.textContent = `${I18N.t('round')} ${game.roundNumber}`;
    }

    // Team totals in Eşli mode
    if (game.settings.teamMode === 'esli' && game.teamTotalScores) {
      teamWrap.classList.remove('hidden');
      teamWrap.innerHTML = `
        <div class="team-score-box">
          <span class="team-tag team-a">${I18N.t('teamA')}</span>
          <span>${game.teamTotalScores.A}</span>
        </div>
        <div class="team-score-box">
          <span class="team-tag team-b">${I18N.t('teamB')}</span>
          <span>${game.teamTotalScores.B}</span>
        </div>
      `;
    } else {
      teamWrap.classList.add('hidden');
    }

    // Two-sector Ranked Scoreboard (Lowest score = #1 in Okey 101!)
    const playersData = [0, 1, 2, 3].map(s => {
      const occ = lobby.seats[s];
      const detail = summary ? summary.handDetails[s] : null;
      return {
        seat: s,
        name: occ?.name || `Seat ${s + 1}`,
        avatar: AVATAR_EMOJI[occ?.avatar] || '☕',
        isWinner: summary && summary.winnerSeat === s,
        opened: game.opened[s],
        openType: game.openType[s],
        roundTotal: detail ? detail.roundTotal : game.roundPenalties[s],
        inRoundPenalties: detail ? detail.inRoundPenalties : game.roundPenalties[s],
        totalScore: game.totalScores[s],
        hasDetail: Boolean(detail)
      };
    });

    // Sort ascending: lowest score (e.g. -202, -101) ranks #1!
    const byRound = playersData.slice().sort((a, b) => a.roundTotal - b.roundTotal);
    const byTotal = playersData.slice().sort((a, b) => a.totalScore - b.totalScore);

    const roundRowsHtml = byRound
      .map((p, i) => {
        const scoreStr = p.hasDetail
          ? p.roundTotal > 0 ? `+${p.roundTotal}` : String(p.roundTotal)
          : p.inRoundPenalties > 0 ? `+${p.inRoundPenalties}` : '0';
        const cls = p.roundTotal < 0 ? 'score-neg' : p.roundTotal > 0 ? 'score-pos' : '';
        return `
          <tr class="${i === 0 && p.hasDetail ? 'winner-row' : ''}">
            <td><strong>${i + 1}.</strong> ${p.avatar} ${escapeHtml(p.name)}</td>
            <td class="${cls}" style="text-align:right">${scoreStr}</td>
          </tr>
        `;
      })
      .join('');

    const totalRowsHtml = byTotal
      .map((p, i) => {
        const cls = p.totalScore < 0 ? 'score-neg' : p.totalScore > 0 ? 'score-pos' : '';
        const crown = i === 0 ? '🏆 ' : '';
        return `
          <tr class="${i === 0 ? 'winner-row' : ''}">
            <td><strong>${i + 1}.</strong> ${crown}${p.avatar} ${escapeHtml(p.name)}</td>
            <td class="${cls}" style="text-align:right"><strong>${p.totalScore}</strong></td>
          </tr>
        `;
      })
      .join('');

    tableWrap.innerHTML = `
      <div class="scoreboard-two-sectors">
        <div class="score-sector">
          <div class="score-sector-title">${I18N.t('thisRoundSector')}</div>
          <table class="score-table">
            <tbody>${roundRowsHtml}</tbody>
          </table>
        </div>
        <div class="score-sector">
          <div class="score-sector-title">${I18N.t('totalPointsSector')}</div>
          <table class="score-table">
            <tbody>${totalRowsHtml}</tbody>
          </table>
        </div>
      </div>
    `;

    // Footer buttons
    footerEl.innerHTML = '';
    if (game.status === 'round_end' && me.isHost) {
      const nextBtn = document.createElement('button');
      nextBtn.className = 'btn btn-emerald';
      nextBtn.textContent = I18N.t('nextRound');
      nextBtn.onclick = () => sendEvent('next_round');
      footerEl.appendChild(nextBtn);
    }
    if (game.status === 'match_end' && me.isHost) {
      const backBtn = document.createElement('button');
      backBtn.className = 'btn btn-gold';
      backBtn.textContent = I18N.t('backToLobby');
      backBtn.onclick = () => {
        elScoreModal.classList.add('hidden');
        sendEvent('return_to_lobby');
      };
      footerEl.appendChild(backBtn);
    }

    elScoreModal.classList.remove('hidden');
  }

  // === Chat & Reactions ===
  function appendChatMessage(msg) {
    const div = document.createElement('div');
    div.className = 'chat-msg';
    div.innerHTML = `
      <div class="chat-msg-head">
        <span>${AVATAR_EMOJI[msg.avatar] || '☕'} ${escapeHtml(msg.name)}</span>
        <span>${msg.time || ''}</span>
      </div>
      <div>${escapeHtml(msg.text)}</div>
    `;
    elChatMessages.appendChild(div);
    elChatMessages.scrollTop = elChatMessages.scrollHeight;
  }

  function showReactionBubble(data) {
    if (!appState || data.seat === null || data.seat === undefined) return;
    const relPos = getRelPos(data.seat, appState.me.seat);
    const hudEl = document.getElementById(`hud-pos-${relPos}`);
    if (!hudEl) return;

    const existing = hudEl.querySelector('.reaction-bubble');
    if (existing) existing.remove();

    const bubble = document.createElement('div');
    bubble.className = 'reaction-bubble';
    const phrase = data.phraseKey ? ` ${I18N.t(data.phraseKey)}` : '';
    bubble.textContent = `${data.emoji || ''}${phrase}`;
    hudEl.appendChild(bubble);
    setTimeout(() => bubble.remove(), 2600);
  }

  function showChatBubble(msg) {
    if (!appState || msg.seat === null || msg.seat === undefined) return;
    if (appState.game.status === 'lobby') return;
    const relPos = getRelPos(msg.seat, appState.me.seat);
    const hudEl = document.getElementById(`hud-pos-${relPos}`);
    if (!hudEl) return;

    const existing = hudEl.querySelector('.chat-bubble');
    if (existing) existing.remove();

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';
    const shortText = msg.text.length > 64 ? msg.text.slice(0, 61) + '...' : msg.text;
    bubble.textContent = shortText;
    hudEl.appendChild(bubble);
    setTimeout(() => bubble.remove(), 4500);
  }

  function openPlayerActionPopover(anchorEl, absSeat, occ, me) {
    const pop = document.getElementById('player-action-popover');
    pop.innerHTML = '';

    const title = document.createElement('div');
    title.className = 'popover-title';
    title.textContent = `${AVATAR_EMOJI[occ.avatar] || '☕'} ${occ.name}`;
    pop.appendChild(title);

    if (me.isSpectator && occ.isBot) {
      const takeBtn = document.createElement('button');
      takeBtn.className = 'btn btn-sm btn-emerald btn-full';
      takeBtn.textContent = I18N.t('takeBotSeat');
      takeBtn.onclick = () => {
        sendEvent('select_seat', { seatIndex: absSeat });
        pop.classList.add('hidden');
      };
      pop.appendChild(takeBtn);
    }

    if (me.isHost && !occ.isHost) {
      if (!occ.isBot) {
        const muteBtn = document.createElement('button');
        muteBtn.className = 'btn btn-sm btn-wood btn-full';
        muteBtn.textContent = occ.isMuted ? `🔊 ${I18N.t('unmutePlayer')}` : `🔇 ${I18N.t('mutePlayer')}`;
        muteBtn.onclick = () => {
          sendEvent('toggle_mute_player', { seatIndex: absSeat });
          pop.classList.add('hidden');
        };
        pop.appendChild(muteBtn);
      }

      const kickBtn = document.createElement('button');
      kickBtn.className = 'btn btn-sm btn-danger btn-full';
      kickBtn.textContent = `👢 ${I18N.t('kickPlayer')}`;
      kickBtn.onclick = () => {
        sendEvent('kick_player', { seatIndex: absSeat });
        pop.classList.add('hidden');
      };
      pop.appendChild(kickBtn);
    }

    const rect = anchorEl.getBoundingClientRect();
    pop.classList.remove('hidden');
    const popW = pop.offsetWidth || 180;
    const left = Math.min(window.innerWidth - popW - 12, Math.max(12, rect.left));
    const top = Math.min(window.innerHeight - 140, rect.bottom + 6);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  document.addEventListener('click', ev => {
    const pop = document.getElementById('player-action-popover');
    if (pop && !pop.classList.contains('hidden') && !pop.contains(ev.target)) {
      pop.classList.add('hidden');
    }
  });

  // === Circular Turn Timer Animation (clock-skew free!) ===
  const TIMER_CIRCUMFERENCE = 2 * Math.PI * 15.5; // ~97.39
  function updateTimerBar() {
    const ring = document.getElementById('active-timer-ring');
    const secEl = document.getElementById('active-timer-sec');
    if (!ring || !secEl || !appState || !localTurnDeadline || appState.game.paused) return;
    const totalMs = appState.game.settings.turnSeconds * 1000;
    if (totalMs <= 0) return;
    const remMs = Math.max(0, localTurnDeadline - Date.now());
    const frac = Math.min(1, remMs / totalMs);
    const secs = Math.ceil(remMs / 1000);
    ring.style.strokeDashoffset = String(TIMER_CIRCUMFERENCE * (1 - frac));
    secEl.textContent = String(secs);
    const isLow = secs <= 8;
    ring.classList.toggle('low', isLow);
    secEl.classList.toggle('low', isLow);
  }

  timerTickInterval = setInterval(updateTimerBar, 200);

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // === Event Listeners ===
  document.querySelectorAll('.lang-btn').forEach(btn => {
    btn.onclick = () => {
      I18N.setLang(btn.dataset.lang);
      renderAll();
    };
  });

  const btnMute = document.getElementById('btn-mute');
  btnMute.textContent = SoundFX.isMuted() ? '🔇' : '🔊';
  btnMute.onclick = () => {
    const m = SoundFX.toggleMute();
    btnMute.textContent = m ? '🔇' : '🔊';
  };

  // Room Browser actions
  document.getElementById('btn-create-room').onclick = () => {
    syncBrowserProfile();
    const roomName = document.getElementById('input-room-name').value.trim();
    const password = document.getElementById('input-room-pass').value.trim();
    sendEvent('create_room', {
      token: myToken,
      sessionToken: AccountUI.getSessionToken(),
      name: myName || undefined,
      avatar: myAvatar,
      roomName,
      password
    });
  };

  document.getElementById('btn-join-code').onclick = () => {
    const code = document.getElementById('input-join-code').value.trim().toUpperCase();
    if (!code) return;
    const found = roomsDirectory.find(r => r.id === code);
    promptAndJoinRoom(code, found ? found.hasPassword : false);
  };

  elBtnLeaveRoom.onclick = () => sendEvent('leave_room');

  // Profile
  document.querySelectorAll('.avatar-opt').forEach(btn => {
    btn.onclick = () => {
      myAvatar = btn.dataset.avatar;
      localStorage.setItem('okey101_avatar', myAvatar);
      renderAll();
    };
  });

  document.getElementById('btn-save-profile').onclick = () => {
    myName = document.getElementById('input-name').value.trim();
    localStorage.setItem('okey101_name', myName);
    localStorage.setItem('okey101_avatar', myAvatar);
    sendEvent('update_profile', { name: myName, avatar: myAvatar });
    showToast('✓', 'success');
  };

  document.getElementById('btn-spectate').onclick = () => sendEvent('become_spectator');
  document.getElementById('btn-fill-bots').onclick = () => sendEvent('fill_bots');

  // Lobby settings
  document.getElementById('set-mode-tekli').onclick = () => sendEvent('update_settings', { teamMode: 'tekli' });
  document.getElementById('set-mode-esli').onclick = () => sendEvent('update_settings', { teamMode: 'esli' });
  document.querySelectorAll('#set-rounds-group .seg-btn').forEach(btn => {
    btn.onclick = () => sendEvent('update_settings', { totalRounds: Number(btn.dataset.rounds) });
  });
  document.querySelectorAll('#set-timer-group .seg-btn').forEach(btn => {
    btn.onclick = () => sendEvent('update_settings', { turnSeconds: Number(btn.dataset.timer) });
  });

  document.getElementById('btn-start-game').onclick = () => sendEvent('start_game');

  // Host game controls
  document.getElementById('btn-pause').onclick = () => sendEvent('toggle_pause');
  document.getElementById('btn-restart-round').onclick = () => sendEvent('restart_round');
  document.getElementById('btn-back-lobby').onclick = () => sendEvent('return_to_lobby');

  // Draw & Discard zones (corner discard piles)
  document.getElementById('draw-deck-btn').onclick = () => {
    sendEvent('draw_deck');
    SoundFX.playTileClack(1.1);
  };

  // Bottom-Left corner: tile passed to YOU by the player on your left
  document.getElementById('discard-pos-3').onclick = () => {
    sendEvent('draw_discard');
    SoundFX.playTileClack(1.15);
  };

  // Bottom-Right corner: YOUR discard pile passed to the player on your right
  const myDiscardZone = document.getElementById('discard-pos-0');
  myDiscardZone.onclick = () => {
    if (selectedSlotIdx !== null) {
      const tile = RackManager.getSlots()[selectedSlotIdx];
      if (tile) {
        sendEvent('discard_tile', { tileId: tile.id });
        selectedSlotIdx = null;
        SoundFX.playTileClack(0.85);
      }
    }
  };
  myDiscardZone.ondragover = ev => {
    ev.preventDefault();
    myDiscardZone.classList.add('drag-over');
  };
  myDiscardZone.ondragleave = () => myDiscardZone.classList.remove('drag-over');
  myDiscardZone.ondrop = ev => {
    ev.preventDefault();
    myDiscardZone.classList.remove('drag-over');
    if (draggedSlotIdx !== null) {
      const tile = RackManager.getSlots()[draggedSlotIdx];
      if (tile) {
        sendEvent('discard_tile', { tileId: tile.id });
        selectedSlotIdx = null;
        draggedSlotIdx = null;
        SoundFX.playTileClack(0.85);
      }
    }
  };

  // Rack buttons
  document.getElementById('btn-sort-seri').onclick = () => {
    if (!appState) return;
    RackManager.autoSortSeri(appState.game.okeyDef);
    selectedSlotIdx = null;
    SoundFX.playShuffle();
    renderAll();
  };

  document.getElementById('btn-sort-cift').onclick = () => {
    if (!appState) return;
    RackManager.autoSortCift(appState.game.okeyDef);
    selectedSlotIdx = null;
    SoundFX.playShuffle();
    renderAll();
  };

  document.getElementById('btn-open-seri').onclick = () => {
    if (!appState) return;
    const analysis = RackManager.analyzeRack(appState.game.okeyDef);
    const groups = analysis.seriGroups.map(g => g.tileIds);
    sendEvent('play_melds', { groups, mode: 'seri' });
    selectedSlotIdx = null;
  };

  document.getElementById('btn-open-cift').onclick = () => {
    if (!appState) return;
    const analysis = RackManager.analyzeRack(appState.game.okeyDef);
    const groups = analysis.pairGroups.map(g => g.tileIds);
    sendEvent('play_melds', { groups, mode: 'cift' });
    selectedSlotIdx = null;
  };

  document.getElementById('btn-layoff-auto').onclick = () => {
    if (!appState) return;
    const selTile = selectedSlotIdx !== null ? RackManager.getSlots()[selectedSlotIdx] : null;
    const selIsPlayable = selTile && appState.game.playableHints && appState.game.playableHints[selTile.id];
    sendEvent('auto_layoff', { tileId: selIsPlayable ? selTile.id : null });
    selectedSlotIdx = null;
  };

  document.getElementById('btn-undo').onclick = () => {
    sendEvent('undo_turn');
    selectedSlotIdx = null;
    SoundFX.playTileClack(0.9);
  };

  document.getElementById('btn-return-discard').onclick = () => {
    sendEvent('return_discard');
    selectedSlotIdx = null;
  };

  document.getElementById('btn-discard-selected').onclick = () => {
    if (selectedSlotIdx === null) return;
    const tile = RackManager.getSlots()[selectedSlotIdx];
    if (tile) {
      sendEvent('discard_tile', { tileId: tile.id });
      selectedSlotIdx = null;
      SoundFX.playTileClack(0.85);
    }
  };

  // Quick reactions
  document.querySelectorAll('.react-btn').forEach(btn => {
    btn.onclick = () => {
      sendEvent('send_reaction', {
        emoji: btn.dataset.emoji,
        phraseKey: btn.dataset.phrase
      });
    };
  });

  // Chat drawer
  document.getElementById('btn-chat-toggle').onclick = () => {
    elChatDrawer.classList.toggle('hidden');
    if (!elChatDrawer.classList.contains('hidden')) {
      unreadChat = 0;
      elChatUnread.classList.add('hidden');
      document.getElementById('chat-input').focus();
    }
  };
  document.getElementById('btn-chat-close').onclick = () => elChatDrawer.classList.add('hidden');

  document.getElementById('chat-form').onsubmit = ev => {
    ev.preventDefault();
    const input = document.getElementById('chat-input');
    const text = input.value.trim();
    if (!text) return;
    sendEvent('chat_message', { text });
    input.value = '';
  };

  // Scoreboard modal
  elBtnScoreboard.onclick = () => openScoreboardModal(false);
  document.getElementById('btn-modal-close').onclick = () => elScoreModal.classList.add('hidden');

  // Boot: restore Account session first, then connect WebSocket
  applyI18nStatic();
  AccountUI.init({
    toast: showToast,
    getCurrentRoomId: () => appState?.lobby?.roomId || null,
    joinRoom: (roomId, hasPassword) => promptAndJoinRoom(roomId, hasPassword),
    onAuthChange: user => {
      if (user) {
        myName = user.username;
        myAvatar = user.avatar || 'tea';
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendEvent('hello', {
          token: myToken,
          sessionToken: AccountUI.getSessionToken(),
          name: myName || undefined,
          avatar: myAvatar,
          preferredRoomId: appState?.lobby?.roomId || initialRoomParam
        });
      }
      renderAll();
    }
  }).then(user => {
    if (user) {
      myName = user.username;
      myAvatar = user.avatar || 'tea';
    }
    connectWS();
  });
})();
