'use strict';

const { COLORS, isOkeyTile, getEffectiveTile } = require('./tiles');

/**
 * Validate a SET (same number, 3 or 4 distinct colors).
 * Returns { valid, type: 'set', points, assignedTiles } or { valid: false }.
 */
function validateSet(tiles, okeyDef) {
  if (!Array.isArray(tiles) || tiles.length < 3 || tiles.length > 4) {
    return { valid: false };
  }
  const effs = tiles.map(t => getEffectiveTile(t, okeyDef));
  const nonJokers = effs.filter(e => !e.isJoker);
  const jokers = effs.filter(e => e.isJoker);

  if (nonJokers.length === 0) {
    // Only jokers (max 2 okeys exist anyway, so length >= 3 impossible without non-jokers)
    return { valid: false };
  }

  const targetNum = nonJokers[0].number;
  const usedColors = new Set();
  for (const nj of nonJokers) {
    if (nj.number !== targetNum) return { valid: false };
    if (usedColors.has(nj.color)) return { valid: false };
    usedColors.add(nj.color);
  }

  const missingColors = COLORS.filter(c => !usedColors.has(c));
  if (jokers.length > missingColors.length) return { valid: false };

  let jIdx = 0;
  const assignedTiles = effs.map(e => {
    if (!e.isJoker) {
      return {
        tile: e.tile,
        effectiveColor: e.color,
        effectiveNumber: e.number,
        isJoker: false
      };
    }
    const assignedColor = missingColors[jIdx++];
    return {
      tile: e.tile,
      effectiveColor: assignedColor,
      effectiveNumber: targetNum,
      isJoker: true
    };
  });

  return {
    valid: true,
    type: 'set',
    number: targetNum,
    points: targetNum * tiles.length,
    assignedTiles
  };
}

/**
 * Validate a RUN (same color, >= 3 consecutive numbers, strictly 1..13; 1 cannot follow 13).
 * Order of input tiles is flexible; we find the highest-scoring valid ordering.
 * Returns { valid, type: 'run', color, points, assignedTiles } or { valid: false }.
 */
function validateRun(tiles, okeyDef) {
  if (!Array.isArray(tiles) || tiles.length < 3 || tiles.length > 13) {
    return { valid: false };
  }
  const effs = tiles.map(t => getEffectiveTile(t, okeyDef));
  const nonJokers = effs.filter(e => !e.isJoker);
  const jokers = effs.filter(e => e.isJoker);

  if (nonJokers.length === 0) return { valid: false };

  const color = nonJokers[0].color;
  for (const nj of nonJokers) {
    if (nj.color !== color) return { valid: false };
  }

  // Check duplicate numbers among non-jokers
  const seenNums = new Set();
  for (const nj of nonJokers) {
    if (seenNums.has(nj.number)) return { valid: false };
    seenNums.add(nj.number);
  }

  const len = tiles.length;
  // Strictly 1..13 consecutive sequences (no 12-13-1 wrap-around)
  const candidates = [];
  for (let start = 1; start <= 14 - len; start++) {
    const seq = [];
    for (let k = 0; k < len; k++) seq.push(start + k);
    candidates.push(seq);
  }

  let best = null;
  for (const seq of candidates) {
    const seqSet = new Set(seq);
    let allFit = true;
    for (const nj of nonJokers) {
      if (!seqSet.has(nj.number)) {
        allFit = false;
        break;
      }
    }
    if (!allFit) continue;

    // Points sum: in standard 101 Okey, 1 in 12-13-1 counts as 1 (face value)
    const points = seq.reduce((sum, n) => sum + n, 0);
    if (!best || points > best.points) {
      const byNum = new Map();
      for (const nj of nonJokers) byNum.set(nj.number, nj.tile);
      let jIdx = 0;
      const assignedTiles = seq.map(num => {
        if (byNum.has(num)) {
          return {
            tile: byNum.get(num),
            effectiveColor: color,
            effectiveNumber: num,
            isJoker: false
          };
        }
        return {
          tile: jokers[jIdx++].tile,
          effectiveColor: color,
          effectiveNumber: num,
          isJoker: true
        };
      });
      best = {
        valid: true,
        type: 'run',
        color,
        points,
        assignedTiles
      };
    }
  }

  return best || { valid: false };
}

