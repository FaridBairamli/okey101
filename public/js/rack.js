window.RackManager = (() => {
  const SLOTS_PER_ROW = 17;
  const ROWS = 3; // 2 main wooden rows + 1 virtual overflow row (only shown when non-empty)
  const TOTAL_SLOTS = SLOTS_PER_ROW * ROWS;
  const COLORS = ['red', 'black', 'blue', 'yellow'];

  let slots = new Array(TOTAL_SLOTS).fill(null); // tile object or null

  function isOkeyTile(tile, okeyDef) {
    if (!tile || !okeyDef) return false;
    return !tile.isFakeOkey && tile.color === okeyDef.color && tile.number === okeyDef.number;
  }

  function getEffective(tile, okeyDef) {
    if (isOkeyTile(tile, okeyDef)) return { color: null, number: null, isJoker: true };
    if (tile.isFakeOkey) return { color: okeyDef.color, number: okeyDef.number, isJoker: false };
    return { color: tile.color, number: tile.number, isJoker: false };
  }

  // Client-side mirrors of set/run/pair validation for instant live point calculation (Q33)
  function validateSetClient(tiles, okeyDef) {
    if (tiles.length < 3 || tiles.length > 4) return { valid: false };
    const effs = tiles.map(t => getEffective(t, okeyDef));
    const njs = effs.filter(e => !e.isJoker);
    const jokers = effs.filter(e => e.isJoker);
    if (njs.length === 0) return { valid: false };
    const num = njs[0].number;
    const seen = new Set();
    for (const e of njs) {
      if (e.number !== num || seen.has(e.color)) return { valid: false };
      seen.add(e.color);
    }
    if (jokers.length > 4 - seen.size) return { valid: false };
    return { valid: true, type: 'set', points: num * tiles.length };
  }

  function validateRunClient(tiles, okeyDef) {
    if (tiles.length < 3 || tiles.length > 13) return { valid: false };
    const effs = tiles.map(t => getEffective(t, okeyDef));
    const njs = effs.filter(e => !e.isJoker);
    if (njs.length === 0) return { valid: false };
    const color = njs[0].color;
    const seen = new Set();
    for (const e of njs) {
      if (e.color !== color || seen.has(e.number)) return { valid: false };
      seen.add(e.number);
    }
    const len = tiles.length;
    const candidates = [];
    for (let s = 1; s <= 14 - len; s++) {
      const seq = [];
      for (let k = 0; k < len; k++) seq.push(s + k);
      candidates.push(seq);
    }
    let best = null;
    for (const seq of candidates) {
      const set = new Set(seq);
      if (njs.every(e => set.has(e.number))) {
        const pts = seq.reduce((a, b) => a + b, 0);
        if (!best || pts > best.points) best = { valid: true, type: 'run', points: pts };
      }
    }
    return best || { valid: false };
  }

  function validatePairClient(tiles, okeyDef) {
    if (tiles.length !== 2) return { valid: false };
    const e0 = getEffective(tiles[0], okeyDef);
    const e1 = getEffective(tiles[1], okeyDef);
    if (e0.isJoker && e1.isJoker) return { valid: true, type: 'pair', points: 26 };
    if (e0.isJoker) return { valid: true, type: 'pair', points: e1.number * 2 };
    if (e1.isJoker) return { valid: true, type: 'pair', points: e0.number * 2 };
    if (e0.color === e1.color && e0.number === e1.number) {
      return { valid: true, type: 'pair', points: e0.number * 2 };
    }
    return { valid: false };
  }

  function validateMeldClient(tiles, okeyDef) {
    const r = validateRunClient(tiles, okeyDef);
    const s = validateSetClient(tiles, okeyDef);
    if (r.valid && s.valid) return r.points >= s.points ? r : s;
    if (r.valid) return r;
    if (s.valid) return s;
    return { valid: false };
  }

  /**
   * Sync server hand with local 2x15 rack slots, preserving the player's manual tile arrangement!
   */
  function syncHand(serverHand) {
    const byId = new Map(serverHand.map(t => [t.id, t]));
    const placedIds = new Set();

    // Remove tiles no longer in hand, refresh objects
    for (let i = 0; i < TOTAL_SLOTS; i++) {
      if (slots[i]) {
        if (byId.has(slots[i].id)) {
          slots[i] = byId.get(slots[i].id);
          placedIds.add(slots[i].id);
        } else {
          slots[i] = null;
        }
      }
    }

    // Place newly drawn/dealt tiles into empty slots (preferring bottom row right or first empty)
    const newTiles = serverHand.filter(t => !placedIds.has(t.id));
    if (placedIds.size === 0 && newTiles.length > 1) {
      // Freshly dealt hand: lay neatly across top row (11) and bottom row (rest)
      slots.fill(null);
      const half = Math.min(11, newTiles.length);
      for (let i = 0; i < half; i++) slots[i] = newTiles[i];
      for (let i = half; i < newTiles.length; i++) slots[SLOTS_PER_ROW + (i - half)] = newTiles[i];
    } else {
      for (const tile of newTiles) {
        // Put newly drawn tile in an isolated empty slot (preferring row 1 right side, then row 0, then row 2)
        // Try to keep a 1-slot gap from existing combos when possible
        let target = -1;
        for (let r = 1; r >= 0 && target === -1; r--) {
          const rStart = r * SLOTS_PER_ROW;
          const rEnd = rStart + SLOTS_PER_ROW;
          for (let i = rEnd - 1; i >= rStart; i--) {
            if (!slots[i] && (i === rStart || !slots[i - 1]) && (i === rEnd - 1 || !slots[i + 1])) {
              target = i;
              break;
            }
          }
        }
        if (target === -1) {
          for (let i = SLOTS_PER_ROW; i < TOTAL_SLOTS; i++) {
            if (!slots[i]) { target = i; break; }
          }
        }
        if (target === -1) {
          for (let i = 0; i < SLOTS_PER_ROW; i++) {
            if (!slots[i]) { target = i; break; }
          }
        }
        if (target !== -1) slots[target] = tile;
      }
    }
  }

  function clearRack() {
    slots.fill(null);
  }

  function getSlots() {
    return slots;
  }

  function moveTile(fromIdx, toIdx) {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= TOTAL_SLOTS || toIdx >= TOTAL_SLOTS) {
      return false;
    }
    const tile = slots[fromIdx];
    if (!tile) return false;
    if (!slots[toIdx]) {
      slots[toIdx] = tile;
      slots[fromIdx] = null;
    } else {
      // Swap if target occupied
      const tmp = slots[toIdx];
      slots[toIdx] = tile;
      slots[fromIdx] = tmp;
    }
    return true;
  }

  /**
   * Analyze contiguous groups on row 0 and row 1 to compute live Seri points & Pair count (Q33).
   */
  function analyzeRack(okeyDef) {
    const seriGroups = [];
    const pairGroups = [];
    const validSeriSlotIndices = new Set();
    const validPairSlotIndices = new Set();
    let seriTotal = 0;

    for (let row = 0; row < ROWS; row++) {
      const start = row * SLOTS_PER_ROW;
      const end = start + SLOTS_PER_ROW;
      let runStart = -1;

      for (let i = start; i <= end; i++) {
        const hasTile = i < end && slots[i] !== null;
        if (hasTile && runStart === -1) {
          runStart = i;
        } else if (!hasTile && runStart !== -1) {
          const groupIndices = [];
          const groupTiles = [];
          for (let k = runStart; k < i; k++) {
            groupIndices.push(k);
            groupTiles.push(slots[k]);
          }
          if (groupTiles.length >= 3) {
            const res = validateMeldClient(groupTiles, okeyDef);
            if (res.valid) {
              seriGroups.push({
                indices: groupIndices,
                tileIds: groupTiles.map(t => t.id),
                points: res.points,
                type: res.type
              });
              seriTotal += res.points;
              groupIndices.forEach(idx => validSeriSlotIndices.add(idx));
            }
          } else if (groupTiles.length === 2) {
            const res = validatePairClient(groupTiles, okeyDef);
            if (res.valid) {
              pairGroups.push({
                indices: groupIndices,
                tileIds: groupTiles.map(t => t.id),
                points: res.points
              });
              groupIndices.forEach(idx => validPairSlotIndices.add(idx));
            }
          }
          runStart = -1;
        }
      }
    }

    return {
      seriGroups,
      seriTotal,
      pairGroups,
      pairCount: pairGroups.length,
      validSeriSlotIndices,
      validPairSlotIndices
    };
  }

  /**
   * Place tile groups onto the 2x17 wooden rack (+ virtual 3rd overflow row if needed)
   * with GUARANTEED 1-slot empty gaps between every group and leftovers so combos NEVER break!
   */
  function layoutGroupsOnRack(groups, leftovers) {
    const newSlots = new Array(TOTAL_SLOTS).fill(null);
    let row = 0;
    let col = 0;

    function advanceRow() {
      row++;
      col = 0;
    }

    function placeGroup(tiles) {
      if (col > 0 && col + tiles.length > SLOTS_PER_ROW) {
        if (row < ROWS - 1) advanceRow();
      }
      for (const t of tiles) {
        if (col >= SLOTS_PER_ROW && row < ROWS - 1) advanceRow();
        if (row < ROWS && col < SLOTS_PER_ROW) {
          newSlots[row * SLOTS_PER_ROW + col] = t;
          col++;
        }
      }
      // Guarantee 1 empty gap slot after every combo group
      col++;
      if (col >= SLOTS_PER_ROW && row < ROWS - 1) {
        advanceRow();
      }
    }

    for (const g of groups) {
      placeGroup(g);
    }

    // Place leftovers strictly after a gap (or on next row / virtual overflow row)
    if (leftovers.length > 0) {
      if (col > 0 && col + leftovers.length > SLOTS_PER_ROW && row < ROWS - 1) {
        advanceRow();
      }
      for (const t of leftovers) {
        if (col >= SLOTS_PER_ROW && row < ROWS - 1) advanceRow();
        if (row < ROWS && col < SLOTS_PER_ROW) {
          newSlots[row * SLOTS_PER_ROW + col] = t;
          col++;
        }
      }
    }

    slots = newSlots;
  }

  function hasOverflowTiles() {
    const start = 2 * SLOTS_PER_ROW;
    for (let i = start; i < TOTAL_SLOTS; i++) {
      if (slots[i]) return true;
    }
    return false;
  }

  /**
   * Auto-Sort by Runs & Sets (Seri) — finds high-scoring runs & sets and arranges them with gaps! (Q32)
   */
  function autoSortSeri(okeyDef) {
    const allTiles = slots.filter(Boolean);
    if (allTiles.length === 0) return;

    const jokers = allTiles.filter(t => isOkeyTile(t, okeyDef));
    const normals = allTiles.filter(t => !isOkeyTile(t, okeyDef));
    const usedIds = new Set();
    const groups = [];

    // Greedy high-value runs first, then sets
    // 1. Find natural runs (length >= 3) by color
    for (const color of COLORS) {
      const cTiles = normals
        .filter(t => !usedIds.has(t.id) && getEffective(t, okeyDef).color === color)
        .sort((a, b) => getEffective(a, okeyDef).number - getEffective(b, okeyDef).number);

      // Deduplicate by number for first pass
      const byNum = new Map();
      for (const t of cTiles) {
        const n = getEffective(t, okeyDef).number;
        if (!byNum.has(n)) byNum.set(n, []);
        byNum.get(n).push(t);
      }

      for (let pass = 0; pass < 2; pass++) {
        let curRun = [];
        for (let num = 1; num <= 13; num++) {
          const list = byNum.get(num);
          const avail = list ? list.find(t => !usedIds.has(t.id)) : null;
          if (avail) {
            curRun.push(avail);
          } else {
            if (curRun.length >= 3) {
              groups.push(curRun);
              curRun.forEach(t => usedIds.add(t.id));
            }
            curRun = [];
          }
        }
        if (curRun.length >= 3) {
          groups.push(curRun);
          curRun.forEach(t => usedIds.add(t.id));
        }
      }
    }

    // 2. Find natural sets (3 or 4 distinct colors of same number, high to low)
    for (let num = 13; num >= 1; num--) {
      for (let pass = 0; pass < 2; pass++) {
        const setTiles = [];
        for (const color of COLORS) {
          const found = normals.find(
            t => !usedIds.has(t.id) && getEffective(t, okeyDef).color === color && getEffective(t, okeyDef).number === num
          );
          if (found) setTiles.push(found);
        }
        if (setTiles.length >= 3) {
          groups.push(setTiles);
          setTiles.forEach(t => usedIds.add(t.id));
        }
      }
    }

    // 3. Use jokers to complete 2-tile near-sets (high numbers first) or 2-tile near-runs
    const availJokers = jokers.slice();
    for (let num = 13; num >= 1 && availJokers.length > 0; num--) {
      const pairColors = [];
      for (const color of COLORS) {
        const found = normals.find(
          t => !usedIds.has(t.id) && getEffective(t, okeyDef).color === color && getEffective(t, okeyDef).number === num
        );
        if (found) pairColors.push(found);
      }
      if (pairColors.length === 2) {
        const j = availJokers.shift();
        const grp = [...pairColors, j];
        groups.push(grp);
        grp.forEach(t => usedIds.add(t.id));
      }
    }

    // Sort remaining leftovers by color then number
    const leftovers = allTiles
      .filter(t => !usedIds.has(t.id))
      .sort((a, b) => {
        const ea = getEffective(a, okeyDef);
        const eb = getEffective(b, okeyDef);
        if (ea.isJoker !== eb.isJoker) return ea.isJoker ? -1 : 1;
        if (ea.color !== eb.color) return COLORS.indexOf(ea.color) - COLORS.indexOf(eb.color);
        return ea.number - eb.number;
      });

    layoutGroupsOnRack(groups, leftovers);
  }

  /**
   * Auto-Sort by Pairs (Çift) — groups identical tiles and jokers as pairs! (Q32)
   */
  function autoSortCift(okeyDef) {
    const allTiles = slots.filter(Boolean);
    if (allTiles.length === 0) return;

    const jokers = allTiles.filter(t => isOkeyTile(t, okeyDef));
    const normals = allTiles.filter(t => !isOkeyTile(t, okeyDef));
    const byKey = new Map();

    for (const t of normals) {
      const e = getEffective(t, okeyDef);
      const key = `${e.color}-${e.number}`;
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(t);
    }

    const pairs = [];
    const singles = [];
    for (const list of byKey.values()) {
      if (list.length === 2) pairs.push(list);
      else singles.push(list[0]);
    }

    pairs.sort((a, b) => getEffective(b[0], okeyDef).number - getEffective(a[0], okeyDef).number);
    singles.sort((a, b) => getEffective(b, okeyDef).number - getEffective(a, okeyDef).number);

    const remJokers = jokers.slice();
    const remSingles = singles.slice();
    while (remJokers.length > 0 && remSingles.length > 0) {
      pairs.push([remSingles.shift(), remJokers.shift()]);
    }
    if (remJokers.length === 2) {
      pairs.push([remJokers.shift(), remJokers.shift()]);
    }

    layoutGroupsOnRack(pairs, [...remSingles, ...remJokers]);
  }

  return {
    SLOTS_PER_ROW,
    ROWS,
    TOTAL_SLOTS,
    isOkeyTile,
    getEffective,
    syncHand,
    clearRack,
    getSlots,
    hasOverflowTiles,
    moveTile,
    analyzeRack,
    autoSortSeri,
    autoSortCift
  };
})();
