
(() => {
'use strict';
const TAU = Math.PI * 2;
const RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
const COL = { ink:'#0d1311', ink2:'#3a4540', ink3:'#66736c', acc:'#0ea5c6', a5:'#0a87a4', a6:'#0b6a80', no:'#d9442f', g0:'rgba(247,249,246,.94)' };
const F_MONO = '500 11.5px "Geist Mono", ui-monospace, monospace';
const F_BODY = '400 12.5px Figtree, ui-sans-serif, sans-serif';
const F_SEC = '500 10.5px "Geist Mono", ui-monospace, monospace';

/* ---- the event config (facts pack): Nordlys Arena, 12 sections, 3,412 seats ---- */
const SECTIONS = [
  { id:'H2', name:'Home end · right',      zone:'home',     rule:'Home-country (DK) residents only', rows:12, seats:24, face:24.5, a0:0.00, a1:0.06 },
  { id:'S1', name:'East side · corner',    zone:'side',     rule:'Verified fans',                    rows:14, seats:22, face:39.5, a0:0.07, a1:0.16 },
  { id:'S2', name:'East side · centre',    zone:'side',     rule:'Verified fans',                    rows:14, seats:26, face:49.5, a0:0.17, a1:0.33 },
  { id:'S3', name:'East side · corner',    zone:'side',     rule:'Verified fans',                    rows:14, seats:22, face:39.5, a0:0.34, a1:0.43 },
  { id:'A1', name:'Away end · left',       zone:'away',     rule:'Verified fans',                    rows:12, seats:24, face:24.5, a0:0.44, a1:0.50 },
  { id:'A2', name:'Away end · right',      zone:'away',     rule:'Verified fans',                    rows:12, seats:24, face:24.5, a0:0.50, a1:0.56 },
  { id:'S4', name:'West side · corner',    zone:'side',     rule:'Verified fans',                    rows:14, seats:22, face:39.5, a0:0.57, a1:0.66 },
  { id:'S5', name:'West side · centre',    zone:'side',     rule:'Verified fans',                    rows:14, seats:26, face:49.5, a0:0.67, a1:0.75 },
  { id:'L1', name:'Blue Line Lounge (18+)',zone:'lounge18', rule:'18+ only (bar)',                   rows:4,  seats:20, face:59.5, a0:0.76, a1:0.80 },
  { id:'F1', name:'Family block',          zone:'family',   rule:'Verified fans',                    rows:10, seats:22, face:19.5, a0:0.81, a1:0.86 },
  { id:'S6', name:'West side · corner',    zone:'side',     rule:'Verified fans',                    rows:14, seats:22, face:39.5, a0:0.87, a1:0.93 },
  { id:'H1', name:'Home end · left',       zone:'home',     rule:'Home-country (DK) residents only', rows:12, seats:24, face:24.5, a0:0.94, a1:1.00 },
];
const WHY = {
  NO_HUMAN:'no verified human behind the agent',
  COPIED:'credential was issued to another agent',
  REVOKED:'agent revoked in the registry',
  CAP:'over 4 tickets for this fan',
  RESIDENCY:'home end is reserved for home-country residents',
  AGE:'the lounge serves alcohol: 18+ only',
};
const fmt = n => (Math.round(n * 10) / 10).toString();
const nf = n => n.toLocaleString('en-US');

const seats = [];
SECTIONS.forEach((sec, si) => {
  sec.start = seats.length;
  for (let r = 0; r < sec.rows; r++) for (let j = 0; j < sec.seats; j++) seats.push({ si, r, j });
  sec.end = seats.length;
});
const N = seats.length; // 3412
const idx = (id, row, num) => { const sec = SECTIONS.find(s => s.id === id); return sec.start + (row - 1) * sec.seats + (num - 1); };
const label = i => { const s = seats[i]; return `${SECTIONS[s.si].id}·${s.r + 1}·${s.j + 1}`; };
const secIx = id => SECTIONS.findIndex(s => s.id === id);

/* ---- geometry: plan view, rink half-width = 1 unit ---- */
const RL = 2, RW = 1, GAP = .085, PITCH = .025, NEXP = 5;
const K_OUT = GAP + 13 * PITCH + .045;
const X = new Float32Array(N), Y = new Float32Array(N), NX = new Float32Array(N), NY = new Float32Array(N), TH = new Float32Array(N);

const hero = document.getElementById('hero');
const cv = document.getElementById('house');
const ctx = cv.getContext('2d');
const rinkCv = document.createElement('canvas');
const rk = rinkCv.getContext('2d');
const claimEl = document.getElementById('claim');
const card = document.getElementById('card');
const soldEl = document.getElementById('sold'), refEl = document.getElementById('ref'), phEl = document.getElementById('phase');

let W = 0, H = 0, DPR = 1, cx = 0, cy = 0, s = 100, portrait = false, base = Math.PI, claimR = null, navB = 72;

function sup(th, k) {
  // a point on the inner seat ring, pushed out along the true normal: rows stay parallel, aisles stay square
  const c = Math.cos(th), sn = Math.sin(th);
  const A = (portrait ? RW : RL) + GAP, B = (portrait ? RL : RW) + GAP;
  const r = 1 / Math.pow(Math.pow(Math.abs(c) / A, NEXP) + Math.pow(Math.abs(sn) / B, NEXP), 1 / NEXP);
  const x = c * r, y = sn * r;
  let gx = Math.sign(x) * Math.pow(Math.abs(x), NEXP - 1) / Math.pow(A, NEXP), gy = Math.sign(y) * Math.pow(Math.abs(y), NEXP - 1) / Math.pow(B, NEXP);
  const gl = Math.hypot(gx, gy) || 1; gx /= gl; gy /= gl;
  const d = k - GAP;
  return [cx + (x + gx * d) * s, cy + (y + gy * d) * s, gx, gy];
}
const arcTh = a => base + a * TAU;
const secMid = si => (SECTIONS[si].a0 + SECTIONS[si].a1) / 2;

function layout() {
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  portrait = innerWidth < 760;
  base = portrait ? -Math.PI / 2 : Math.PI;
  W = hero.clientWidth;
  if (portrait) {
    s = Math.min((W - 40) / (2 * (RW + K_OUT + .1)), 150);
    H = Math.round(2 * (RL + K_OUT + .1) * s + 40);
    cv.style.height = H + 'px';
    cx = W / 2; cy = H / 2 - 6; claimR = null;
  } else {
    cv.style.height = '';
    H = hero.clientHeight;
    const hr = hero.getBoundingClientRect(), r = claimEl.getBoundingClientRect();
    claimR = { x: r.left - hr.left, y: r.top - hr.top, w: r.width, h: r.height };
    cx = W / 2; cy = claimR.y + claimR.h / 2;
    const Ao = RL + K_OUT + .01, Bo = RW + K_OUT + .01;
    s = Math.min((W - 56) / (2 * Ao), (cy - navB - 22) / Bo, (H - cy - 34) / Bo);
  }
  cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR);
  rinkCv.width = cv.width; rinkCv.height = cv.height;
  for (const sec of SECTIONS) {
    const span = sec.a1 - sec.a0, ins = Math.min(.0042, span * .08);
    for (let i = sec.start; i < sec.end; i++) {
      const st = seats[i];
      const a = sec.a0 + ins + (st.j + .5) / sec.seats * (span - 2 * ins);
      const p = sup(arcTh(a), GAP + st.r * PITCH);
      X[i] = p[0]; Y[i] = p[1]; NX[i] = p[2]; NY[i] = p[3]; TH[i] = arcTh(a);
    }
  }
  drawRink();
}

function drawRink() {
  rk.setTransform(DPR, 0, 0, DPR, 0, 0);
  rk.clearRect(0, 0, W, H);
  const P = (u, v) => portrait ? [cx + v * s, cy + u * s] : [cx + u * s, cy + v * s];
  const line = (u0, v0, u1, v1) => { const a = P(u0, v0), b = P(u1, v1); rk.beginPath(); rk.moveTo(a[0], a[1]); rk.lineTo(b[0], b[1]); rk.stroke(); };
  const circ = (u0, v0, r, a0 = 0, a1 = TAU) => { rk.beginPath(); for (let k = 0; k <= 64; k++) { const a = a0 + (a1 - a0) * k / 64, p = P(u0 + r * Math.cos(a), v0 + r * Math.sin(a)); k ? rk.lineTo(p[0], p[1]) : rk.moveTo(p[0], p[1]); } rk.stroke(); };
  const spot = (u, v, r) => { const p = P(u, v); rk.beginPath(); rk.arc(p[0], p[1], r, 0, TAU); rk.fill(); };
  rk.lineWidth = 1;
  // boards
  const tl = P(-RL, -RW), br = P(RL, RW);
  rk.strokeStyle = 'rgba(13,19,17,.26)';
  rk.beginPath(); rk.roundRect(Math.min(tl[0], br[0]) + .5, Math.min(tl[1], br[1]) + .5, Math.abs(br[0] - tl[0]), Math.abs(br[1] - tl[1]), .567 * s); rk.stroke();
  // lines
  rk.strokeStyle = 'rgba(13,19,17,.12)';
  line(0, -RW, 0, RW);
  line(-1.733, -.914, -1.733, .914); line(1.733, -.914, 1.733, .914);
  circ(0, 0, .3);
  for (const u of [-1.333, 1.333]) for (const v of [-.467, .467]) circ(u, v, .3);
  circ(-1.733, 0, .12, -Math.PI / 2, Math.PI / 2); circ(1.733, 0, .12, Math.PI / 2, Math.PI * 1.5);
  rk.fillStyle = 'rgba(13,19,17,.2)';
  spot(0, 0, 1.8);
  for (const u of [-1.333, 1.333, -.41, .41]) for (const v of [-.467, .467]) spot(u, v, 1.5);
  rk.strokeStyle = 'rgba(14,165,198,.5)'; rk.lineWidth = 1.25;
  line(-.508, -RW, -.508, RW); line(.508, -RW, .508, RW);
  // quiet the ice under the claim
  if (claimR) {
    rk.save();
    rk.globalCompositeOperation = 'destination-out';
    rk.translate(claimR.x + claimR.w / 2, claimR.y + claimR.h / 2);
    rk.scale(claimR.w / 2 + 70, claimR.h / 2 + 34);
    const g = rk.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, 'rgba(0,0,0,.94)'); g.addColorStop(.7, 'rgba(0,0,0,.86)'); g.addColorStop(1, 'rgba(0,0,0,0)');
    rk.fillStyle = g; rk.beginPath(); rk.arc(0, 0, 1, 0, TAU); rk.fill();
    rk.restore();
  }
  // outer hairline of the bowl
  rk.lineWidth = 1; rk.strokeStyle = 'rgba(13,19,17,.13)';
  rk.beginPath();
  for (let k = 0; k <= 360; k++) { const p = sup(k / 360 * TAU, K_OUT); k ? rk.lineTo(p[0], p[1]) : rk.moveTo(p[0], p[1]); }
  rk.closePath(); rk.stroke();
  // section ids, just outside the bowl
  rk.font = F_SEC; rk.fillStyle = 'rgba(102,115,108,.85)'; rk.textAlign = 'center'; rk.textBaseline = 'middle';
  SECTIONS.forEach((sec, si) => {
    const p = sup(arcTh(secMid(si)), K_OUT + .075);
    rk.fillText(sec.id, p[0], p[1]);
  });
}