/**
 * Validate a PAIR (exactly 2 tiles of identical color & number; an Okey can substitute).
 */
function validatePair(tiles, okeyDef) {
  if (!Array.isArray(tiles) || tiles.length !== 2) return { valid: false };
  const e0 = getEffectiveTile(tiles[0], okeyDef);
  const e1 = getEffectiveTile(tiles[1], okeyDef);

  if (e0.isJoker && e1.isJoker) {
    // Two okeys form a valid pair (representing the highest pair 13)
    return {
      valid: true,
      type: 'pair',
      points: 26,
      assignedTiles: [
        { tile: tiles[0], effectiveColor: okeyDef.color, effectiveNumber: 13, isJoker: true },
        { tile: tiles[1], effectiveColor: okeyDef.color, effectiveNumber: 13, isJoker: true }
      ]
    };
  }

  if (e0.isJoker) {
    return {
      valid: true,
      type: 'pair',
      points: e1.number * 2,
      assignedTiles: [
        { tile: tiles[1], effectiveColor: e1.color, effectiveNumber: e1.number, isJoker: false },
        { tile: tiles[0], effectiveColor: e1.color, effectiveNumber: e1.number, isJoker: true }
      ]
    };
  }

  if (e1.isJoker) {
    return {
      valid: true,
      type: 'pair',
      points: e0.number * 2,
      assignedTiles: [
        { tile: tiles[0], effectiveColor: e0.color, effectiveNumber: e0.number, isJoker: false },
        { tile: tiles[1], effectiveColor: e0.color, effectiveNumber: e0.number, isJoker: true }
      ]
    };
  }

  if (e0.color === e1.color && e0.number === e1.number) {
    return {
      valid: true,
      type: 'pair',
      points: e0.number * 2,
      assignedTiles: [
        { tile: tiles[0], effectiveColor: e0.color, effectiveNumber: e0.number, isJoker: false },
        { tile: tiles[1], effectiveColor: e1.color, effectiveNumber: e1.number, isJoker: false }
      ]
    };
  }

  return { valid: false };
}

/**
 * Validate any set or run meld (3+ tiles).
 */
function validateMeld(tiles, okeyDef) {
  const runRes = validateRun(tiles, okeyDef);
  const setRes = validateSet(tiles, okeyDef);
  if (runRes.valid && setRes.valid) {
    return runRes.points >= setRes.points ? runRes : setRes;
  }
  if (runRes.valid) return runRes;
  if (setRes.valid) return setRes;
  return { valid: false };
}

/**
 * Check if a tile can be laid off onto an existing table meld (set or run).
 * Note: Pairs cannot have a 3rd tile laid off onto them.
 * Returns { canLayOff, newMeld } or { canLayOff: false }.
 */
function canLayOffTileOnMeld(tile, meld, okeyDef) {
  if (!meld || meld.type === 'pair') return { canLayOff: false };
  const currentTiles = meld.assignedTiles.map(a => a.tile);
  const combined = [...currentTiles, tile];

  if (meld.type === 'set') {
    const res = validateSet(combined, okeyDef);
    if (res.valid) return { canLayOff: true, newMeld: res };
    return { canLayOff: false };
  }
  if (meld.type === 'run') {
    const res = validateRun(combined, okeyDef);
    if (res.valid) return { canLayOff: true, newMeld: res };
    return { canLayOff: false };
  }
  return { canLayOff: false };
}

/**
 * Check if a natural tile from hand can swap with an Okey (joker) inside an existing table meld.
 * Returns { canSwap, jokerIndex, jokerTile, newMeld } or { canSwap: false }.
 */
