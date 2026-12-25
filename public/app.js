import { play, unlock } from "/sound.js";
const $ = (id) => document.getElementById(id);
// Tiny DOM helper. Text always goes in as text nodes, so names can't inject HTML.
function el(tag, props = {}, ...kids) {
  const [name, ...cls] = tag.split("."), e = document.createElement(name);
  e.className = cls.join(" ");
  for (const [k, v] of Object.entries(props)) k === "style" ? Object.assign(e.style, v) : k.startsWith("aria") ? e.setAttribute(k, v) : (e[k] = v);
  e.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
  return e;
}
const fill = (e, ...kids) => e.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
const store = (k, v) => { try { return v === undefined ? localStorage.getItem(k) : localStorage.setItem(k, v); } catch { return null; } };
let toastTimer;
function toast(s) { $("toast").textContent = s; $("toast").className = "on"; clearTimeout(toastTimer); toastTimer = setTimeout(() => ($("toast").className = ""), 2500); }

const GAMES = { holdem: "Hold'em", redriver: "Red river", plo: "PLO", plo2: "PLO double board", plocross: "PLO cross", pine3: "Pineapple (3 card)", pine5: "Pineapple (5 card)", split6: "Six-card split" };
const tableId = location.pathname.match(/^\/t\/([0-9a-f]{24})$/)?.[1];
const Practice = location.pathname === "/practice" ? (await import("/practice.js")).Practice : null; // bots, all in this browser
let token = store("token");
if (!token) { token = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join(""); store("token", token); }

let ws, v, table, replay = null, pairing = null, keep = null, received = 0, retry = 0, pick = null, pre = null, fresh = {}, betKey = "", betTo = 0, live = false, gone = false;
const send = (m) => (ws?.readyState === 1 ? ws.send(JSON.stringify(m)) : toast("Reconnecting"));

