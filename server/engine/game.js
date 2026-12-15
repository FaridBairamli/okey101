'use strict';

const {
  createDeck,
  shuffleDeck,
  determineOkey,
  isOkeyTile,
  getTileHandPenalty
} = require('./tiles');

const {
  validateMeld,
  validatePair,
  canLayOffTileOnMeld,
  canSwapOkeyInMeld,
  findPlayableMeldsForTile,
  isPlayableDiscard
} = require('./validator');

class Okey101Game {
  constructor(settings = {}) {
    this.settings = {
      teamMode: settings.teamMode === 'esli' ? 'esli' : 'tekli',
      totalRounds: typeof settings.totalRounds === 'number' ? settings.totalRounds : 5,
      turnSeconds: typeof settings.turnSeconds === 'number' ? settings.turnSeconds : 30
    };
    this.status = 'lobby'; // 'lobby' | 'playing' | 'round_end' | 'match_end'
    this.paused = false;
    this.roundNumber = 0;
    this.totalScores = [0, 0, 0, 0];
    this.roundHistory = [];

    // Per-round state
    this.indicator = null;
    this.okeyDef = null;
    this.drawPile = [];
    this.hands = [[], [], [], []];
    this.discards = [[], [], [], []];
    this.opened = [false, false, false, false];
    this.openType = [null, null, null, null]; // 'seri' | 'cift' | null
    this.openedPoints = [0, 0, 0, 0];
    this.openedPairCounts = [0, 0, 0, 0];
    this.roundPenalties = [0, 0, 0, 0];
    this.penaltyLog = [];
    this.tableMelds = []; // { id, ownerSeat, type: 'set'|'run'|'pair', points, assignedTiles }
    this.nextMeldId = 1;

    this.currentTurn = 0;
    this.turnPhase = 'draw'; // 'draw' | 'play'
    this.pickedDiscardTileId = null;
    this.cannotPickDiscardThisTurn = false;
    this.turnSnapshot = null;
    this.lastAction = null;
    this.lastRoundSummary = null;
  }

  updateSettings(partial) {
    if (partial.teamMode === 'tekli' || partial.teamMode === 'esli') {
      this.settings.teamMode = partial.teamMode;
    }
    if ([0, 5, 7, 11].includes(Number(partial.totalRounds))) {
      this.settings.totalRounds = Number(partial.totalRounds);
    }
    if ([0, 30, 45, 60].includes(Number(partial.turnSeconds))) {
      this.settings.turnSeconds = Number(partial.turnSeconds);
    }
  }

  startMatch() {
    this.roundNumber = 0;
    this.totalScores = [0, 0, 0, 0];
    this.roundHistory = [];
    this.lastRoundSummary = null;
    this.paused = false;
    return this.startNextRound();
  }

  startNextRound() {
    this.roundNumber += 1;
    this.status = 'playing';
    this.paused = false;
    this.lastRoundSummary = null;

    const deck = shuffleDeck(createDeck());

    // Pick a non-fake-okey tile as the Indicator (Gösterge)
    const indIdx = deck.findIndex(t => !t.isFakeOkey);
    this.indicator = deck.splice(indIdx, 1)[0];
    this.okeyDef = determineOkey(this.indicator);

    const starter = (this.roundNumber - 1) % 4;
    this.hands = [[], [], [], []];
    this.discards = [[], [], [], []];
    this.opened = [false, false, false, false];
    this.openType = [null, null, null, null];
    this.openedPoints = [0, 0, 0, 0];
    this.openedPairCounts = [0, 0, 0, 0];
    this.roundPenalties = [0, 0, 0, 0];
    this.penaltyLog = [];
    this.tableMelds = [];
    this.nextMeldId = 1;

    for (let s = 0; s < 4; s++) {
      const count = s === starter ? 22 : 21;
      this.hands[s] = deck.splice(0, count);
    }
    this.drawPile = deck; // 20 tiles left

    this.currentTurn = starter;
    this.turnPhase = 'play'; // Starter already has 22 tiles
    this.pickedDiscardTileId = null;
    this.cannotPickDiscardThisTurn = false;
    this._saveTurnSnapshot(starter);
    this.lastAction = { type: 'round_start', seat: starter, roundNumber: this.roundNumber };

    return { ok: true, roundNumber: this.roundNumber, starter };
  }