function canSwapOkeyInMeld(tile, meld, okeyDef) {
  if (!meld || meld.type === 'pair') return { canSwap: false };
  if (isOkeyTile(tile, okeyDef)) return { canSwap: false };
  const eff = getEffectiveTile(tile, okeyDef);

  for (let i = 0; i < meld.assignedTiles.length; i++) {
    const slot = meld.assignedTiles[i];
    if (slot.isJoker && slot.effectiveColor === eff.color && slot.effectiveNumber === eff.number) {
      const newAssigned = meld.assignedTiles.map((s, idx) =>
        idx === i
          ? { tile, effectiveColor: eff.color, effectiveNumber: eff.number, isJoker: false }
          : s
      );
      return {
        canSwap: true,
        jokerIndex: i,
        jokerTile: slot.tile,
        newMeld: {
          ...meld,
          assignedTiles: newAssigned
        }
      };
    }
  }
  return { canSwap: false };
}

/**
 * Check whether a tile is "playable" (işler taş) against ANY existing meld on the table.
 * In 101 Okey, discarding an Okey or a tile that can legally be laid off onto a table meld
 * (unless you are winning on that discard) incurs a +101 penalty.
 */
function findPlayableMeldsForTile(tile, tableMelds, okeyDef) {
  const matches = [];
  for (const meld of tableMelds) {
    if (meld.type === 'pair') continue;
    const lay = canLayOffTileOnMeld(tile, meld, okeyDef);
    if (lay.canLayOff) {
      matches.push({ meldId: meld.id, action: 'layoff', newMeld: lay.newMeld });
      continue;
    }
    const swap = canSwapOkeyInMeld(tile, meld, okeyDef);
    if (swap.canSwap) {
      matches.push({ meldId: meld.id, action: 'swap', jokerTile: swap.jokerTile, newMeld: swap.newMeld });
    }
  }
  return matches;
}

/**
 * Check if discarding `tile` triggers the "işler taş" (playable discard) penalty.
 * Standard 101: discarding a tile that can be laid off onto any existing set/run on the table
 * (or discarding an Okey when NOT winning) is a playable discard penalty (+101).
 */
function isPlayableDiscard(tile, tableMelds, okeyDef) {
  if (isOkeyTile(tile, okeyDef)) return true;
  for (const meld of tableMelds) {
    if (meld.type === 'pair') continue;
    if (canLayOffTileOnMeld(tile, meld, okeyDef).canLayOff) {
      return true;
    }
  }
  return false;
}

/**
 * Find the highest-scoring disjoint combination of valid runs/sets from a hand of tiles.
 * Used both by the Smart AI Bot and the client-side Auto-Sort (Seri) helper!
 */
