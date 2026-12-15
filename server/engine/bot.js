'use strict';

const { isOkeyTile, getEffectiveTile } = require('./tiles');
const {
  findBestSeriArrangement,
  findBestPairsArrangement,
  findPlayableMeldsForTile,
  isPlayableDiscard
} = require('./validator');

/**
 * Smart AI Bot for Okey 101 (Q17 & Q18).
 * Evaluates:
 *  - Whether picking up the previous player's discard enables opening (>=101 or >=5 pairs) or immediate layoff
 *  - Optimal set/run combination via branch-and-bound solver
 *  - Swapping natural tiles for Okeys on the table
 *  - Laying off tiles onto existing table melds
 *  - Choosing the safest, least-useful discard (strictly avoiding playable discards / işler taş & Okeys unless winning!)
 */
function executeSmartBotTurn(game, seat) {
  const actions = [];
  if (game.status !== 'playing' || game.currentTurn !== seat || game.paused) {
    return actions;
  }

  // Step 1: Draw phase
  if (game.turnPhase === 'draw') {
    const prevSeat = game.getPreviousSeat(seat);
    const topDiscard = game.getTopDiscard(prevSeat);
    let tookDiscard = false;

    if (topDiscard && !game.cannotPickDiscardThisTurn) {
      const testHand = [...game.hands[seat], topDiscard];
      if (!game.opened[seat]) {
        const seri = findBestSeriArrangement(testHand, game.okeyDef);
        const seriUsesDiscard =
          seri.totalPoints >= 101 &&
          seri.melds.some(m => m.assignedTiles.some(a => a.tile.id === topDiscard.id));
        const pairs = findBestPairsArrangement(testHand, game.okeyDef);
        const pairsUsesDiscard =
          pairs.pairCount >= 5 &&
          pairs.pairs.some(p => p.assignedTiles.some(a => a.tile.id === topDiscard.id));

        if (seriUsesDiscard || pairsUsesDiscard) {
          const r = game.drawFromDiscard(seat);
          if (r.ok) {
            tookDiscard = true;
            actions.push({ type: 'draw_discard', tile: topDiscard });
          }
        }
      } else if (game.openType[seat] === 'seri') {
        // Already opened with seri: take discard if it can be laid off or completes a meld
        const directMatches = findPlayableMeldsForTile(topDiscard, game.tableMelds, game.okeyDef);
        if (directMatches.length > 0) {
          const r = game.drawFromDiscard(seat);
          if (r.ok) {
            tookDiscard = true;
            actions.push({ type: 'draw_discard', tile: topDiscard });
          }
        } else {
          const seri = findBestSeriArrangement(testHand, game.okeyDef);
          const usesDiscard = seri.melds.some(m =>
            m.assignedTiles.some(a => a.tile.id === topDiscard.id)
          );
          if (usesDiscard) {
            const r = game.drawFromDiscard(seat);
            if (r.ok) {
              tookDiscard = true;
              actions.push({ type: 'draw_discard', tile: topDiscard });
            }
          }
        }
      }
    }

    if (!tookDiscard) {
      const r = game.drawFromDeck(seat);
      actions.push({ type: 'draw_deck', result: r });
      if (game.status !== 'playing') return actions;
    }
  }

  // Step 2: Open hand if not opened yet
  if (!game.opened[seat]) {
    const hand = game.hands[seat];
    const seri = findBestSeriArrangement(hand, game.okeyDef);
    const pairs = findBestPairsArrangement(hand, game.okeyDef);

    // Prefer seri >= 101; if pairs >= 5 and seri < 101 (or pairs uses more tiles & >= 6 pairs), open with pairs
    let openChoice = null;
    if (seri.totalPoints >= 101 && pairs.pairCount >= 5) {
      // If we picked a discard, ensure our choice actually uses it
      const picked = game.pickedDiscardTileId;
      const seriHasPicked =
        !picked || seri.melds.some(m => m.assignedTiles.some(a => a.tile.id === picked));
      const pairsHasPicked =
        !picked || pairs.pairs.some(p => p.assignedTiles.some(a => a.tile.id === picked));

      if (seriHasPicked && (!pairsHasPicked || seri.remaining.length <= pairs.remaining.length)) {
        openChoice = { mode: 'seri', groups: seri.melds.map(m => m.assignedTiles.map(a => a.tile.id)) };
      } else if (pairsHasPicked) {
        openChoice = { mode: 'cift', groups: pairs.pairs.map(p => p.assignedTiles.map(a => a.tile.id)) };
      }
    } else if (seri.totalPoints >= 101) {
      openChoice = { mode: 'seri', groups: seri.melds.map(m => m.assignedTiles.map(a => a.tile.id)) };
    } else if (pairs.pairCount >= 5) {
      openChoice = { mode: 'cift', groups: pairs.pairs.map(p => p.assignedTiles.map(a => a.tile.id)) };
    }

    if (openChoice) {
      const r = game.playMelds(seat, openChoice.groups, openChoice.mode);
      actions.push({ type: 'open', mode: openChoice.mode, result: r });
      if (game.status !== 'playing') return actions;
    }
  }

  // Step 3: If opened, swap Okeys, lay down extra melds, and lay off tiles iteratively
  if (game.opened[seat] && game.status === 'playing') {
    if (game.openType[seat] === 'seri') {
      let progress = true;
      let guard = 0;
      while (progress && guard < 20 && game.status === 'playing') {
        progress = false;
        guard++;

        // 3a. Swap natural tiles for Okeys on the table first!
        for (const tile of game.hands[seat].slice()) {
          const matches = findPlayableMeldsForTile(tile, game.tableMelds, game.okeyDef);
          const swapMatch = matches.find(m => m.action === 'swap');
          if (swapMatch) {
            const r = game.swapOkey(seat, tile.id, swapMatch.meldId);
            if (r.ok) {
              actions.push({ type: 'swap_okey', tileId: tile.id, meldId: swapMatch.meldId });
              progress = true;
              break;
            }
          }
        }
        if (progress || game.status !== 'playing') continue;

        // 3b. Play any new valid melds from remaining hand
        const seri = findBestSeriArrangement(game.hands[seat], game.okeyDef);
        if (seri.melds.length > 0) {
          // If only 1 tile would remain and it's an Okey, awesome (we win with Okey!)
          const groups = seri.melds.map(m => m.assignedTiles.map(a => a.tile.id));
          const r = game.playMelds(seat, groups, 'seri');
          if (r.ok) {
            actions.push({ type: 'play_melds', result: r });
            progress = true;
            if (game.status !== 'playing') return actions;
            continue;
          }
        }

        // 3c. Lay off individual tiles onto existing table melds
        // Keep an Okey as last tile if laying it off would leave 0? Actually laying off to 0 wins too,
        // but discarding Okey as last tile gives -202 & x2! So if hand.length === 1 and it's Okey, skip layoff and discard it!
        if (game.hands[seat].length === 1 && isOkeyTile(game.hands[seat][0], game.okeyDef)) {
          break;
        }
        for (const tile of game.hands[seat].slice()) {
          // Prefer laying off non-Okey tiles first, or Okey only if >1 tile left
          if (isOkeyTile(tile, game.okeyDef) && game.hands[seat].length <= 2) continue;
          const matches = findPlayableMeldsForTile(tile, game.tableMelds, game.okeyDef);
          const layMatch = matches.find(m => m.action === 'layoff');
          if (layMatch) {
            const r = game.layOffTile(seat, tile.id, layMatch.meldId);
            if (r.ok) {
              actions.push({ type: 'layoff', tileId: tile.id, meldId: layMatch.meldId });
              progress = true;
              if (game.status !== 'playing') return actions;
              break;
            }
          }
        }
      }
    } else if (game.openType[seat] === 'cift') {
      // Çift opener: play any additional pairs
      const pairs = findBestPairsArrangement(game.hands[seat], game.okeyDef);
      if (pairs.pairs.length > 0) {
        const groups = pairs.pairs.map(p => p.assignedTiles.map(a => a.tile.id));
        const r = game.playMelds(seat, groups, 'cift');
        if (r.ok) {
          actions.push({ type: 'play_pairs', result: r });
          if (game.status !== 'playing') return actions;
        }
      }
    }
  }

  // Safety check: if bot somehow still holds pickedDiscardTileId, return it and draw from deck
  if (
    game.status === 'playing' &&
    game.pickedDiscardTileId !== null &&
    game.hands[seat].some(t => t.id === game.pickedDiscardTileId)
  ) {
    game.returnPickedDiscard(seat);
    game.drawFromDeck(seat);
    if (game.status !== 'playing') return actions;
  }

  // Step 4: Smart Discard selection
  if (game.status === 'playing' && game.hands[seat].length > 0) {
    const discardTile = chooseSmartDiscard(game, seat);
    const r = game.discardTile(seat, discardTile.id);
    actions.push({ type: 'discard', tile: discardTile, result: r });
  }

  return actions;
}