  restartCurrentRound() {
    if (this.roundNumber > 0) {
      this.roundNumber -= 1;
    }
    return this.startNextRound();
  }

  _saveTurnSnapshot(seat) {
    this.turnSnapshot = {
      seat,
      hand: this.hands[seat].map(t => ({ ...t })),
      opened: this.opened[seat],
      openType: this.openType[seat],
      openedPoints: this.openedPoints[seat],
      openedPairCounts: this.openedPairCounts[seat],
      tableMelds: JSON.parse(JSON.stringify(this.tableMelds)),
      nextMeldId: this.nextMeldId
    };
  }

  _cloneMeld(meld) {
    return JSON.parse(JSON.stringify(meld));
  }

  _assertTurn(seat, expectedPhase) {
    if (this.status !== 'playing') return { ok: false, error: 'game_not_playing' };
    if (this.paused) return { ok: false, error: 'game_paused' };
    if (seat !== this.currentTurn) return { ok: false, error: 'not_your_turn' };
    if (expectedPhase && this.turnPhase !== expectedPhase) {
      return { ok: false, error: expectedPhase === 'draw' ? 'must_draw_first' : 'already_drew' };
    }
    return { ok: true };
  }

  getPreviousSeat(seat) {
    return (seat + 3) % 4;
  }

  getTopDiscard(seat) {
    const pile = this.discards[seat];
    return pile.length > 0 ? pile[pile.length - 1] : null;
  }

  drawFromDeck(seat) {
    const check = this._assertTurn(seat, 'draw');
    if (!check.ok) return check;
    if (this.drawPile.length === 0) {
      return this._finishRound(null, { reason: 'deck_empty' });
    }
    const tile = this.drawPile.pop();
    this.hands[seat].push(tile);
    this.turnPhase = 'play';
    this.pickedDiscardTileId = null;
    this._saveTurnSnapshot(seat);
    this.lastAction = { type: 'draw_deck', seat };
    return { ok: true, tile };
  }

  drawFromDiscard(seat) {
    const check = this._assertTurn(seat, 'draw');
    if (!check.ok) return check;
    if (this.cannotPickDiscardThisTurn) {
      return { ok: false, error: 'cannot_pick_discard_again' };
    }
    const prevSeat = this.getPreviousSeat(seat);
    const pile = this.discards[prevSeat];
    if (pile.length === 0) {
      return { ok: false, error: 'no_discard_available' };
    }
    const tile = pile.pop();
    this.hands[seat].push(tile);
    this.turnPhase = 'play';
    this.pickedDiscardTileId = tile.id;
    this._saveTurnSnapshot(seat);
    this.lastAction = { type: 'draw_discard', seat, tile, fromSeat: prevSeat };
    return { ok: true, tile };
  }

  /**
   * Return a picked-up discard tile back to the left player so the player can draw from center instead.
   * No penalty applied.
   */
  returnPickedDiscard(seat) {
    const check = this._assertTurn(seat, 'play');
    if (!check.ok) return check;
    if (!this.pickedDiscardTileId) {
      return { ok: false, error: 'no_picked_discard' };
    }

    // Restore snapshot first (which has the picked discard tile in hand)
    if (this.turnSnapshot && this.turnSnapshot.seat === seat) {
      this.hands[seat] = this.turnSnapshot.hand.map(t => ({ ...t }));
      this.opened[seat] = this.turnSnapshot.opened;
      this.openType[seat] = this.turnSnapshot.openType;
      this.openedPoints[seat] = this.turnSnapshot.openedPoints;
      this.openedPairCounts[seat] = this.turnSnapshot.openedPairCounts;
      this.tableMelds = JSON.parse(JSON.stringify(this.turnSnapshot.tableMelds));
      this.nextMeldId = this.turnSnapshot.nextMeldId;
    }

    const idx = this.hands[seat].findIndex(t => t.id === this.pickedDiscardTileId);
    if (idx !== -1) {
      const [returnedTile] = this.hands[seat].splice(idx, 1);
      const prevSeat = this.getPreviousSeat(seat);
      this.discards[prevSeat].push(returnedTile);
    }

    this.pickedDiscardTileId = null;
    this.cannotPickDiscardThisTurn = true;
    this.turnPhase = 'draw';
    this.turnSnapshot = null;

    this.lastAction = { type: 'return_discard', seat };
    return { ok: true, penalty: 0 };
  }

