'use strict';

const COLORS = ['red', 'black', 'blue', 'yellow'];

/**
 * Create a full 106-tile Okey 101 deck.
 * 4 colors × 13 numbers × 2 copies = 104 tiles + 2 fake okeys = 106 tiles.
 */
function createDeck() {
  const deck = [];
  let id = 1;
  for (let copy = 0; copy < 2; copy++) {
    for (const color of COLORS) {
      for (let number = 1; number <= 13; number++) {
        deck.push({ id: id++, color, number, isFakeOkey: false });
      }
    }
  }
  deck.push({ id: id++, color: 'fake', number: 0, isFakeOkey: true });
  deck.push({ id: id++, color: 'fake', number: 0, isFakeOkey: true });
  return deck;
}

/**
 * Fisher-Yates shuffle (returns a new array).
 */
function shuffleDeck(deck) {
  const arr = deck.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Given the revealed indicator (Gösterge) tile, return the Okey (joker) definition.
 */
function determineOkey(indicatorTile) {
  return {
    color: indicatorTile.color,
    number: indicatorTile.number === 13 ? 1 : indicatorTile.number + 1
  };
}

/**
 * Returns true if the tile is an actual Okey (wild joker).
 */
function isOkeyTile(tile, okeyDef) {
  if (!tile || !okeyDef) return false;
  return !tile.isFakeOkey && tile.color === okeyDef.color && tile.number === okeyDef.number;
}

/**
 * Returns the effective color/number/isJoker of a tile.
 * Fake Okey takes the exact face value (color + number) of the Okey tile, and is NOT wild.
 */
function getEffectiveTile(tile, okeyDef) {
  if (isOkeyTile(tile, okeyDef)) {
    return { color: null, number: null, isJoker: true, tile };
  }
  if (tile.isFakeOkey) {
    return { color: okeyDef.color, number: okeyDef.number, isJoker: false, tile };
  }
  return { color: tile.color, number: tile.number, isJoker: false, tile };
}

/**
 * Penalty point value of a tile remaining in an opened player's hand at round end.
 * Standard 101 Okey: Okey left in hand = 101 pts; Fake Okey = Okey's face number; others = face number.
 */
function getTileHandPenalty(tile, okeyDef) {
  if (isOkeyTile(tile, okeyDef)) return 101;
  if (tile.isFakeOkey) return okeyDef.number;
  return tile.number;
}

module.exports = {
  COLORS,
  createDeck,
  shuffleDeck,
  determineOkey,
  isOkeyTile,
  getEffectiveTile,
  getTileHandPenalty
};