/**
 * Score each tile in hand for how "expendable" it is to discard.
 * Higher score = better to discard.
 */
function chooseSmartDiscard(game, seat) {
  const hand = game.hands[seat];
  if (hand.length === 1) return hand[0];

  const okeyDef = game.okeyDef;
  const tableMelds = game.tableMelds;

  // Identify tiles currently participating in best melds so we don't break them
  const seri = findBestSeriArrangement(hand, okeyDef);
  const inMeldIds = new Set();
  for (const m of seri.melds) {
    for (const a of m.assignedTiles) inMeldIds.add(a.tile.id);
  }

  let bestTile = hand[0];
  let bestScore = -Infinity;

  for (const tile of hand) {
    let score = 0;

    // 1. NEVER discard an Okey unless it's the very last tile (handled above)
    if (isOkeyTile(tile, okeyDef)) {
      score -= 10000;
    }

    // 2. Strongly avoid playable discards (işler taş = +101 penalty!)
    if (isPlayableDiscard(tile, tableMelds, okeyDef)) {
      score -= 5000;
    }

    // 3. Avoid breaking already-formed valid melds
    if (inMeldIds.has(tile.id)) {
      score -= 500;
    }

    const eff = getEffectiveTile(tile, okeyDef);
    if (!eff.isJoker) {
      // 4. Evaluate synergy with other tiles in hand (adjacent same-color or same-number different-color)
      let neighbors = 0;
      let sameNumDiffColor = 0;
      let duplicate = 0;
      for (const other of hand) {
        if (other.id === tile.id) continue;
        const oe = getEffectiveTile(other, okeyDef);
        if (oe.isJoker) continue;
        if (oe.color === eff.color) {
          const diff = Math.abs(oe.number - eff.number);
          if (diff === 1) neighbors += 2;
          else if (diff === 2) neighbors += 1;
          else if (diff === 0) duplicate += 1;
        } else if (oe.number === eff.number) {
          sameNumDiffColor += 1;
        }
      }

      score -= neighbors * 18;
      score -= sameNumDiffColor * 20;
      // Duplicates are slightly easier to discard if not going for çift
      if (duplicate > 0 && !game.opened[seat]) {
        score += 12;
      }

      // 5. If already opened, prefer discarding HIGH-point deadwood to minimize round-end penalty!
      // If NOT opened, prefer discarding LOW isolated tiles (1-4) because high tiles help reach 101.
      if (game.opened[seat]) {
        score += eff.number * 4;
      } else {
        score += (14 - eff.number) * 2;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestTile = tile;
    }
  }

  return bestTile;
}

module.exports = {
  executeSmartBotTurn,
  chooseSmartDiscard
};