  /**
   * Open hand (first time) or play additional melds (if already opened).
   * @param {number} seat
   * @param {number[][]} tileIdGroups - array of arrays of tile IDs
   * @param {'seri'|'cift'} mode
   */
  playMelds(seat, tileIdGroups, mode = 'seri') {
    const check = this._assertTurn(seat, 'play');
    if (!check.ok) return check;

    if (!Array.isArray(tileIdGroups) || tileIdGroups.length === 0) {
      return { ok: false, error: 'no_melds_provided' };
    }

    // Enforce Q4: if already opened with çift, can ONLY play pairs
    if (this.opened[seat] && this.openType[seat] === 'cift' && mode !== 'cift') {
      return { ok: false, error: 'cift_only_pairs' };
    }
    if (this.opened[seat] && this.openType[seat] === 'seri' && mode === 'cift') {
      return { ok: false, error: 'already_opened_seri' };
    }

    const handMap = new Map(this.hands[seat].map(t => [t.id, t]));
    const usedIds = new Set();
    const validatedMelds = [];
    let totalPoints = 0;

    for (const group of tileIdGroups) {
      if (!Array.isArray(group) || group.length === 0) {
        return { ok: false, error: 'invalid_meld' };
      }
      const groupTiles = [];
      for (const id of group) {
        if (usedIds.has(id) || !handMap.has(id)) {
          return { ok: false, error: 'tile_not_in_hand' };
        }
        usedIds.add(id);
        groupTiles.push(handMap.get(id));
      }

      if (mode === 'cift') {
        const res = validatePair(groupTiles, this.okeyDef);
        if (!res.valid) return { ok: false, error: 'invalid_pair' };
        validatedMelds.push(res);
        totalPoints += res.points;
      } else {
        const res = validateMeld(groupTiles, this.okeyDef);
        if (!res.valid) return { ok: false, error: 'invalid_meld' };
        validatedMelds.push(res);
        totalPoints += res.points;
      }
    }

    // First-time opening threshold checks (Q3)
    if (!this.opened[seat]) {
      if (mode === 'seri' && totalPoints < 101) {
        return { ok: false, error: 'below_101', points: totalPoints };
      }
      if (mode === 'cift' && validatedMelds.length < 5) {
        return { ok: false, error: 'below_5_pairs', pairCount: validatedMelds.length };
      }
    }

    // Commit melds
    this.hands[seat] = this.hands[seat].filter(t => !usedIds.has(t.id));
    if (!this.opened[seat]) {
      this.opened[seat] = true;
      this.openType[seat] = mode;
    }
    this.openedPoints[seat] += totalPoints;
    if (mode === 'cift') {
      this.openedPairCounts[seat] += validatedMelds.length;
    }

    const createdMelds = [];
    for (const vm of validatedMelds) {
      const meldObj = {
        id: this.nextMeldId++,
        ownerSeat: seat,
        type: vm.type,
        points: vm.points,
        assignedTiles: vm.assignedTiles
      };
      this.tableMelds.push(meldObj);
      createdMelds.push(meldObj);
    }

    this.lastAction = {
      type: 'play_melds',
      seat,
      mode,
      totalPoints,
      meldCount: createdMelds.length
    };

    // If player played ALL tiles from hand (0 left), they win immediately!
    if (this.hands[seat].length === 0) {
      return this._finishRound(seat, {
        reason: 'finished_empty_hand',
        endedWithOkey: false
      });
    }

    return { ok: true, createdMelds, totalPoints };
  }