function connect() {
  ws = Practice ? new Practice(store) : new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/table/${tableId}`);
  ws.onopen = () => { live = true; retry = 0; ws.send(JSON.stringify({ type: "hello", token })); };
  ws.onmessage = (e) => {
    if (e.data === "pong") { alive = true; return; }
    const m = JSON.parse(e.data);
    if (m.gone) { gone = true; return $("app").replaceChildren(el("div.start", {}, el("h1", {}, "This table doesn't exist"), el("a", { href: "/" }, "Start a new one"))); }
    if (m.error || m.note) return toast(m.error ?? m.note);
    if (m.hands || m.stats) return $("menu").open && (m.hands ? drawHands(m.hands) : drawStats(m.stats, m.lifetime));
    if (m.reveal) return drawReveal(m.reveal);
    if (m.replay) { $("menu").close(); replay = { ...m.replay, i: 0, odds: new Map() }; return show(replayView()); }
    table = m; received = performance.now();
    if (replay) { // keep watching, but don't let them miss their turn
      if (m.hand?.legal || m.hand?.mustDiscard) toast("It's your turn at the table");
      return;
    }
    fresh = changes(v, m);
    v = m;
    sounds();
    if (pre !== null && pre !== v.handNo) pre = null;
    if (pre !== null && v.hand.legal) { // check/fold was tapped before it was our turn
      pre = null;
      send({ type: "act", hand: v.handNo, step: v.hand.step, action: { type: v.hand.legal.at(-1).check ? "check" : "fold" } });
    }
    render();
    fresh = {}; // so redraws that aren't news don't replay animations
  };
  ws.onclose = () => {
    live = false;
    if (gone) return;
    if (v) render();
    setTimeout(connect, Math.min(8000, 400 * 2 ** retry++));
  };
}
/** Draw a view, animating only what differs from the last one. */
function show(next) { fresh = changes(v, next); v = next; render(); fresh = {}; }
/** A past hand, dressed up as a table so the normal drawing code can show it. */
function replayView() {
  const hand = replay.frames[replay.i];
  return { ...table, rabbit: null, canRabbit: false, hand, handNo: replay.no, phase: hand.result ? "between" : "hand", left: null, notes: [], chooser: null,
    seats: hand.players.map((p) => ({ id: p.id, name: p.name, stack: p.stack, online: true })) };
}
function replayBar() {
  const last = replay.frames.length - 1, go = (i) => { replay.i = i; show(replayView()); };
  const b = (text, i, off) => { const x = btn(text, () => go(i)); x.disabled = off; return x; };
  return el("div.actions", {},
    el("div.row", {}, b("Start", 0, replay.i === 0), b("Back", replay.i - 1, replay.i === 0), b("Next", replay.i + 1, replay.i === last), b("End", last, replay.i === last)),
    el("div.row", {}, btn("Back to the table", () => { replay = null; show(table); }, ".main")));
}
/** Win percentages, worked out in a background thread. Only hands that reached showdown are known, so only those count. */
let thinker;
const live_ = { no: -1, odds: new Map() }; // the same thing for the hand being played
/** Every hand still in is face up: an all-in, or an approved spectator watching. */
const allUp = (h) => (h.phase === "runout" || v.all) && (!h.ghost || h.ghost.cards)
  && h.players.every((p) => p.folded || (p.split ? p.split.every((s) => s.folded || s.cards) : p.cards));
function odds(p, k) {
  const f = replay ? replay.frames[replay.i] : v.hand, end = replay ? replay.frames.at(-1) : f;
  if (!f || f.result || f.phase === "pair" || (replay ? !end.result.showdown : v.phase !== "hand" || !allUp(f))) return null;
  if (!replay && live_.no !== v.handNo) { live_.no = v.handNo; live_.odds = new Map(); }
  const src = replay ?? live_, key = [f.boards.join("/"), f.players.map((q) => [q.discards.length, q.folded, q.split?.map((s) => s.folded)])].join("|");
  if (!src.odds.has(key)) {
    const who = [], hands = [], dead = [];
    end.players.forEach((e, i) => {
      const q = f.players[i];
      if (e.split) e.split.forEach((s, n) => s.cards && (s.folded ? dead.push(...s.cards) : (who.push(e.id + n), hands.push(s.cards))));
      else if (e.folded) dead.push(...(e.cards ?? []), ...e.discards);
      else { who.push(e.id); hands.push(q.cards); dead.push(...q.discards); }
    });
    if (end.ghost) { who.push("ghost"); hands.push(end.ghost.cards); }
    src.odds.set(key, {}); // asked for
    thinker ??= Object.assign(new Worker("/equity.js", { type: "module" }), { onmessage: ({ data }) => {
      const to = data.past ? replay : live_;
      if (to?.no !== data.no) return;
      to.odds.set(data.key, Object.fromEntries(data.who.map((w, i) => [w, data.share[i]])));
      render();
    } });
    thinker.postMessage({ no: src.no, past: !!replay, key, who, input: { hands, boards: f.boards, dead, omaha: f.game.startsWith("plo"), redRiver: f.game === "redriver" } });
  }
  const x = src.odds.get(key)[p.id + (k ?? "")];
  if (x === undefined) return null;
  const n = Math.round(x * 100);
  return el("span.odds", { title: "Average share of the pot" }, x > 0 && n === 0 ? "<1%" : x < 1 && n === 100 ? ">99%" : `${n}%`);
}
/** Sounds for whatever just changed. Runs after `fresh` is worked out. */
const soundOn = () => store("sound") !== "0";
for (const e of ["pointerdown", "keydown"]) addEventListener(e, () => soundOn() && unlock());
function sounds() {
  const h = v.hand;
  if (!h || !soundOn()) return;
  const dealt = fresh.hand ? 2 : fresh.cards?.length ?? 0;
  for (let i = 0; i < dealt; i++) play("card", i * 0.07);
  for (const p of h.players) if (fresh.acted?.has(p.id)) {
    const s = { fold: "fold", check: "check", call: "chips", bet: "raise", raise: "raise" }[p.did];
    if (s) play(s);
  }
  if (fresh.turn) play("turn", 0.25);
}
/** Board cards on screen: both boards, and any shown by rabbit hunting. */
const onBoard = (x) => [...new Set([...x.hand.boards.flat(), ...x.hand.community.filter((c) => c >= 0), ...(x.rabbit ?? [])])];
/** What is new since the last update. Only these things animate. */
function changes(old, now) {
  const a = old?.hand, b = now.hand;
  if (!old || !b) return {};
  const same = old.handNo === now.handNo, was = (id) => (same ? a.players.find((p) => p.id === id) : null);
  return {
    hand: !same, cards: onBoard(now).filter((c) => !same || !onBoard(old).includes(c)), pot: same && a.pot !== b.pot, result: !!b.result && !(same && a.result),
    acted: new Set(b.players.filter((p) => p.did && (p.did !== was(p.id)?.did || p.bet !== was(p.id)?.bet)).map((p) => p.id)),
    turn: !!b.legal && !(same && a.legal && a.step === b.step),
  };
}
let alive = true;
setInterval(() => { // notices dead connections, e.g. after a phone was locked
  if (ws?.readyState !== 1) return;
  if (!alive) { alive = true; return ws.close(); }
  alive = false; ws.send("ping");
}, 15000);

const RANKS = "23456789TJQKA", SUITS = ["c", "d", "h", "s"], GLYPH = ["♣", "♦", "♥", "♠"];
function card(c, props) {
  if (c === undefined || c < 0) return el("div.card.empty");
  if (c === null) return el("div.card.back");
  const r = RANKS[c >> 2];
  return el(`${props ? "button" : "div"}.card.${SUITS[c & 3]}`, { ...props, "aria-label": r + GLYPH[c & 3] }, el("span", {}, r === "T" ? "10" : r), el("span", {}, GLYPH[c & 3]));
}
const btn = (text, onclick, cls = "") => el("button" + cls, { onclick, type: "button" }, text);
const num = (n) => n.toLocaleString("en-US");
const inBB = () => store("bb") === "1";
/** A chip amount, in big blinds if this player prefers that. */
const amt = (n) => (inBB() ? `${num(Math.round((n / (v.hand?.bb ?? v.config.bb)) * 10) / 10)} BB` : num(n));
const signed = (n) => (n > 0 ? "+" : "") + num(n);
const clock = () => [el("div.clock"), el("div.secs")];
const DID = { fold: "Fold", check: "Check", call: "Call", bet: "Bet", raise: "Raise", "small blind": "SB", "big blind": "BB", straddle: "Straddle", ante: "Ante" };
const VERBS = { fold: "folds", check: "checks", call: "calls", raise: "bets", "small blind": "small blind", "big blind": "big blind", straddle: "straddles", ante: "antes" };
const nameOf = (id) => id === "ghost" ? "Ghost" : v.hand?.players.find((p) => p.id === id)?.name ?? v.seats.find((s) => s?.id === id)?.name ?? "?";

function boards(h) {
  const extra = v.rabbit ?? [], all = [...h.community, ...extra];
  const at = (i, from = all) => {
    const c = card(from[i]), k = fresh.cards?.indexOf(from[i]) ?? -1;
    if (extra.includes(from[i])) c.classList.add("rabbit");
    if (k >= 0) { c.classList.add("deal"); c.style.animationDelay = `${k * 70}ms`; }
    return c;
  };
  if (h.game === "plocross") {
    const place = (i, row, col) => { const c = at(i); c.style.gridArea = `${row} / ${col}`; return c; };
    return el("div.plus", {}, // turns on the left and top ends, rivers on the right and bottom ends
      [5, 0, 2, 1, 7].map((i, k) => place(i, 3, k + 1)), [6, 3, null, 4, 8].map((i, k) => i !== null && place(i, k + 1, 3)));
  }
  const rows = h.game === "plo2" ? [[0, 1, 2, 6, 8], [3, 4, 5, 7, 9]] : [[0, 1, 2, 3, 4]];
  if (h.twice) return h.boards.map((b) => el("div.cards", {}, [0, 1, 2, 3, 4].map((i) => at(i, b))));
  if (h.game === "redriver") { // cards shrink so every river stays on one line
    const n = Math.max(5, all.length), w = `min(54px, 100cqw / ${n} - 3px)`;
    return el("div.cards", {}, Array.from({ length: n }, (_, i) => {
      const c = at(i);
      Object.assign(c.style, { width: `calc(${w})`, height: `calc(1.37 * ${w})`, fontSize: `calc(.46 * ${w})` });
      return c;
    }));
  }
  return rows.map((r) => el("div.cards", {}, r.map((i) => at(i))));
}

function winnings(r) {
  const sum = new Map();
  if (!r) return sum;
  for (const p of r.pots) for (const w of p.wins) {
    const s = sum.get(w.id) ?? { n: 0, hands: new Set() };
    s.n += w.amount; if (w.hand) s.hands.add(w.hand);
    sum.set(w.id, s);
  }
  return sum;
}
function resultLines(h) {
  const r = h.result, sum = winnings(r);
  if (!r) return [];
  const out = [...sum].map(([id, s]) => `${nameOf(id)} wins ${amt(s.n)}${s.hands.size ? " with " + [...s.hands].join(" / ").toLowerCase() : ""}`);
  for (const w of r.ghostPaid) out.push(`${nameOf(w.id)} scoops the ghost's stack: ${amt(w.amount)}`);
  if (r.bounty) out.push(`${nameOf(r.bounty.winner)} collects the 2-7 bounty: ${amt(Object.values(r.bounty.each).reduce((a, b) => a + b, 0))}`);
  return out;
}

