// Win percentages for replays. Runs in a background thread in the viewer's browser, so it never slows the table.
// Has its own fast hand ranking; test/equity.test.ts checks it against the engine's.

const high = (m) => 31 - Math.clz32(m);
function top(m, n) { // keep the n highest bits
  let extra = -n;
  for (let x = m; x; x &= x - 1) extra++;
  while (extra-- > 0) m &= m - 1;
  return m;
}
function straight(m) { // position of the best straight, 0 if none
  const x = (m << 1) | (m >> 12), y = x & (x >> 1) & (x >> 2) & (x >> 3) & (x >> 4);
  return y ? high(y) + 1 : 0;
}
/** Best five of any number of cards. Only for comparing: higher wins, equal ties. */
export function rankHand(cards) {
  const suits = [0, 0, 0, 0];
  let one = 0, two = 0, three = 0, four = 0;
  for (const c of cards) {
    const b = 1 << (c >> 2);
    suits[c & 3] |= b;
    four |= three & b; three |= two & b; two |= one & b; one |= b;
  }
  const score = (cat, a, b = 0) => cat * 2 ** 26 + a * 8192 + b;
  let flush = 0, sf = 0;
  for (const m of suits) {
    const t = top(m, 5);
    if (t & (t - 1) && top(t, 4) !== t) { flush = Math.max(flush, t); sf = Math.max(sf, straight(m)); }
  }
  if (sf) return score(8, sf);
  if (four) { const q = top(four, 1); return score(7, q, top(one & ~q, 1)); }
  if (three) { const t = top(three, 1), p = top(two & ~t, 1); if (p) return score(6, t, p); }
  if (flush) return score(5, flush);
  const s = straight(one);
  if (s) return score(4, s);
  if (three) { const t = top(three, 1); return score(3, t, top(one & ~t, 2)); }
  if (two & (two - 1)) { const p = top(two, 2); return score(2, p, top(one & ~p, 1)); }
  if (two) return score(1, two, top(one & ~two, 3));
  return score(0, top(one, 5));
}

const TRIPLES = [];
for (let a = 0; a < 5; a++) for (let b = a + 1; b < 5; b++) for (let c = b + 1; c < 5; c++) TRIPLES.push([a, b, c]);
const pairs = (hole) => hole.flatMap((a, i) => hole.slice(i + 1).map((b) => [a, b]));

/**
 * Each hand's average share of the pot (0 to 1, ties split) if everyone stays in.
 * boards: the known cards of each board. dead: other cards known to be out of the deck.
 * Two-board games average the boards, since each is worth half.
 */
export function equities({ hands, boards, dead, omaha, redRiver }, samples = omaha ? 10000 : 30000) {
  const gone = new Set([...hands.flat(), ...boards.flat(), ...dead]);
  const deck = Array.from({ length: 52 }, (_, i) => i).filter((c) => !gone.has(c));
  const twos = hands.map(pairs), share = hands.map(() => 0);
  let seed = 1; // fixed, so the same spot always shows the same number
  const rnd = (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
  const isRed = (c) => (c & 3) === 1 || (c & 3) === 2;

  for (const known of boards) {
    const total = hands.map(() => 0), five = [0, 0, 0, 0, 0];
    let runs = 0;
    const settle = (board) => {
      const scores = twos.map((list) => {
        let best = -1;
        for (const [a, b] of list) {
          if (omaha) for (const [i, j, k] of TRIPLES) {
            five[0] = a; five[1] = b; five[2] = board[i]; five[3] = board[j]; five[4] = board[k];
            best = Math.max(best, rankHand(five));
          } else best = Math.max(best, rankHand([a, b, ...board]));
        }
        return best;
      });
      const win = Math.max(...scores), n = scores.filter((s) => s === win).length;
      scores.forEach((s, i) => { if (s === win) total[i] += 1 / n; });
      runs++;
    };
    const need = Math.max(0, 5 - known.length);
    const goesOn = redRiver && (need > 0 || isRed(known.at(-1)));
    if (!goesOn && need === 0) settle(known);
    else if (!goesOn && need === 1) for (const a of deck) settle([...known, a]);
    else if (!goesOn && need === 2) deck.forEach((a, i) => { for (let j = i + 1; j < deck.length; j++) settle([...known, a, deck[j]]); });
    else for (let r = 0; r < samples; r++) {
      const board = [...known];
      let k = 0;
      const draw = () => { const j = k + rnd(deck.length - k); [deck[k], deck[j]] = [deck[j], deck[k]]; board.push(deck[k++]); };
      while (k < need) draw();
      while (redRiver && isRed(board.at(-1)) && k < deck.length) draw();
      settle(board);
    }
    total.forEach((t, i) => (share[i] += t / runs / boards.length));
  }
  return share;
}

if (typeof WorkerGlobalScope !== "undefined") onmessage = (e) => postMessage({ ...e.data, input: undefined, share: equities(e.data.input) });
