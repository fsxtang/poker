// Small table sounds, made on the spot, so there are no audio files to load.
const noise = (ctx, len) => {
  const b = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * len), ctx.sampleRate), d = b.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return Object.assign(ctx.createBufferSource(), { buffer: b });
};
function shape(ctx, out, src, at, len, peak, attack = 0.005) { // quick rise, smooth fall
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(peak, at + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, at + len);
  src.connect(g).connect(out);
  src.start(at); src.stop(at + len);
}
function swish(ctx, out, at, len, from, to, peak) { // filtered noise sliding from one pitch to another
  const src = noise(ctx, len), f = Object.assign(ctx.createBiquadFilter(), { type: "bandpass" });
  f.Q.value = 0.9;
  f.frequency.setValueAtTime(from, at);
  f.frequency.exponentialRampToValueAtTime(to, at + len);
  src.connect(f);
  shape(ctx, out, { connect: (g) => f.connect(g), start: (t) => src.start(t), stop: (t) => src.stop(t) }, at, len, peak, len * 0.3);
}
function tone(ctx, out, at, len, hz, peak, type = "sine") {
  const o = Object.assign(ctx.createOscillator(), { type });
  o.frequency.value = hz;
  shape(ctx, out, o, at, len, peak);
}
const chip = (ctx, out, at) => { tone(ctx, out, at, 0.05, 3100, 0.15, "triangle"); tone(ctx, out, at + 0.004, 0.035, 4700, 0.08); };

export const SOUNDS = {
  card: (c, o, t) => swish(c, o, t, 0.1, 900, 4200, 0.5),
  chips: (c, o, t) => { chip(c, o, t); chip(c, o, t + 0.055); },
  raise: (c, o, t) => [0, 0.05, 0.095, 0.15].forEach((d) => chip(c, o, t + d)),
  check: (c, o, t) => { tone(c, o, t, 0.06, 340, 0.4, "triangle"); tone(c, o, t + 0.11, 0.06, 310, 0.32, "triangle"); },
  fold: (c, o, t) => swish(c, o, t, 0.2, 1500, 350, 0.3),
  turn: (c, o, t) => { tone(c, o, t, 0.2, 660, 0.14); tone(c, o, t + 0.12, 0.3, 880, 0.14); },
};

let ctx;
/** Browsers only allow sound after a tap or key press on the page. */
export function unlock() {
  const Ctx = window.AudioContext ?? window.webkitAudioContext;
  if (!Ctx) return;
  ctx ??= new Ctx();
  if (ctx.state === "suspended") ctx.resume();
}
export function play(name, delay = 0) {
  if (ctx?.state === "running") SOUNDS[name](ctx, ctx.destination, ctx.currentTime + 0.01 + delay);
}