/** The small label under a player: their last action, or what they won. */
function status(p, h) {
  const won = winnings(h.result).get(p.id)?.n;
  if (won) return el(`div.did.up${fresh.result ? ".pop" : ""}`, {}, `+${amt(won)}`);
  if (h.result || !p.did) return null;
  return el(`div.did${fresh.acted?.has(p.id) ? ".pop" : ""}`, {}, DID[p.did], !["fold", "check"].includes(p.did) && p.bet > 0 && ` ${amt(p.bet)}${p.split?.filter((s) => !s.folded).length > 1 ? ` × ${p.split.filter((s) => !s.folded).length}` : ""}`);
}
const BOARD_NAMES = { plocross: ["Across", "Down"], plo2: ["Top", "Bottom"] };
// Two-board games drop the ranks for opponents, so a showdown fits on a phone.
const made = (list, h, short = false) => list.map((m, i) => el("div.made", {}, list.length > 1 && el("span.dim", {}, (h.twice ? ["1st", "2nd"] : BOARD_NAMES[h.game])[i] + ": "), short && list.length > 1 ? m.split(",")[0] : m));

const tossed = (p) => p.discards.length > 0 && el("div.tossed", {}, el("span", {}, "threw"), p.discards.map((c) => card(c)));

/** An opponent's separate hands in a split game. */
const splitRows = (p) => p.split && el("div.hands", {}, p.split.map((s, k) =>
  s.cards ? el(`div.hand${s.folded ? ".gone" : ""}`, {}, el("div.cards", {}, s.cards.map((c) => card(c))), el("span", {}, odds(p, k), " ", s.made?.split(",")[0]))
    : !s.folded && el("div.cards", {}, card(null), card(null))));

/** My separate hands. On my turn, tap one to fold it while playing the others. */
function myHands(p, h) {
  const live = p.split.flatMap((s, k) => (s.folded ? [] : [k])), choose = h.legal && live.length > 1;
  return el("div.mine", {}, p.split.map((s, k) => {
    const out = s.folded || (choose && !keep.has(k));
    const box = el(`${choose && !s.folded ? "button" : "div"}.pairbox${out ? ".gone" : ""}`, {}, el("div.cards", {}, s.cards.map((c) => card(c))),
      el("div", {}, s.folded ? "Folded" : out ? "Will fold" : [odds(p, k), " ", h.community.length ? s.made : ""]));
    if (choose && !s.folded) { box.setAttribute("aria-pressed", !out); box.onclick = () => { out ? keep.add(k) : keep.delete(k); render(); }; }
    return box;
  }));
}
/** Pairing: my cards in twos. Tap two cards to swap them. */
function pairer() {
  return el("div.mine", {}, Array.from({ length: pairing.length / 2 }, (_, k) => el("div.pairbox", {}, el("div.cards", {}, [2 * k, 2 * k + 1].map((i) =>
    card(pairing[i], { className: `card ${SUITS[pairing[i] & 3]}${pick === i ? " pick" : ""}`, onclick: () => {
      if (pick === null) pick = i;
      else { [pairing[pick], pairing[i]] = [pairing[i], pairing[pick]]; pick = null; }
      render();
    } }))))));
}

function seatBox(s, h) {
  const p = h?.players.find((q) => q.id === s.id), playing = p && (v.phase === "hand" || v.phase === "between" || v.phase === "idle");
  const inHand = v.phase === "hand" && p, won = playing && winnings(h.result).has(s.id);
  return el(`div.seat${inHand && p.folded ? ".fold" : ""}${s.out && !inHand ? ".away" : ""}${inHand && p.turn ? ".turn" : ""}${won ? ".won" : ""}`, {},
    el("div.name", { title: s.name }, playing && !p.split && odds(p), s.name),
    el("div", {}, amt(inHand ? p.stack : s.stack ?? 0), inHand && !p.folded && p.stack === 0 && el("span.tag", {}, "all in"), p?.button && el("span.tag", { title: "Dealer button" }, "D"), s.nit && el("span.tag", { title: "Still holds the nit button" }, "nit"), v.login && s.guest && el("span.tag", { title: "Not signed in, so this name isn't verified" }, "guest"),
      !s.online ? el("span.tag", {}, "offline") : s.out && el("span.tag", {}, "out")),
    playing && p.split ? splitRows(p) : playing && !(p.folded && !p.cards) ? el(`div.cards${p.count > 3 ? ".many" : ""}`, {}, p.cards ? p.cards.map((c) => card(c)) : Array.from({ length: p.count }, () => card(null))) : null,
    playing && tossed(p), playing && made(p.made, h, true), playing && status(p, h), inHand && p.turn && clock());
}

const mineSplit = (h) => h?.players.find((p) => p.id === v.me)?.split;