/* ---- the replay: one seeded on-sale, real testnet events woven in ---- */
const LOOP = 76, OPEN = 3, SOLD_BY = 58, TARGET = .8, DOORS = 61, DOORS_END = 69, FADE = 72.5;
const soldAt = new Float32Array(N), inAt = new Float32Array(N);
let events = [], userBots = [], loopN = 0;
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const H11 = idx('H1', 1, 1), H12 = idx('H1', 1, 2), S212 = idx('S2', 1, 2);
const REAL = [
  { k:'buy', t:6.8, ids:[H11, H12], travel:2, hold:2.8, real:true,
    lines:[[['#1953 ', COL.ink], ['✓ verified fan', COL.a6], ['  H1·1·1 + H1·1·2', COL.ink]], [['49 CCD over x402, fee sponsored · tx faa160…3c17', COL.ink3, 1]]] },
  { k:'bot', t:11.8, si:secIx('H1'), seat:H12, code:'RESIDENCY', who:'#1951', hold:3.2, real:true },
  { k:'buy', t:16.4, ids:[S212], travel:1.9, hold:2.6, real:true,
    lines:[[['#1951 ', COL.ink], ['✓ verified fan', COL.a6], ['  S2·1·2', COL.ink]], [['49.5 CCD over x402 · tx bb5942…38c3', COL.ink3, 1]]] },
  { k:'bot', t:22.2, si:secIx('L1'), seat:idx('L1', 1, 10), code:'AGE', who:'#1952', hold:3.2, real:true },
  { k:'resale', t:30, i:H12, ok:false, hold:3.1,
    lines:[[['resale H1·1·2 ', COL.ink], ['OVER_FACE', COL.no]], [['asking 999, above face value 24.5', COL.ink3, 1]]] },
  { k:'resale', t:33.8, i:H12, ok:true, hold:3,
    lines:[[['resale H1·1·2 ', COL.ink], ['= face', COL.a5]], [['listed at 24.5 CCD, paid agent to agent', COL.ink3, 1]]] },
  { k:'gate', t:62.4, i:H11, hold:3.6,
    lines:[[['G1 ', COL.ink], ['ADMIT', COL.a5], ['  H1·1·1 · 0.33 s', COL.ink]], [['the gate received the seat, nothing else', COL.ink3, 1]]] },
];
const nearReal = t => REAL.some(e => Math.abs(e.t - t) < 1.9);