  /**
   * Lay off a single tile from hand onto an existing table meld (Q5).
   */
  layOffTile(seat, tileId, targetMeldId) {
    const check = this._assertTurn(seat, 'play');
    if (!check.ok) return check;

    if (!this.opened[seat]) {
      return { ok: false, error: 'must_open_first' };
    }
    if (this.openType[seat] === 'cift') {
      return { ok: false, error: 'cift_cannot_layoff' };
    }

    const tileIdx = this.hands[seat].findIndex(t => t.id === tileId);
    if (tileIdx === -1) return { ok: false, error: 'tile_not_in_hand' };
    const tile = this.hands[seat][tileIdx];

    const meldIdx = this.tableMelds.findIndex(m => m.id === targetMeldId);
    if (meldIdx === -1) return { ok: false, error: 'meld_not_found' };
    const meld = this.tableMelds[meldIdx];

    const res = canLayOffTileOnMeld(tile, meld, this.okeyDef);
    if (!res.canLayOff) return { ok: false, error: 'invalid_layoff' };

    this.hands[seat].splice(tileIdx, 1);
    this.tableMelds[meldIdx] = {
      ...meld,
      points: res.newMeld.points,
      assignedTiles: res.newMeld.assignedTiles
    };

    this.lastAction = { type: 'layoff', seat, tile, targetMeldId };

    if (this.hands[seat].length === 0) {
      return this._finishRound(seat, {
        reason: 'finished_empty_hand',
        endedWithOkey: false
      });
    }

    return { ok: true, updatedMeld: this.tableMelds[meldIdx] };
  }

  /**
   * Swap a natural tile from hand with an Okey (joker) currently on a table meld (Q9).
   */
  swapOkey(seat, tileId, targetMeldId) {
    const check = this._assertTurn(seat, 'play');
    if (!check.ok) return check;

    if (!this.opened[seat]) {
      return { ok: false, error: 'must_open_first' };
    }
    if (this.openType[seat] === 'cift') {
      return { ok: false, error: 'cift_cannot_layoff' };
    }

    const tileIdx = this.hands[seat].findIndex(t => t.id === tileId);
    if (tileIdx === -1) return { ok: false, error: 'tile_not_in_hand' };
    const tile = this.hands[seat][tileIdx];

    const meldIdx = this.tableMelds.findIndex(m => m.id === targetMeldId);
    if (meldIdx === -1) return { ok: false, error: 'meld_not_found' };
    const meld = this.tableMelds[meldIdx];

    const res = canSwapOkeyInMeld(tile, meld, this.okeyDef);
    if (!res.canSwap) return { ok: false, error: 'invalid_okey_swap' };

    // Replace natural tile with joker in player's hand
    this.hands[seat].splice(tileIdx, 1, res.jokerTile);
    this.tableMelds[meldIdx] = res.newMeld;

    this.lastAction = { type: 'swap_okey', seat, tile, jokerTile: res.jokerTile, targetMeldId };
    return { ok: true, jokerTile: res.jokerTile, updatedMeld: this.tableMelds[meldIdx] };
  }