function actions(h, me) {
  const box = el("div.actions");
  if (v.phase === "choice" && v.chooser === v.me)
    return el("div.actions", {}, el("div", {}, "Dealer's choice: your pick"), Object.entries(GAMES).map(([k, n]) => btn(n, () => send({ type: "choose", game: k }))));
  if (me?.stack === 0) // null while they are in a hand
    return me.ask || me.add ? el("div.actions", {}, el("div.dim", {}, me.ask ? `Waiting for the host to approve ${num(me.ask)}` : `${num(me.add)} arrives next hand`), el("div.row", {}, btn("Change amount", openChips), me.ask > 0 && btn("Cancel", () => send({ type: "buy", amount: 0 }))))
      : el("div.actions", {}, el("div.row", {}, btn("Rebuy", openChips, ".main")));
  if (me?.out) return el("div.actions", {}, el("div.row", {}, btn("I'm back", () => send({ type: "sitOut", out: false }), ".main")));
  if (!me && v.all) return el("div.actions", {}, el("div.dim", {}, "You can see every hand, and everyone can see that you're watching."), el("div.row", {}, btn("Stop watching", () => send({ type: "watch", on: false }))));
  if (!me && v.login && isMember()) return el("div.actions", {}, el("div.row", {}, btn(`Sit down with ${num(v.config.buyIn)}`, () => send({ type: "sit" }), ".main")),
    el("div.row", {}, v.myWatch ? btn(v.myWatch === "next" ? "Watching all cards from the next hand (cancel)" : "Waiting for the host (cancel)", () => send({ type: "watch", on: false }))
      : btn("Ask to watch all cards", () => send({ type: "watch", on: true }))));
  if (!me) return el("div.actions", {}, el("div.row", {}, btn(`Sit down with ${num(v.config.buyIn)}`, () => send({ type: "sit" }), ".main")));
  if (!v.running && v.phase === "idle") return el("div.actions", {}, v.me === v.host ? el("div.row", {}, btn("Start game", () => send({ type: "run", on: true }), ".main")) : el("div.dim", {}, "Waiting for the host to start"));
  if (v.phase === "idle") { box.append(el("div.dim", {}, "Waiting for a second player")); return box; }
  if (v.canRabbit) box.append(el("div.row", {}, btn("Rabbit hunt: see what was coming", () => send({ type: "rabbit" }))));
  if (v.phase === "between" && h.result && h.players.some((p) => p.id === v.me) && !h.result.shown.includes(v.me)) {
    const nit = me.nit && winnings(h.result).has(v.me);
    box.append(el("div.row", {}, btn(nit ? "Show my hand to lose the nit button" : "Show my hand", () => send({ type: "show" }), nit ? ".main" : "")));
  }
  if (v.phase !== "hand") return box;
  const act = (action) => { send({ type: "act", hand: v.handNo, step: h.step, action }); };
  if (h.mustDiscard && h.phase === "twice")
    return el("div.actions", {}, el("div.dim", {}, "All in. Everyone has to agree to run it twice."), el("div.row", {},
      btn("Run it once", () => act({ type: "twice", yes: false })), btn("Run it twice", () => act({ type: "twice", yes: true }), ".main")));
  if (h.mustDiscard && h.phase === "pair")
    return el("div.actions", {}, el("div.dim", {}, "Tap two cards to swap them"), el("div.row", {},
      btn(`Play these ${pairing.length / 2} hands`, () => act({ type: "pair", hands: Array.from({ length: pairing.length / 2 }, (_, k) => pairing.slice(2 * k, 2 * k + 2)) }), ".main")));
  if (h.mustDiscard) {
    const d = btn(pick === null ? "Tap a card to throw away" : "Discard it", () => { act({ type: "discard", card: pick }); pick = null; }, ".main");
    d.disabled = pick === null;
    return el("div.actions", {}, el("div.row", {}, d));
  }
  const all = h.legal, kept = mineSplit(h) ? [...keep] : undefined, n = kept?.length ?? 1;
  const l = all && (all[n - 1] ?? { check: false, call: 0, raise: null }), every = !all || n === all.length;
  const mine = h.players.find((p) => p.id === v.me);
  if (!l) {
    if (h.phase === "bet" && mine && !mine.folded && mine.stack > 0) {
      const on = pre === v.handNo;
      const b = btn(on ? "Will check or fold (tap to cancel)" : "Check / fold when it's my turn", () => { pre = on ? null : v.handNo; render(); }, on ? ".armed" : "");
      b.setAttribute("aria-pressed", on);
      box.append(el("div.row", {}, b));
    }
    return box;
  }
  const main = el("div.row", {}, [btn(all.length > 1 ? "Fold all" : "Fold", () => act({ type: "fold" })), all.at(-1).check ? every && btn("Check", () => act({ type: "check" })) : n > 0 && btn(`Call ${amt(l.call)}${n > 1 ? ` × ${n}` : ""}`, () => act({ type: "call", keep: kept }), l.raise ? "" : ".main")].filter(Boolean));
  if (l.raise) {
    const { min, max } = l.raise, key = `${v.handNo}:${h.step}:${n}`;
    if (betKey !== key) { betKey = key; betTo = min; }
    const opening = !h.players.some((p) => p.bet > 0);
    const go = btn("", () => act({ type: "raise", to: betTo, keep: kept }), ".main"), unit = inBB() ? h.bb : 1; // the box is in whatever unit is on screen
    const range = el("input", { type: "range", min, max, "aria-label": "Bet size" }), box2 = el("input", { type: "number", inputMode: "decimal", step: "any", "aria-label": "Bet amount" });
    const set = (x, from) => {
      betTo = Math.max(min, Math.min(max, Math.round(x) || min));
      range.value = betTo; if (from !== box2) box2.value = Math.round((betTo / unit) * 100) / 100;
      go.textContent = betTo === mine.bet + Math.ceil(mine.stack / n) ? `All in ${amt(betTo)}${n > 1 ? ` × ${n}` : ""}` : `${opening ? "Bet" : "Raise to"} ${amt(betTo)}${n > 1 ? ` × ${n}` : ""}`;
    };
    range.oninput = () => set(+range.value); box2.oninput = () => set(box2.value * unit, box2); box2.onchange = () => set(betTo);
    const level = mine.bet + l.call, pot = (h.pot + l.call * n) / n; // a pot-sized raise is on top of the call, and is shared by the hands I'm playing
    main.append(go);
    box.append(el("div.row", {}, btn("½ pot", () => set(level + pot / 2)), btn("⅔ pot", () => set(level + pot * 2 / 3)), btn("Pot", () => set(level + pot)), btn("Max", () => set(max))),
      el("div.row", {}, el("div.grow", {}, range), box2));
    set(betTo);
  }
  box.append(main);
  return box;
}