function build() {
  const rnd = mulberry32(4120 + loopN * 17);
  soldAt.fill(Infinity); inAt.fill(Infinity);
  events = []; userBots = [];
  const reserved = new Set([H11, H12, S212]);
  const pop = { home:0, side:.16, away:.32, lounge18:.18, family:.26 };
  const groups = [];
  SECTIONS.forEach((sec, si) => {
    for (let r = 0; r < sec.rows; r++) {
      let j = 0;
      while (j < sec.seats) {
        const g = [1, 2, 2, 2, 2, 3, 4, 4][Math.floor(rnd() * 8)], ids = [];
        for (let q = 0; q < g && j < sec.seats; q++, j++) { const i = sec.start + r * sec.seats + j; if (!reserved.has(i)) ids.push(i); }
        if (ids.length) groups.push({ ids, si, pr: r / sec.rows * .5 + pop[sec.zone] + (sec.face > 45 ? -.06 : 0) + rnd() * .8 });
      }
    }
  });
  groups.sort((a, b) => a.pr - b.pr);
  let cum = 3, nextTag = OPEN + 1.4;
  for (const g of groups) {
    cum += g.ids.length;
    const p = cum / N;
    if (p > TARGET) break;
    const u = 1 - Math.pow(1 - p / TARGET, 1 / 2.1);
    const t = OPEN + (SOLD_BY - OPEN) * u;
    for (const i of g.ids) soldAt[i] = t;
    if (t >= nextTag && !nearReal(t) && t < SOLD_BY - 2) {
      const sec = SECTIONS[g.si], n = g.ids.length;
      events.push({ k:'buy', t, ids:g.ids, travel:1.7, hold:1.2,
        lines:[[['✓ verified fan', COL.a6], ['  ' + label(g.ids[0]) + (n > 1 ? ' +' + (n - 1) : ''), COL.ink], ['  ' + fmt(sec.face * n) + ' CCD', COL.ink3]]] });
      nextTag = t + 2.4 + rnd() * 1.8;
    }
  }
  soldAt[H11] = soldAt[H12] = 6.8; soldAt[S212] = 16.4;
  // tagged bot attempts, about one every two seconds while on sale
  const weights = { home:1.6, side:1, away:.9, lounge18:.7, family:.5 };
  const pickSec = () => { let tot = 0; SECTIONS.forEach(x => tot += weights[x.zone]); let v = rnd() * tot; for (let si = 0; si < SECTIONS.length; si++) { v -= weights[SECTIONS[si].zone]; if (v <= 0) return si; } return 0; };
  const codeFor = (sec) => {
    const v = rnd();
    if (sec.zone === 'home' && v < .45) return 'RESIDENCY';
    if (sec.zone === 'lounge18' && v < .6) return 'AGE';
    return v < .55 ? 'NO_HUMAN' : v < .72 ? 'COPIED' : v < .86 ? 'REVOKED' : 'CAP';
  };
  for (let t = OPEN + 1.1; t < SOLD_BY; t += 1.7 + rnd() * 1.1) {
    if (REAL.some(e => Math.abs(e.t - t) < 1.5) || Math.abs(t - 29.1) < 1.4) continue;
    const si = pickSec(), sec = SECTIONS[si];
    events.push({ k:'bot', t, si, a: sec.a0 + (sec.a1 - sec.a0) * (.15 + .7 * rnd()), code: codeFor(sec), hold:2.3 });
  }
  // silent refusals: bots bounce off the bowl, heavier at the open
  for (let n = 0; n < 150; n++) {
    const t = OPEN + .3 + (SOLD_BY - OPEN) * Math.pow(rnd(), 1.7);
    events.push({ k:'tap', t, a: rnd() });
  }
  // two later resales at face
  for (const t of [41.5, 52.5]) {
    let i; do { i = Math.floor(rnd() * N); } while (!(soldAt[i] < t - 4) || i === H11 || i === H12);
    const sec = SECTIONS[seats[i].si];
    events.push({ k:'resale', t, i, ok:true, hold:2.4, lines:[[['resale ' + label(i) + ' ', COL.ink], ['= face', COL.a5]], [[fmt(sec.face) + ' CCD, agent to agent', COL.ink3, 1]]] });
  }
  for (let i = 0; i < N; i++) if (soldAt[i] < Infinity) inAt[i] = DOORS + (DOORS_END - DOORS) * (.25 * seats[i].r / 14 + .75 * rnd());
  inAt[H11] = 62.4;
  REAL.forEach(e => events.push(Object.assign({}, e)));
  // the opening frame always shows one refusal with its reason
  events.push({ k:'bot', t:29.1, si:secIx('S3'), a:.405, code:'NO_HUMAN', hold:2.8 });
  events.forEach(e => { if (e.k === 'bot' && e.seat != null) e.a = aOfSeat(e.seat); });
  events.sort((a, b) => a.t - b.t);
}
function aOfSeat(i) { const sec = SECTIONS[seats[i].si], span = sec.a1 - sec.a0, ins = Math.min(.0042, span * .08); return sec.a0 + ins + (seats[i].j + .5) / sec.seats * (span - 2 * ins); }