function findBestSeriArrangement(handTiles, okeyDef) {
  const tiles = handTiles.slice();
  const jokers = tiles.filter(t => isOkeyTile(t, okeyDef));
  const normals = tiles.filter(t => !isOkeyTile(t, okeyDef));

  // Build candidate melds (sets and runs) using normals + 0, 1, or 2 jokers
  const candidates = [];

  // 1. Runs by color
  for (const color of COLORS) {
    const colorTiles = normals.filter(t => getEffectiveTile(t, okeyDef).color === color);
    // Group by number (can have up to 2 copies of same number)
    const byNum = new Map();
    for (const t of colorTiles) {
      const n = getEffectiveTile(t, okeyDef).number;
      if (!byNum.has(n)) byNum.set(n, []);
      byNum.get(n).push(t);
    }

    // Standard runs starting at s..e (length 3..13, strictly 1..13, no 12-13-1 wrap)
    const sequences = [];
    for (let start = 1; start <= 11; start++) {
      for (let len = 3; len <= 14 - start; len++) {
        const seq = [];
        for (let k = 0; k < len; k++) seq.push(start + k);
        sequences.push(seq);
      }
    }

    for (const seq of sequences) {
      const missing = [];
      const chosen = [];
      for (const n of seq) {
        const list = byNum.get(n);
        if (list && list.length > 0) {
          chosen.push(list[0]);
        } else {
          missing.push(n);
        }
      }
      if (missing.length <= jokers.length && chosen.length >= 1) {
        const usedJokers = jokers.slice(0, missing.length);
        const meldTiles = [...chosen, ...usedJokers];
        const res = validateRun(meldTiles, okeyDef);
        if (res.valid) {
          candidates.push({
            tiles: meldTiles,
            ids: new Set(meldTiles.map(t => t.id)),
            points: res.points,
            type: 'run',
            jokerCount: usedJokers.length
          });
        }
      }
      // Also try second copies if available (for duplicate runs)
      const chosen2 = [];
      const missing2 = [];
      let hasSecond = false;
      for (const n of seq) {
        const list = byNum.get(n);
        if (list && list.length > 1) {
          chosen2.push(list[1]);
          hasSecond = true;
        } else if (list && list.length === 1) {
          chosen2.push(list[0]);
        } else {
          missing2.push(n);
        }
      }
      if (hasSecond && missing2.length <= jokers.length && chosen2.length >= 1) {
        const usedJokers = jokers.slice(0, missing2.length);
        const meldTiles = [...chosen2, ...usedJokers];
        const res = validateRun(meldTiles, okeyDef);
        if (res.valid) {
          candidates.push({
            tiles: meldTiles,
            ids: new Set(meldTiles.map(t => t.id)),
            points: res.points,
            type: 'run',
            jokerCount: usedJokers.length
          });
        }
      }
    }
  }

  // 2. Sets by number
  for (let num = 1; num <= 13; num++) {
    const byColor = new Map();
    for (const t of normals) {
      const e = getEffectiveTile(t, okeyDef);
      if (e.number === num) {
        if (!byColor.has(e.color)) byColor.set(e.color, []);
        byColor.get(e.color).push(t);
      }
    }
    const availColors = Array.from(byColor.keys());
    // 4-color set
    if (availColors.length === 4) {
      const meldTiles = availColors.map(c => byColor.get(c)[0]);
      candidates.push({
        tiles: meldTiles,
        ids: new Set(meldTiles.map(t => t.id)),
        points: num * 4,
        type: 'set',
        jokerCount: 0
      });
    }
    // 3-color sets (all combinations of 3 colors)
    if (availColors.length >= 3) {
      for (let i = 0; i < availColors.length; i++) {
        for (let j = i + 1; j < availColors.length; j++) {
          for (let k = j + 1; k < availColors.length; k++) {
            const meldTiles = [
              byColor.get(availColors[i])[0],
              byColor.get(availColors[j])[0],
              byColor.get(availColors[k])[0]
            ];
            candidates.push({
              tiles: meldTiles,
              ids: new Set(meldTiles.map(t => t.id)),
              points: num * 3,
              type: 'set',
              jokerCount: 0
            });
            // If 1 joker available, also 4-tile set with joker
            if (jokers.length >= 1) {
              const meldTilesJ = [...meldTiles, jokers[0]];
              candidates.push({
                tiles: meldTilesJ,
                ids: new Set(meldTilesJ.map(t => t.id)),
                points: num * 4,
                type: 'set',
                jokerCount: 1
              });
            }
          }
        }
      }
    }
    // 2-color sets + 1 joker
    if (availColors.length >= 2 && jokers.length >= 1) {
      for (let i = 0; i < availColors.length; i++) {
        for (let j = i + 1; j < availColors.length; j++) {
          const meldTiles = [
            byColor.get(availColors[i])[0],
            byColor.get(availColors[j])[0],
            jokers[0]
          ];
          candidates.push({
            tiles: meldTiles,
            ids: new Set(meldTiles.map(t => t.id)),
            points: num * 3,
            type: 'set',
            jokerCount: 1
          });
        }
      }
    }
  }

  // Deduplicate candidates by sorted tile IDs
  const uniqueMap = new Map();
  for (const c of candidates) {
    const key = Array.from(c.ids).sort((a, b) => a - b).join(',');
    if (!uniqueMap.has(key)) uniqueMap.set(key, c);
  }
  const uniqueCandidates = Array.from(uniqueMap.values());
  // Sort descending by points, then fewer jokers, then more tiles
  uniqueCandidates.sort((a, b) => b.points - a.points || a.jokerCount - b.jokerCount || b.tiles.length - a.tiles.length);

  // Bounded branch-and-bound search to find optimal disjoint melds
  let bestPoints = 0;
  let bestMelds = [];
  let nodes = 0;
  const MAX_NODES = 6000;

  function dfs(idx, usedIds, currentMelds, currentPoints) {
    nodes++;
    if (currentPoints > bestPoints || (currentPoints === bestPoints && currentMelds.length > bestMelds.length)) {
      bestPoints = currentPoints;
      bestMelds = currentMelds.slice();
    }
    if (nodes > MAX_NODES || idx >= uniqueCandidates.length) return;

    // Upper bound pruning
    let maxPossible = currentPoints;
    for (let i = idx; i < Math.min(idx + 8, uniqueCandidates.length); i++) {
      maxPossible += uniqueCandidates[i].points;
    }
    if (maxPossible < bestPoints) return;

    for (let i = idx; i < uniqueCandidates.length; i++) {
      if (nodes > MAX_NODES) break;
      const cand = uniqueCandidates[i];
      let conflict = false;
      for (const id of cand.ids) {
        if (usedIds.has(id)) {
          conflict = true;
          break;
        }
      }
      if (conflict) continue;

      for (const id of cand.ids) usedIds.add(id);
      currentMelds.push(cand);
      dfs(i + 1, usedIds, currentMelds, currentPoints + cand.points);
      currentMelds.pop();
      for (const id of cand.ids) usedIds.delete(id);
    }
  }

  dfs(0, new Set(), [], 0);

  const usedSet = new Set();
  for (const m of bestMelds) {
    for (const t of m.tiles) usedSet.add(t.id);
  }
  const remaining = tiles.filter(t => !usedSet.has(t.id));

  return {
    melds: bestMelds.map(m => validateMeld(m.tiles, okeyDef)),
    totalPoints: bestPoints,
    remaining
  };
}