  /**
   * One-click Lay Off button:
   * - If `preferredTileId` is provided and playable, lays off (or swaps Okey for) that tile.
   * - Otherwise lays off all currently playable tiles (and Okey swaps) from hand onto center melds.
   */
  autoLayOff(seat, preferredTileId = null) {
    const check = this._assertTurn(seat, 'play');
    if (!check.ok) return check;

    if (!this.opened[seat]) {
      return { ok: false, error: 'must_open_first' };
    }
    if (this.openType[seat] === 'cift') {
      return { ok: false, error: 'cift_cannot_layoff' };
    }

    let movedCount = 0;

    // If a specific tile is selected and playable, play just that tile
    if (preferredTileId !== null && preferredTileId !== undefined) {
      const tile = this.hands[seat].find(t => t.id === preferredTileId);
      if (tile) {
        const matches = findPlayableMeldsForTile(tile, this.tableMelds, this.okeyDef);
        if (matches.length > 0) {
          const match = matches.find(m => m.action === 'swap') || matches[0];
          const res =
            match.action === 'swap'
              ? this.swapOkey(seat, tile.id, match.meldId)
              : this.layOffTile(seat, tile.id, match.meldId);
          if (res.ok) {
            return { ok: true, movedCount: 1, roundEnded: Boolean(res.roundEnded), summary: res.summary };
          }
        }
      }
    }

    // Otherwise lay off all playable tiles (swapping Okeys first, keeping a sole Okey if it's the last tile for -202 finish)
    let progress = true;
    let guard = 0;
    while (progress && guard < 30 && this.status === 'playing') {
      progress = false;
      guard++;

      for (const tile of this.hands[seat].slice()) {
        if (this.hands[seat].length === 1 && isOkeyTile(tile, this.okeyDef)) continue;
        const matches = findPlayableMeldsForTile(tile, this.tableMelds, this.okeyDef);
        if (matches.length === 0) continue;

        const swapMatch = matches.find(m => m.action === 'swap');
        if (swapMatch) {
          const r = this.swapOkey(seat, tile.id, swapMatch.meldId);
          if (r.ok) {
            movedCount++;
            progress = true;
            break;
          }
        }

        // Avoid laying off an Okey automatically when other non-Okey layoffs exist
        if (isOkeyTile(tile, this.okeyDef)) continue;

        const layMatch = matches.find(m => m.action === 'layoff');
        if (layMatch) {
          const r = this.layOffTile(seat, tile.id, layMatch.meldId);
          if (r.ok) {
            movedCount++;
            progress = true;
            if (r.roundEnded) {
              return { ok: true, movedCount, roundEnded: true, summary: r.summary };
            }
            break;
          }
        }
      }
    }

    if (movedCount === 0) {
      return { ok: false, error: 'no_layoff_available' };
    }
    return { ok: true, movedCount, roundEnded: false };
  }

  /**
   * Undo all melds/layoffs/swaps performed during the current turn before discarding (Q41).
   */
  undoTurn(seat) {
    const check = this._assertTurn(seat, 'play');
    if (!check.ok) return check;
    if (!this.turnSnapshot || this.turnSnapshot.seat !== seat) {
      return { ok: false, error: 'nothing_to_undo' };
    }

    this.hands[seat] = this.turnSnapshot.hand.map(t => ({ ...t }));
    this.opened[seat] = this.turnSnapshot.opened;
    this.openType[seat] = this.turnSnapshot.openType;
    this.openedPoints[seat] = this.turnSnapshot.openedPoints;
    this.openedPairCounts[seat] = this.turnSnapshot.openedPairCounts;
    this.tableMelds = JSON.parse(JSON.stringify(this.turnSnapshot.tableMelds));
    this.nextMeldId = this.turnSnapshot.nextMeldId;
    this.lastAction = { type: 'undo_turn', seat };
    return { ok: true };
  }