/* ---- drawing ---- */
const clamp = (v, a = 0, b = 1) => v < a ? a : v > b ? b : v;
const eOut = p => 1 - Math.pow(1 - p, 3);
const eInOut = p => p < .5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;

function measureLines(lines) {
  let w = 0;
  for (const ln of lines) { let lw = 0; for (const seg of ln) { ctx.font = seg[2] ? F_BODY : F_MONO; lw += ctx.measureText(seg[0]).width; } w = Math.max(w, lw); }
  return w;
}
const CANDS = [['R', 1, 0], ['L', -1, 0], ['B', 0, 1], ['T', 0, -1], ['BR', .7, .7], ['BL', -.7, .7], ['TR', .7, -.7], ['TL', -.7, -.7]];
function candBox(key, ax, ay, w, h) {
  const g = 12;
  switch (key) {
    case 'R': return [ax + g, ay - h / 2]; case 'L': return [ax - g - w, ay - h / 2];
    case 'B': return [ax - w / 2, ay + g]; case 'T': return [ax - w / 2, ay - g - h];
    case 'BR': return [ax + g, ay + g]; case 'BL': return [ax - g - w, ay + g];
    case 'TR': return [ax + g, ay - g - h]; default: return [ax - g - w, ay - g - h];
  }
}
function bounds() { return [10, portrait ? 6 : navB + 4, W - 10, portrait ? H - 6 : H - 40]; }
function overClaim(x, y, w, h) { if (!claimR) return 0; const m = 12, c = claimR; const ox = Math.min(x + w, c.x + c.w + m) - Math.max(x, c.x - m), oy = Math.min(y + h, c.y + c.h + m) - Math.max(y, c.y - m); return ox > 0 && oy > 0 ? ox * oy : 0; }
function pickPlace(ax, ay, nx, ny, w, h, avoid) {
  const [x0, y0, x1, y1] = bounds();
  let best = 'R', bs = Infinity;
  for (const [key, dx, dy] of CANDS) {
    const [x, y] = candBox(key, ax, ay, w, h);
    const over = Math.max(0, x0 - x) + Math.max(0, x + w - x1) + Math.max(0, y0 - y) + Math.max(0, y + h - y1);
    let sc = over * 4 + overClaim(x, y, w, h) * 2 - (dx * nx + dy * ny) * 40;
    for (const p of avoid) if (p[0] > x - 4 && p[0] < x + w + 4 && p[1] > y - 4 && p[1] < y + h + 4) sc += 900;
    if (sc < bs) { bs = sc; best = key; }
  }
  return best;
}
function drawTag(e, ax, ay, nx, ny, lines, alpha, ref, avoid) {
  if (alpha <= 0) return;
  const w = Math.ceil(measureLines(lines)) + 18, h = lines.length * 16 + 11;
  if (!e._pk || e._pkW !== W) { const r = ref || [ax, ay]; e._pk = pickPlace(r[0], r[1], nx, ny, w, h, avoid || [r]); e._pkW = W; }
  let [x, y] = candBox(e._pk, ax, ay, w, h);
  const [x0, y0, x1, y1] = bounds();
  x = clamp(x, x0, x1 - w); y = clamp(y, y0, y1 - h);
  ctx.save(); ctx.globalAlpha = alpha;
  ctx.fillStyle = COL.g0; ctx.strokeStyle = 'rgba(13,19,17,.16)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.roundRect(Math.round(x) + .5, Math.round(y) + .5, w, h, 2); ctx.fill(); ctx.stroke();
  ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  lines.forEach((ln, k) => {
    let tx = Math.round(x) + 9; const ty = Math.round(y) + 13.5 + k * 16;
    for (const seg of ln) { ctx.font = seg[2] ? F_BODY : F_MONO; ctx.fillStyle = seg[1]; ctx.fillText(seg[0], tx, ty); tx += ctx.measureText(seg[0]).width; }
  });
  ctx.restore();
}
function ring(x, y, r, color, lw, alpha) { if (alpha <= 0) return; ctx.globalAlpha = alpha; ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.stroke(); ctx.globalAlpha = 1; }