/**
 * Find all pairs (çift) in a hand of tiles.
 */
function findBestPairsArrangement(handTiles, okeyDef) {
  const jokers = handTiles.filter(t => isOkeyTile(t, okeyDef));
  const normals = handTiles.filter(t => !isOkeyTile(t, okeyDef));

  const byKey = new Map();
  for (const t of normals) {
    const e = getEffectiveTile(t, okeyDef);
    const key = `${e.color}-${e.number}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(t);
  }

  const pairs = [];
  const singles = [];
  for (const list of byKey.values()) {
    if (list.length === 2) {
      pairs.push(validatePair(list, okeyDef));
    } else {
      singles.push(list[0]);
    }
  }

  // Sort singles descending by value so jokers pair with highest-value singles
  singles.sort((a, b) => getEffectiveTile(b, okeyDef).number - getEffectiveTile(a, okeyDef).number);

  const remainingJokers = jokers.slice();
  const remainingSingles = singles.slice();
  while (remainingJokers.length > 0 && remainingSingles.length > 0) {
    const j = remainingJokers.shift();
    const s = remainingSingles.shift();
    pairs.push(validatePair([s, j], okeyDef));
  }
  if (remainingJokers.length === 2) {
    pairs.push(validatePair([remainingJokers[0], remainingJokers[1]], okeyDef));
    remainingJokers.length = 0;
  }

  const remaining = [...remainingSingles, ...remainingJokers];
  return {
    pairs,
    pairCount: pairs.length,
    remaining
  };
}

module.exports = {
  validateSet,
  validateRun,
  validatePair,
  validateMeld,
  canLayOffTileOnMeld,
  canSwapOkeyInMeld,
  findPlayableMeldsForTile,
  isPlayableDiscard,
  findBestSeriArrangement,
  findBestPairsArrangement
};