  /**
   * Discard a tile to end the turn.
   */
  discardTile(seat, tileId) {
    const check = this._assertTurn(seat, 'play');
    if (!check.ok) return check;

    const tileIdx = this.hands[seat].findIndex(t => t.id === tileId);
    if (tileIdx === -1) return { ok: false, error: 'tile_not_in_hand' };

    // If player picked up discard and did not use it, return it to left player (no penalty) and draw from center
    if (this.pickedDiscardTileId !== null) {
      const stillInHand = this.hands[seat].some(t => t.id === this.pickedDiscardTileId);
      if (stillInHand) {
        this.returnPickedDiscard(seat);
        return { ok: false, error: 'returned_unused_discard', penalty: 0 };
      }
    }

    const [tile] = this.hands[seat].splice(tileIdx, 1);
    const isWinningDiscard = this.hands[seat].length === 0;

    if (isWinningDiscard) {
      this.discards[seat].push(tile);
      const endedWithOkey = isOkeyTile(tile, this.okeyDef);
      return this._finishRound(seat, {
        reason: endedWithOkey ? 'finished_okey' : 'finished_normal',
        endedWithOkey,
        winningTile: tile
      });
    }

    // Q8: Playable discard (işler taş atma) penalty (+101)
    let penaltyTriggered = null;
    if (isPlayableDiscard(tile, this.tableMelds, this.okeyDef)) {
      this._addPenalty(seat, 101, 'playable_discard', tile);
      penaltyTriggered = { seat, amount: 101, reason: 'playable_discard', tile };
    }

    this.discards[seat].push(tile);
    this.pickedDiscardTileId = null;
    this.cannotPickDiscardThisTurn = false;
    this.turnSnapshot = null;

    // Q15: If draw pile is empty after discard, round ends immediately
    if (this.drawPile.length === 0) {
      return this._finishRound(null, { reason: 'deck_empty', penaltyTriggered });
    }

    const nextSeat = (seat + 1) % 4;
    this.currentTurn = nextSeat;
    this.turnPhase = 'draw';
    this.lastAction = { type: 'discard', seat, tile, penaltyTriggered };

    return { ok: true, tile, penaltyTriggered, nextSeat };
  }

  _addPenalty(seat, amount, reason, tile = null) {
    this.roundPenalties[seat] += amount;
    this.penaltyLog.push({
      seat,
      amount,
      reason,
      tile,
      timestamp: Date.now()
    });
  }

  _finishRound(winnerSeat, info = {}) {
    const endedWithOkey = Boolean(info.endedWithOkey);
    const winnerOpenedWithCift = winnerSeat !== null && this.openType[winnerSeat] === 'cift';

    // Q10: Okey finish doubles opponents; Q12: Çift finish doubles opponents; Q11: Elden NOT doubled
    let opponentMultiplier = 1;
    if (winnerSeat !== null) {
      if (endedWithOkey) opponentMultiplier *= 2;
      if (winnerOpenedWithCift) opponentMultiplier *= 2;
    }

    const winnerPartner =
      this.settings.teamMode === 'esli' && winnerSeat !== null ? (winnerSeat + 2) % 4 : null;

    const roundScores = [0, 0, 0, 0];
    const handDetails = [];

    for (let s = 0; s < 4; s++) {
      let handPenalty = 0;
      let bonus = 0;

      if (s === winnerSeat) {
        bonus = endedWithOkey ? -202 : -101;
      } else if (s === winnerPartner) {
        // Standard Eşli 101: winning partner pays 0 hand penalty
        handPenalty = 0;
      } else {
        if (!this.opened[s]) {
          // Q13: Unopened hand = 202 (doubled to 404 if multiplier applies)
          handPenalty = 202 * opponentMultiplier;
        } else {
          const rawSum = this.hands[s].reduce(
            (sum, t) => sum + getTileHandPenalty(t, this.okeyDef),
            0
          );
          handPenalty = rawSum * opponentMultiplier;
        }
      }

      const penalties = this.roundPenalties[s];
      const total = bonus + handPenalty + penalties;
      roundScores[s] = total;
      this.totalScores[s] += total;

      handDetails.push({
        seat: s,
        opened: this.opened[s],
        openType: this.openType[s],
        remainingTiles: this.hands[s].slice(),
        bonus,
        handPenalty,
        inRoundPenalties: penalties,
        roundTotal: total,
        cumulativeTotal: this.totalScores[s]
      });
    }

    const teamRoundScores =
      this.settings.teamMode === 'esli'
        ? { A: roundScores[0] + roundScores[2], B: roundScores[1] + roundScores[3] }
        : null;
    const teamTotalScores =
      this.settings.teamMode === 'esli'
        ? { A: this.totalScores[0] + this.totalScores[2], B: this.totalScores[1] + this.totalScores[3] }
        : null;

    const summary = {
      roundNumber: this.roundNumber,
      winnerSeat,
      reason: info.reason || 'finished_normal',
      endedWithOkey,
      winnerOpenedWithCift,
      opponentMultiplier,
      roundScores,
      totalScores: this.totalScores.slice(),
      teamRoundScores,
      teamTotalScores,
      handDetails
    };

    this.roundHistory.push(summary);
    this.lastRoundSummary = summary;

    const isMatchOver =
      this.settings.totalRounds > 0 && this.roundNumber >= this.settings.totalRounds;
    this.status = isMatchOver ? 'match_end' : 'round_end';
    this.lastAction = { type: isMatchOver ? 'match_end' : 'round_end', summary };

    return { ok: true, roundEnded: true, matchEnded: isMatchOver, summary };
  }