let hoverSi = -1, selSi = -1, introStart = 0;
const SR = () => Math.max(1, PITCH * s * .3);

function botPos(e, T, travel) {
  const th = arcTh(e.a);
  const q = sup(th, K_OUT), nx = q[2], ny = q[3];
  const far = portrait ? 46 : 120;
  const sx = q[0] + nx * (far + 6), sy = q[1] + ny * (far + 6);
  const tx = q[0] + nx * 6, ty = q[1] + ny * 6;
  if (T < e.t) { const p = eInOut(clamp((T - (e.t - travel)) / travel)); return [sx + (tx - sx) * p, sy + (ty - sy) * p, nx, ny, th]; }
  const k = eOut(clamp((T - e.t) / .32)) * 6;
  return [tx + nx * k, ty + ny * k, nx, ny, th];
}

function draw(T, now) {
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const intro = RM ? 1 : clamp((now - introStart) / 1100);
  ctx.globalAlpha = clamp(intro * 1.6); ctx.drawImage(rinkCv, 0, 0, W, H); ctx.globalAlpha = 1;
  const rad = SR(), fadeK = T > FADE ? clamp(1 - (T - FADE) / (LOOP - FADE - .5)) : 1;
  const hl = hoverSi >= 0 ? hoverSi : selSi;
  // seats
  if (intro < 1) {
    for (let i = 0; i < N; i++) {
      const a = clamp(intro * 2.2 - seats[i].r / 14 * 1.1);
      if (a <= 0) continue;
      ctx.globalAlpha = a;
      ctx.fillStyle = soldAt[i] <= T ? COL.acc : 'rgba(13,19,17,.15)';
      ctx.beginPath(); ctx.arc(X[i], Y[i], rad, 0, TAU); ctx.fill();
    }
    ctx.globalAlpha = 1;
  } else {
    const pE = new Path2D(), pH = new Path2D(), pS = new Path2D(), pI = new Path2D(), pC = new Path2D();
    for (let i = 0; i < N; i++) {
      const x = X[i], y = Y[i];
      const sold = soldAt[i] <= T, inn = inAt[i] <= T;
      if (!sold || fadeK < 1) { const P = seats[i].si === hl ? pH : pE; P.moveTo(x + rad, y); P.arc(x, y, rad, 0, TAU); }
      if (sold && !inn) { pS.moveTo(x + rad, y); pS.arc(x, y, rad, 0, TAU); }
      else if (inn) { pI.moveTo(x + rad + 1, y); pI.arc(x, y, rad + 1, 0, TAU); pC.moveTo(x + rad * .5, y); pC.arc(x, y, rad * .5, 0, TAU); }
    }
    ctx.fillStyle = 'rgba(13,19,17,.15)'; ctx.fill(pE);
    ctx.fillStyle = 'rgba(13,19,17,.34)'; ctx.fill(pH);
    ctx.globalAlpha = fadeK;
    ctx.fillStyle = COL.acc; ctx.fill(pS);
    ctx.strokeStyle = COL.acc; ctx.lineWidth = 1; ctx.stroke(pI);
    ctx.fillStyle = COL.a6; ctx.fill(pC);
    ctx.globalAlpha = 1;
    // fill rings (400 ms) and door rings
    ctx.lineWidth = 1;
    for (let i = 0; i < N; i++) {
      const d = T - soldAt[i];
      if (d >= 0 && d < .42) ring(X[i], Y[i], rad + 1 + d / .42 * 6, COL.acc, 1, .55 * (1 - d / .42));
      const e = T - inAt[i];
      if (e >= 0 && e < .5) ring(X[i], Y[i], rad + 2 + e / .5 * 4, COL.a6, 1, .5 * (1 - e / .5));
    }
  }
  if (intro < .55) return;
  const tagA = clamp((intro - .55) / .45);
  // events
  const all = events.concat(userBots);
  for (const e of all) {
    if (e.k === 'tap') {
      const d = T - e.t; if (d < 0 || d > .9) continue;
      const q = sup(arcTh(e.a), K_OUT);
      ring(q[0] + q[2] * (3 + d * 5), q[1] + q[3] * (3 + d * 5), 2.4, COL.no, 1, .85 * (1 - d / .9) * tagA);
      continue;
    }
    if (e.k === 'bot') {
      const travel = e.user ? 1.05 : 1.45, hold = e.hold;
      if (T < e.t - travel || T > e.t + hold) continue;
      const [x, y, nx, ny, th] = botPos(e, T, travel);
      const out = clamp((e.t + hold - T) / .5);
      const inA = clamp((T - (e.t - travel)) / .3);
      const a = Math.min(out, inA) * tagA;
      const big = e.user ? 1.25 : 1;
      if (T >= e.t) {
        // the bowl flashes where it was hit
        const fl = clamp(1 - (T - e.t) / .7);
        if (fl > 0) {
          ctx.globalAlpha = fl * .9; ctx.strokeStyle = COL.no; ctx.lineWidth = 1.5; ctx.beginPath();
          for (let k = -10; k <= 10; k++) { const p = sup(th + k * .0045 * TAU / 2, K_OUT); k > -10 ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]); }
          ctx.stroke(); ctx.globalAlpha = 1;
          ring(x, y, 4.5 * big + (T - e.t) * 10, COL.no, 1, .35 * fl);
        }
      }
      ring(x, y, 4.3 * big, COL.no, 1.4, a);
      if (T >= e.t) {
        const ta = Math.min(clamp((T - e.t) / .18), out) * tagA;
        const lines = [[...(e.who ? [[e.who + ' ', COL.ink]] : []), [e.code, COL.no], [e.user ? '  your bot · refused' : '  refused', COL.ink3]], [[WHY[e.code], COL.ink2, 1]]];
        const fin = botPos(e, e.t + 1, travel); drawTag(e, x, y, nx, ny, lines, ta, fin, [fin]);
      }
      continue;
    }
    if (e.k === 'buy') {
      const st = e.t - e.travel;
      if (T < st || T > e.t + e.hold) continue;
      const i0 = e.ids[0], px = X[i0], py = Y[i0], nx = NX[i0], ny = NY[i0];
      const far = (K_OUT - (GAP + seats[i0].r * PITCH)) * s + (portrait ? 40 : 120);
      const p = eInOut(clamp((T - st) / e.travel));
      const x = px + nx * far * (1 - p), y = py + ny * far * (1 - p);
      const out = clamp((e.t + e.hold - T) / .5), a = Math.min(clamp((T - st) / .3), out) * tagA;
      if (T < e.t) {
        ctx.globalAlpha = a; ctx.fillStyle = COL.acc; ctx.beginPath(); ctx.arc(x, y, 3.2, 0, TAU); ctx.fill(); ctx.globalAlpha = 1;
        ring(x, y, 6, COL.acc, 1, .45 * a);
      }
      drawTag(e, x, y, nx, ny, e.lines, a, [px, py], [[px, py]]);
      continue;
    }
    if (e.k === 'resale') {
      if (T < e.t || T > e.t + e.hold) continue;
      const i = e.i, px = X[i], py = Y[i], nx = NX[i], ny = NY[i];
      const far = (K_OUT - (GAP + seats[i].r * PITCH)) * s + (portrait ? 26 : 54);
      const ex = px + nx * far - ny * 18, ey = py + ny * far + nx * 18;
      const cxp = px + nx * far * .5 - ny * 30, cyp = py + ny * far * .5 + nx * 30;
      const p = eOut(clamp((T - e.t) / .4)), out = clamp((e.t + e.hold - T) / .5), a = out * tagA;
      ctx.globalAlpha = a; ctx.strokeStyle = e.ok ? COL.a5 : COL.no; ctx.lineWidth = 1;
      if (!e.ok) ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(px, py);
      const steps = 24; for (let k = 1; k <= steps * p; k++) { const t = k / steps, u = 1 - t; ctx.lineTo(u * u * px + 2 * u * t * cxp + t * t * ex, u * u * py + 2 * u * t * cyp + t * t * ey); }
      ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
      ring(px, py, rad + 3 + (T - e.t) * 3, e.ok ? COL.a5 : COL.no, 1, .7 * clamp(1 - (T - e.t) / 1.2) * a);
      if (p > .9) drawTag(e, ex, ey, nx, ny, e.lines, a * clamp((T - e.t - .3) / .2), [ex, ey], [[ex, ey], [px, py], [(px + ex) / 2, (py + ey) / 2]]);
      continue;
    }
    if (e.k === 'gate') {
      if (T < e.t || T > e.t + e.hold) continue;
      const i = e.i, px = X[i], py = Y[i];
      const out = clamp((e.t + e.hold - T) / .5);
      for (let k = 0; k < 2; k++) { const d = (T - e.t - k * .35); if (d > 0 && d < 1) ring(px, py, rad + 2 + d * 10, COL.a5, 1, .7 * (1 - d)); }
      const far = (K_OUT - (GAP + seats[i].r * PITCH)) * s + (portrait ? 24 : 40);
      drawTag(e, px + NX[i] * far, py + NY[i] * far, NX[i], NY[i], e.lines, out * clamp((T - e.t) / .2) * tagA, null, [[px, py]]);
    }
  }
}