/** During an all-in on two boards, say which one is being dealt. */
function runLine(h) {
  const k = h.boards.findIndex((b) => b.length < 5);
  return h.boards.length > 1 && k >= 0 ? `All in. ${k ? "Second" : "First"} board` : "All in";
}

function render() {
  const app = $("app"), me = v.seats.find((s) => s?.id === v.me), named = v.joined;
  if (!named) {
    const name = el("input", { value: store("name") ?? "", maxLength: 16, placeholder: "Your name", "aria-label": "Your name", autocomplete: "nickname" });
    if (app.querySelector("form")) return; // don't wipe what they're typing
    return app.replaceChildren(el("form.start", { onsubmit: (e) => { e.preventDefault(); store("name", name.value); send({ type: "name", name: name.value }); } },
      el("h1", {}, "Join the table"), name, el("button.main", {}, "Join as guest"), v.login && signIn(), el("div.dim", {}, "Play money only. Chips have no value.")));
  }
  const h = v.hand, mine = h?.players.find((p) => p.id === v.me), c = v.config;
  if (h?.phase === "pair" && h.mustDiscard) {
    if (!pairing || [...pairing].sort().join() !== [...mine.cards].sort().join()) { pairing = [...mine.cards].sort((a, b) => b - a); pick = null; }
  } else {
    pairing = null;
    if (!h?.mustDiscard || !mine?.cards?.includes(pick)) pick = null;
  }
  const turnKey = h?.legal && mine.split ? `${v.handNo}:${h.step}` : null; // each turn starts with every hand kept
  if (keep?.key !== turnKey) { keep = new Set(turnKey ? mine.split.flatMap((s, k) => (s.folded ? [] : [k])) : []); keep.key = turnKey; }
  const k = v.seats.findIndex((s) => s?.id === v.me), order = Array.from({ length: 9 }, (_, i) => v.seats[(k + 1 + i) % 9]).filter((s) => s && s.id !== v.me);
  const lines = v.phase === "choice" ? [`${nameOf(v.chooser)} is picking the game`]
    : h?.result ? [...resultLines(h), ...v.notes] : h?.phase === "twice" ? ["All in. Run it twice?"] : h?.phase === "pair" ? ["Everyone is pairing their cards"] : h?.phase === "runout" ? [runLine(h)] : (h?.last ?? []).map((l) => `${nameOf(l.id)} ${VERBS[l.type]}${l.amount ? " " + amt(l.amount) : ""}`);
  const title = replay ? `Replay: ${h.name}` : v.phase === "hand" || v.phase === "between" ? h.name + (h.bomb ? " bomb pot" : "") : c.game === "choice" ? "Dealer's choice" : GAMES[c.game];
  const inHand = mine && v.phase === "hand", won = mine && winnings(h.result).has(v.me);
  // Around the table clockwise from my left: up one side, across the top, down the other. I'm at the bottom.
  const foes = order.map((s) => seatBox(s, h));
  if (h?.ghost) foes.push(el(`div.seat${winnings(h.result).has("ghost") ? ".won" : ""}`, {}, el("div.name", {}, odds({ id: "ghost" }), "Ghost"), el("div", {}, amt(h.ghost.stack)), el(`div.cards${h.ghost.count > 3 ? ".many" : ""}`, {}, h.ghost.cards ? h.ghost.cards.map((x) => card(x)) : Array.from({ length: h.ghost.count }, () => card(null))), made(h.ghost.made, h, true), status({ id: "ghost" }, h)));
  const sides = [0, 0, 0, 1, 1, 2, 2, 2, 3, 3, 4][foes.length];
  document.title = !replay && inHand && mine.turn ? "Your turn" : "Poker";
  fill(app,
    el("header", {}, el("div", {}, title, el("span.dim", {}, ` ${num(c.sb)}/${num(c.bb)}${v.handNo ? ` · #${v.handNo}` : ""}${v.ranked && !replay ? " · ranked" : ""}${live ? "" : " · reconnecting"}`)), !replay && el("nav", {}, btn("Stats", openStats, ".text"), btn("You", () => open(drawYou), ".text"), btn("Table", () => open(drawTable), ".text"))),
    !replay && v.allCards.length > 0 && el("div.banner", {}, "Watching all cards: " + v.allCards.join(", ")),
    !replay && v.asked.map((a) => el("div.banner.ask", {}, el("span.grow", {}, `${a.name} wants to watch all cards`),
      btn("Allow", () => send({ type: "allow", id: a.id, yes: true })), btn("No", () => send({ type: "allow", id: a.id, yes: false })))),
    !replay && v.buys.map((b) => el("div.banner.ask", {}, el("span.grow", {}, `${b.name}${b.guest && v.login ? " (guest)" : ""} wants to ${b.first ? "sit down with" : "add"} ${num(b.amount)}`),
      btn("Approve", () => send({ type: "approveBuy", id: b.id, amount: b.amount, yes: true })), btn("No", () => send({ type: "approveBuy", id: b.id, amount: b.amount, yes: false })))),
    el("div.ring", {}, el("div.felt"), el("div.top", {}, foes.slice(sides, foes.length - sides)), el("div.side", {}, foes.slice(0, sides).reverse()),
      el(`div.board${h?.boards.length > 1 ? ".two" : ""}`, {}, h && el(`div.pot${fresh.pot ? ".pop" : ""}`, {}, amt(h.pot)), h && boards(h), el("div.lines", {}, lines.map((x) => el("div", {}, x)), replay && !h.result && replay.frames.at(-1).result.showdown && h.phase !== "pair" &&
        el("div.dim.small", {}, `% is among hands that reached showdown${h.game.startsWith("pine") && h.players.some((p) => p.cards?.length > 2) ? ", approximate until the last discard" : ""}`))),
      el("div.side", {}, foes.slice(foes.length - sides))),
    me && el(`div.me${inHand && mine.turn ? ".turn" : ""}${fresh.turn ? ".call" : ""}${won ? ".won" : ""}`, {}, el("div.row", {},
      el("div.grow", {}, el("div.name", {}, mine && !mine.split && odds(mine), me.name), el("div", {}, amt(inHand ? mine.stack : me.stack ?? 0), inHand && !mine.folded && mine.stack === 0 && el("span.tag", {}, "all in"), mine?.button && el("span.tag", {}, "D"), me.nit && el("span.tag", {}, "nit")),
        mine && status(mine, h)),
      mine?.cards && !pairing && el(`div.cards${fresh.hand ? ".deal" : ""}`, { style: { opacity: mine.folded ? .4 : 1 } }, mine.cards.map((x) => h.mustDiscard ? card(x, { onclick: () => { pick = x; render(); }, className: `card ${SUITS[x & 3]}${pick === x ? " pick" : ""}` }) : card(x)))),
      pairing && pairer(), mine?.split && myHands(mine, h), mine && tossed(mine), mine && made(mine.made, h),
      inHand && mine.turn && clock()),
    replay ? replayBar() : actions(h, me));
  if ($("menu").open && livePage && !$("menu").contains(document.activeElement?.closest("input,select"))) livePage();
}

// ---- The three pages behind the header: Stats, You and Table ----
let livePage = null; // redrawn whenever the table changes; other pages stay as they are
function open(draw) { livePage = draw; draw(); if (!$("menu").open) $("menu").showModal(); }
function page(title, ...kids) {
  fill($("menu"), el("div.row", {}, el("strong.grow", {}, title), btn("Close", () => $("menu").close(), ".text")), ...kids);
}
const tabs = (...list) => el("div.row.tabs", {}, list.map(([text, on, go]) => { const b = btn(text, go, on ? ".grow.armed" : ".grow"); b.setAttribute("aria-pressed", on); return b; }));

let statTab = "stats";
const statTabs = (now) => { statTab = now; return tabs(["Stats", now === "stats", () => toTab("stats")], ["Ledger", now === "ledger", () => toTab("ledger")], ["Past hands", now === "hands", () => toTab("hands")]); };
function toTab(name) {
  livePage = name === "ledger" ? drawLedger : null;
  if (name === "ledger") drawLedger(); else send({ type: name });
}
function openStats() { page("Stats"); if (!$("menu").open) $("menu").showModal(); toTab(statTab); }
function drawLedger() {
  page("Stats", statTabs("ledger"),
    el("table", {}, el("tr", {}, ["Player", "Bought", "Stack", "Net"].map((x) => el("th.dim", {}, x))),
      v.ledger.rows.map((r) => el("tr", {}, el("td", {}, r.name), el("td", {}, num(r.bought)), el("td", {}, num(r.stack)), el("td" + (r.net > 0 ? ".up" : ""), {}, signed(r.net)))),
      v.ledger.ghost > 0 && el("tr", {}, el("td", {}, "Ghost"), el("td"), el("td", {}, num(v.ledger.ghost)), el("td", {}, signed(v.ledger.ghost)))));
}
function drawHands(hands) {
  page("Stats", statTabs("hands"), el("p.dim", {}, (v.practice ? "Kept until you close the page." : "Kept for 24 hours.") + " You see your own cards and any that were shown."),
    el("div.stack", {}, hands.map((x) => el("button.past", { type: "button", onclick: () => send({ type: "replay", no: x.no }) },
      el("div", {}, `#${x.no} ${GAMES[x.game]}`, el("div.dim", {}, x.won.map((w) => `${w.name} won ${num(w.n)}`).join(", "))),
      x.net !== null && el(x.net > 0 ? "div.up" : "div", {}, signed(x.net))))),
    !hands.length && el("p", {}, "No hands yet."));
}
const isMember = () => v.me?.startsWith("d-");
const signIn = () => el("a.button", { href: `/api/auth/login?to=/t/${tableId}` }, "Sign in with Discord");
let statGame = "all";
function drawStats(stats, lifetime = false) {
  const played = Object.keys(GAMES).filter((g) => stats.some((s) => s.games[g]));
  if (!played.includes(statGame)) statGame = "all";
  const sel = el("select", { "aria-label": "Game", onchange: () => { statGame = sel.value; drawStats(stats, lifetime); } }, el("option", { value: "all" }, "All games"), played.map((g) => el("option", { value: g }, GAMES[g])));
  sel.value = statGame;
  const rows = stats.map(({ name, games }) => {
    const t = { name };
    for (const [g, s] of Object.entries(games)) if (statGame === "all" || g === statGame) for (const k in s) t[k] = (t[k] ?? 0) + s[k];
    return t;
  }).filter((t) => t.hands).sort((a, b) => (b.bb ?? 0) - (a.bb ?? 0));
  const scope = v.login && isMember() && el("select", { "aria-label": "Which hands", onchange: () => send({ type: "stats", lifetime: scope.value === "life" }) }, el("option", { value: "table" }, "This table"), el("option", { value: "life" }, "Lifetime"));
  if (scope) scope.value = lifetime ? "life" : "table";
  page("Stats", statTabs("stats"), el("div.row", {}, scope, sel),
    rows.length ? el("table", {}, el("tr", {}, ["Player", "Hands", "VPIP", "PFR", "AF", "Net BB"].map((x) => el("th.dim", {}, x))),
      rows.map((t) => el("tr", {}, el("td", {}, btn(t.name, () => drawPlayer(t, () => drawStats(stats, lifetime)), ".link")), el("td", {}, num(t.hands)), el("td", {}, pct(t.vpip, t.pre)), el("td", {}, pct(t.pfr, t.pre)), el("td", {}, factor(t)),
        el("td" + (t.bb > 0 ? ".up" : ""), {}, signed(round(t.bb)))))) : el("p", {}, "No hands yet."),
    rows.length > 0 && el("p.dim", {}, "Tap a player for everything else."),
    lifetime && el("p.dim", {}, "Only hands dealt while ranked play is on count here, for people signed in."),
    v.login && !isMember() && el("div.stack", {}, el("div.dim", {}, "Sign in to keep lifetime stats across tables."), signIn()),
    lifetime && v.owner && btn("Clear all lifetime stats", () => confirm("Erase everyone's lifetime stats? This can't be undone.") && send({ type: "clearLifetime" })));
}
const round = (x = 0) => Math.round(x * 10) / 10;
const pct = (a = 0, b = 0) => (b ? Math.round((100 * a) / b) + "%" : "–");
const factor = (t) => (t.calls ? round((t.agg ?? 0) / t.calls).toFixed(1) : t.agg ? "∞" : "–");
// name, times it happened, chances, what it means, usual range for hold'em
const DETAILS = [
  ["VPIP", "vpip", "pre", "Put chips in by choice before the flop", "15 to 20% full ring, 20 to 27% six-handed"],
  ["PFR", "pfr", "pre", "Raised before the flop", "a few points below VPIP"],
  ["3-bet", "threeBet", "threeBetCan", "Re-raised the first raise", "3 to 6% full ring"],
  ["Steal", "steal", "stealCan", "Raised first in from the cutoff, button or small blind"],
  ["Fold to steal", "foldSteal", "foldStealCan", "Folded a blind to a steal"],
  ["Flop c-bet", "cbet", "cbetCan", "Bet the flop after raising last before it", "50 to 75%"],
  ["Turn c-bet", "turnCbet", "turnCbetCan", "Bet again after a flop c-bet"],
  ["River c-bet", "riverCbet", "riverCbetCan", "Bet a third time"],
  ["Fold to c-bet", "foldCbet", "foldCbetCan", "Folded to a flop c-bet", "45 to 65%"],
  ["WTSD", "flopShowdowns", "flops", "Reached showdown after seeing the flop", "20 to 28%"],
  ["Won at showdown", "showdownsWon", "showdowns", "Won a pot when they got there"],
];
function drawPlayer(t, back) {
  const line = (name, value, count, about, usual) => el("tr", {}, el("td", {}, name, el("div.dim.small", {}, about + (usual && statGame === "holdem" ? `. Usually ${usual}` : ""))), el("td", {}, value, el("div.dim.small", {}, count)));
  const acts = (t.agg ?? 0) + (t.calls ?? 0) + (t.folds ?? 0);
  page(t.name, el("div.row", {}, btn("All players", back, ".text")),
    el("table.detail", {},
      line("Win rate", `${signed(round((t.bb ?? 0) / t.hands * 100))} BB/100`, `${num(t.hands)} hands`, "Average big blinds won per 100 hands"),
      DETAILS.map(([name, a, b, about, usual]) => line(name, pct(t[a], t[b]), `${num(t[a] ?? 0)} of ${num(t[b] ?? 0)}`, about, usual)),
      line("AF", factor(t), `${num(t.agg ?? 0)} to ${num(t.calls ?? 0)}`, "Bets and raises per call, after the flop", "1.7 to 3.5"),
      line("AFq", pct(t.agg, acts), `${num(t.agg ?? 0)} of ${num(acts)}`, "Share of bets, raises, calls and folds that were bets or raises")),
    el("p.dim", {}, "Small counts swing a lot, so don't read much into a stat until it has plenty of chances behind it. Bomb pots have no preflop betting, so they only count toward the postflop stats that don't depend on it."));
}

function drawYou() {
  const me = v.seats.find((s) => s?.id === v.me), sw = (label, on, set) => el("label.f", {}, label, el("input", { type: "checkbox", checked: on, onchange: (e) => set(e.target.checked) }));
  page("You", el("p.dim", {}, "Only changes things for you."), el("div.stack", {},
    sw("Show amounts in big blinds", inBB(), (on) => { store("bb", on ? "1" : "0"); render(); }),
    sw("Sounds", soundOn(), (on) => { store("sound", on ? "1" : "0"); if (on) { unlock(); setTimeout(() => play("card"), 100); } }),
    me && v.config.straddle && sw("Straddle when under the gun", me.straddle, (on) => send({ type: "straddle", on })),
    v.login && (isMember() ? el("div.row", {}, el("span.dim.grow", {}, "Signed in with Discord"), btn("Sign out", async () => { await fetch("/api/auth/logout", { method: "POST" }); location.reload(); }, ".text")) : signIn())));
}

/** Adding chips: pick an amount, up to the table's buy-in. */
function openChips() {
  const me = v.seats.find((s) => s?.id === v.me), host = v.me === v.host, max = me.room;
  if (!max) return toast("You already have the full buy-in");
  const box = el("input", { type: "number", inputMode: "numeric", min: 1, max, value: max, "aria-label": "Chips to add" }), range = el("input", { type: "range", min: 1, max, value: max, "aria-label": "Chips to add" });
  const go = btn("", () => { send({ type: "buy", amount: n }); $("menu").close(); }, ".main");
  let n;
  const set = (x, from) => { n = Math.max(1, Math.min(max, Math.round(x) || 1)); range.value = n; if (from !== box) box.value = n; go.textContent = host ? `Add ${num(n)}` : `Ask the host for ${num(n)}`; };
  range.oninput = () => set(+range.value); box.oninput = () => set(+box.value, box); box.onchange = () => set(n);
  set(max);
  open(() => page("Add chips", el("p.dim", {}, `Up to ${num(max)}, which brings you to the full buy-in. Chips arrive between hands.`), el("div.stack", {}, el("div.row", {}, el("div.grow", {}, range), box), go)));
  livePage = null; // keep what they are typing
}

const openGroups = new Set(["Game"]);
/** The rules in play, for everyone who can't change them. */
function rules(c) {
  return [c.game === "choice" ? "Dealer's choice" : GAMES[c.game], `Blinds ${num(c.sb)}/${num(c.bb)}, buy-in ${num(c.buyIn)}`, `${c.seconds} seconds to act${c.bank ? `, ${c.bank} in the time bank` : ""}`,
    c.bomb && `Bomb pot every hand, ante ${num(c.ante)}`, c.straddle && "Straddles allowed", c.twice && "Run it twice offered", c.rabbit && "Rabbit hunting allowed", c.ghost && "Ghost is playing",
    c.bounty > 0 && `2-7 bounty: ${num(c.bounty)} each`, c.nit > 0 && `Nit game: ${num(c.nit)} each`, c.members && "Discord sign-in needed to sit"].filter(Boolean);
}
function drawTable() {
  const me = v.seats.find((s) => s?.id === v.me), c = v.config, host = v.me === v.host, close = (msg) => () => { send(msg); $("menu").close(); };
  const field = (label, key, type = "number") => {
    const i = el("input", { type });
    type === "checkbox" ? (i.checked = c[key]) : (i.value = c[key], i.inputMode = "numeric");
    i.onchange = () => send({ type: "config", config: { [key]: type === "checkbox" ? i.checked : Number(i.value) } });
    return el("label.f", {}, label, i);
  };
  const group = (name, ...kids) => el("details", { open: openGroups.has(name), ontoggle: (e) => (e.target.open ? openGroups.add(name) : openGroups.delete(name)) }, el("summary", {}, name), el("div.stack", {}, kids));
  const sel = el("select", { onchange: () => send({ type: "config", config: { game: sel.value } }) }, [...Object.entries(GAMES), ["choice", "Dealer's choice"]].map(([k, n]) => el("option", { value: k }, n)));
  sel.value = c.game;
  if (v.practice) return page("Practice", el("div.stack.tabs", {},
    el("p.dim", {}, "Everyone else is a bot. Each one keeps the same style all session, and you find out what it was when you finish."),
    btn(v.running ? "Pause after this hand" : "Keep playing", close({ type: "run", on: !v.running })), btn("Add chips", openChips),
    btn("Finish and see who was who", () => send({ type: "finish" }), ".main")));
  const hostOnline = v.seats.some((s) => s?.id === v.host && s.online);
  page("Table",
    el("div.stack.tabs", {},
      host && btn(v.running ? "Pause after this hand" : "Start game", close({ type: "run", on: !v.running }), v.running ? "" : ".main"),
      btn("Copy invite link", async () => { try { await navigator.clipboard.writeText(location.href); toast("Link copied"); } catch { toast("Copy it from the address bar"); } }),
      me && el("div.row", {}, btn("Add chips", openChips, ".grow"), btn(me.out ? "I'm back" : "Sit out", close({ type: "sitOut", out: !me.out }), ".grow"), btn("Leave seat", close({ type: "leave" }), ".grow")),
      !host && !hostOnline && btn("Host is gone, take over", close({ type: "takeHost" })),
      v.login && (v.owner ? el("label.f", {}, "Ranked: count hands for lifetime stats", el("input", { type: "checkbox", checked: v.ranked, onchange: (e) => send({ type: "ranked", on: e.target.checked }) }))
        : el("div.dim", {}, v.ranked ? "Ranked: hands count for lifetime stats" : "Casual: hands don't count for lifetime stats")),
      v.approved.map((a) => el("div.row", {}, el("span.grow", {}, `${a.name} can watch all cards`), btn("Remove", () => send({ type: "allow", id: a.id, yes: false }), ".text")))),
    v.watching.length ? el("p.dim", {}, "Watching: " + v.watching.join(", ")) : null,
    host ? [el("p.dim", {}, "Your settings as host. Changes start with the next hand."),
      group("Game", el("label.f", {}, "Game", sel), field("Bomb pot every hand", "bomb", "checkbox"), field("Bomb pot ante", "ante"), field("Ghost (not in pineapple or split)", "ghost", "checkbox")),
      group("Stakes", field("Small blind", "sb"), field("Big blind", "bb"), field("Buy-in, also the most you can rebuy to", "buyIn")),
      group("Timing", field("Seconds to act", "seconds"), field("Time bank, extra seconds each", "bank"), field("Seconds to view a showdown", "pause")),
      group("Extras", field("Allow straddles", "straddle", "checkbox"), field("Offer run it twice", "twice", "checkbox"), field("Allow rabbit hunting", "rabbit", "checkbox"), field("2-7 bounty, 0 is off", "bounty"), field("Nit game payment, 0 is off", "nit"),
        v.login && field("Only Discord sign-ins can sit", "members", "checkbox"))]
      : [el("h2", {}, "Rules, set by the host"), el("ul", {}, rules(c).map((x) => el("li", {}, x)))]);
}

/** The end of a practice session: what each bot was really doing. */
function drawReveal(bots) {
  gone = true;
  if ($("menu").open) $("menu").close();
  const net = (name) => v.ledger.rows.find((r) => r.name === name)?.net ?? 0;
  fill($("app"), el("div.start", {}, el("h1", {}, "Who was who"), el("div", {}, `You finished ${signed(net("You"))} over ${num(v.handNo)} hands.`),
    bots.map((b) => el("div", {}, el("div.row", {}, el("strong.grow", {}, `${b.name}: ${b.label}${b.left ? " (busted)" : ""}`), el("span", {}, signed(net(b.name)))), el("div.dim", {}, b.about))),
    btn("New table", () => location.reload(), ".main"), el("a.button", { href: "/" }, "Home")));
}

function animate() {
  if (v?.left != null) {
    const ms = Math.max(0, v.left - (performance.now() - received)), full = (v.banking ? v.config.bank : v.hand?.phase === "twice" ? Math.min(12, v.config.seconds) : v.config.seconds) * 1000;
    for (const c of document.querySelectorAll(".clock")) c.style.width = `${Math.min(1, ms / full) * 100}%`;
    for (const c of document.querySelectorAll(".secs")) c.textContent = (v.banking ? "bank " : "") + Math.ceil(ms / 1000);
  }
  requestAnimationFrame(animate);
}

if (new URLSearchParams(location.search).get("login") === "failed") { toast("Discord sign-in didn't work. Try again."); history.replaceState(null, "", location.pathname); }
if (tableId || Practice) { connect(); animate(); }
else home();
async function home() {
  const me = await fetch("/api/me").then((r) => r.json()).catch(() => ({ login: false }));
  const make = btn("New table", async () => {
    const r = await fetch("/api/new", { method: "POST" });
    if (r.ok) location.href = "/t/" + (await r.json()).id; else toast(r.status === 401 ? "Sign in with Discord first" : "Couldn't create a table");
  }, ".main");
  fill($("app"), el("div.start", {}, el("h1", {}, "Poker with friends"),
    me.login && !me.name ? [el("a.button", { href: "/api/auth/login" }, "Sign in with Discord to make a table"), el("div.dim", {}, "Joining a friend? Open the link they sent you. No sign-in needed.")] : make,
    el("a.button", { href: "/practice" }, "Practice 1/2 against bots"),
    me.name && el("div.dim", {}, `Signed in as ${me.name}`), el("div.dim", {}, "Play money only. Chips have no value.")));
}