  /**
   * Compute which tiles in `seat`'s hand can currently be laid off or swapped on the table (Q5 & Q9).
   */
  getPlayableHintsForSeat(seat) {
    if (this.status !== 'playing') return {};
    if (!this.opened[seat] || this.openType[seat] === 'cift') return {};
    const hints = {};
    for (const tile of this.hands[seat]) {
      const matches = findPlayableMeldsForTile(tile, this.tableMelds, this.okeyDef);
      if (matches.length > 0) {
        hints[tile.id] = matches.map(m => ({ meldId: m.meldId, action: m.action }));
      }
    }
    return hints;
  }

  /**
   * Build a sanitized state snapshot for a specific viewer (seat 0..3 or null for spectator).
   */
  getStateForViewer(viewerSeat) {
    const isPlayer = typeof viewerSeat === 'number' && viewerSeat >= 0 && viewerSeat <= 3;
    const revealAllHands = this.status === 'round_end' || this.status === 'match_end';

    return {
      settings: { ...this.settings },
      status: this.status,
      paused: this.paused,
      roundNumber: this.roundNumber,
      totalScores: this.totalScores.slice(),
      teamTotalScores:
        this.settings.teamMode === 'esli'
          ? { A: this.totalScores[0] + this.totalScores[2], B: this.totalScores[1] + this.totalScores[3] }
          : null,
      roundHistory: this.roundHistory,
      lastRoundSummary: this.lastRoundSummary,
      indicator: this.indicator,
      okeyDef: this.okeyDef,
      drawPileCount: this.drawPile.length,
      discards: this.discards.map(pile => pile.slice()),
      handCounts: this.hands.map(h => h.length),
      myHand: isPlayer ? this.hands[viewerSeat].slice() : [],
      allHands: revealAllHands ? this.hands.map(h => h.slice()) : null,
      opened: this.opened.slice(),
      openType: this.openType.slice(),
      openedPoints: this.openedPoints.slice(),
      openedPairCounts: this.openedPairCounts.slice(),
      roundPenalties: this.roundPenalties.slice(),
      tableMelds: this.tableMelds,
      currentTurn: this.currentTurn,
      turnPhase: this.turnPhase,
      pickedDiscardTileId: isPlayer && viewerSeat === this.currentTurn ? this.pickedDiscardTileId : null,
      canUndo:
        isPlayer &&
        viewerSeat === this.currentTurn &&
        this.turnPhase === 'play' &&
        this.turnSnapshot !== null &&
        (this.hands[viewerSeat].length !== this.turnSnapshot.hand.length ||
          this.tableMelds.length !== this.turnSnapshot.tableMelds.length ||
          this.opened[viewerSeat] !== this.turnSnapshot.opened),
      playableHints: isPlayer ? this.getPlayableHintsForSeat(viewerSeat) : {},
      lastAction: this.lastAction
    };
  }
}

module.exports = { Okey101Game };