/* ---- counters + hover card ---- */
let lastHud = -1;
function hud(T) {
  if (Math.abs(T - lastHud) < .12) return; lastHud = T;
  let sold = 0; for (let i = 0; i < N; i++) if (soldAt[i] <= T) sold++;
  let ref = 0; for (const e of events) if ((e.k === 'bot' || e.k === 'tap') && e.t <= T) ref++;
  for (const e of userBots) if (e.t <= T) ref++;
  soldEl.textContent = nf(sold); refEl.textContent = nf(ref);
  phEl.textContent = T < OPEN ? 'before the on-sale' : T < DOORS ? 'on sale' : T < FADE ? 'doors open' : 'full time';
}
function secStats(si, T) {
  const sec = SECTIONS[si]; let sold = 0, ref = 0;
  for (let i = sec.start; i < sec.end; i++) if (soldAt[i] <= T) sold++;
  for (const e of events) if (e.t <= T && ((e.k === 'bot' && e.si === si) || (e.k === 'tap' && e.a >= sec.a0 && e.a < sec.a1))) ref++;
  for (const e of userBots) if (e.t <= T && e.si === si) ref++;
  return { sold, ref, cap: sec.end - sec.start };
}
function showCard(si, mx, my, T) {
  const sec = SECTIONS[si], st = secStats(si, T);
  card.innerHTML = `<div class="t">${sec.id} · ${sec.name}</div><div>${sec.rule} · <span class="k">${fmt(sec.face)} CCD</span></div>` +
    `<div class="k">${nf(st.sold)} / ${nf(st.cap)} sold · <em>${nf(st.ref)} refused</em></div>` +
    `<div class="n">testnet replay · click to send a bot here</div>`;
  card.classList.add('on');
  const cw = card.offsetWidth, ch = card.offsetHeight, HH = hero.clientHeight;
  const opts = [[mx + 16, my - ch / 2], [mx - 16 - cw, my - ch / 2], [mx - cw / 2, my + 18], [mx - cw / 2, my - 18 - ch]];
  let pick = null;
  for (const [x, y] of opts) {
    const inB = x >= 10 && y >= 10 && x + cw <= W - 10 && y + ch <= HH - 10;
    if (inB && !overClaim(x, y, cw, ch)) { pick = [x, y]; break; }
  }
  if (!pick) pick = [clamp(opts[2][0], 10, W - 10 - cw), clamp(opts[2][1], 10, HH - 10 - ch)];
  card.style.transform = `translate(${Math.round(pick[0])}px,${Math.round(pick[1])}px)`;
}
function nearestSeat(mx, my) {
  let best = -1, bd = Infinity;
  for (let i = 0; i < N; i++) { const dx = X[i] - mx, dy = Y[i] - my, d = dx * dx + dy * dy; if (d < bd) { bd = d; best = i; } }
  const lim = Math.max(14, PITCH * s * 1.6);
  return bd < lim * lim ? best : -1;
}

/* ---- send a bot ---- */
const PRESET = [['H1', 'RESIDENCY'], ['L1', 'AGE'], ['S2', 'NO_HUMAN'], ['A2', 'COPIED'], ['S5', 'REVOKED'], ['F1', 'CAP']];
let presetN = 0, zoneN = 0;
function sendBot(si) {
  let code;
  if (si == null || si < 0) { const p = PRESET[presetN++ % PRESET.length]; si = secIx(p[0]); code = p[1]; }
  else {
    const z = SECTIONS[si].zone, list = z === 'home' ? ['RESIDENCY', 'NO_HUMAN', 'COPIED'] : z === 'lounge18' ? ['AGE', 'NO_HUMAN', 'REVOKED'] : ['NO_HUMAN', 'COPIED', 'REVOKED', 'CAP'];
    code = list[zoneN++ % list.length];
  }
  const sec = SECTIONS[si];
  const e = { k:'bot', user:true, si, a: sec.a0 + (sec.a1 - sec.a0) * (.3 + .4 * Math.random()), code, hold:3.4, t: (RM ? T - .6 : T + 1.05) };
  userBots.push(e);
  if (RM) draw(T, performance.now());
}

/* ---- loop ---- */
const qT = parseFloat(new URLSearchParams(location.search).get('t'));
let T = isFinite(qT) ? qT : 27.6, last = 0, raf = 0;
function frame(now) {
  if (!last) last = now;
  const dt = Math.min(.05, (now - last) / 1000); last = now;
  if (now - introStart > 350) T += dt;
  if (T >= LOOP) { T = 0; loopN++; build(); }
  draw(T, now); hud(T);
  if (hoverSi >= 0 && hoverPt) showCard(hoverSi, hoverPt[0], hoverPt[1], T);
  raf = requestAnimationFrame(frame);
}
let hoverPt = null;
function pointer(ev) {
  const r = cv.getBoundingClientRect(), mx = ev.clientX - r.left, my = ev.clientY - r.top;
  const i = nearestSeat(mx, my);
  hoverSi = i >= 0 ? seats[i].si : -1;
  if (hoverSi >= 0) { selSi = hoverSi; hoverPt = [mx + (cv.offsetLeft || 0), my + (cv.offsetTop || 0)]; cv.style.cursor = 'pointer'; showCard(hoverSi, hoverPt[0], hoverPt[1], T); }
  else { hoverPt = null; card.classList.remove('on'); cv.style.cursor = 'default'; }
  if (RM) draw(T, performance.now());
}
hero.addEventListener('pointermove', ev => { if (ev.target === cv) pointer(ev); else if (hoverSi >= 0) { hoverSi = -1; card.classList.remove('on'); } });
hero.addEventListener('pointerleave', () => { hoverSi = -1; card.classList.remove('on'); });
cv.addEventListener('click', ev => { pointer(ev); if (hoverSi >= 0) sendBot(hoverSi); });
document.getElementById('bot').addEventListener('click', () => sendBot(selSi));

function start() {
  build(); layout();
  introStart = performance.now();
  if (RM) { T = 31.4; draw(T, introStart + 5000); hud(T); return; }
  raf = requestAnimationFrame(frame);
}
let rzT = 0;
addEventListener('resize', () => { clearTimeout(rzT); rzT = setTimeout(() => { layout(); if (RM) draw(T, performance.now() + 5000); }, 80); });
const fontsReady = document.fonts ? Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 1200))]) : Promise.resolve();
fontsReady.then(() => requestAnimationFrame(start));

// reveal below the fold (failsafe in CSS)
const io = 'IntersectionObserver' in window ? new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } }), { rootMargin: '0px 0px -8% 0px' }) : null;
document.querySelectorAll('.reveal').forEach(el => io ? io.observe(el) : el.classList.add('in'));
})();

/* Live numbers from the box office (the arena above is a replay; these are not). */
(() => {
  const el = document.getElementById('live-stats');
  if (!el) return;
  fetch('https://34-88-95-218.sslip.io/api/stats')
    .then((r) => (r.ok ? r.json() : null))
    .then((s) => {
      if (!s) return;
      el.textContent = `${s.sold} tickets sold to verified agents · ${s.refusals} attempts refused`;
    })
    .catch(() => {});
})();
