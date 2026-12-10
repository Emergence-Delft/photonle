#!/usr/bin/env node
// photonle solver: finds every way to solve a level and reports how hard it is.
//
//   node solver.js                 all levels
//   node solver.js 10              just level 10
//   node solver.js 10 --show 3     also draw 3 solutions
//   node solver.js 3 7             levels 3 and 7
//   node solver.js --max 50000     stop counting after this many solutions (default 20000)
//   node solver.js --time 600      seconds per level before giving up (default 300)
//   node solver.js --engine cpsat  which engine: auto (default), cpsat or search
//   node solver.js --quick 30      auto: seconds to give the search before switching to CP-SAT (default 20)
//   node solver.js --check         check the solutions stored in levels.js
//   node solver.js 12 --save       solve level 12 and store its easiest solution in levels.js
//   node solver.js --sort          solve every level, then reorder levels.js from easiest to hardest
//
// It loads the light rules straight out of index.html, so it always agrees with
// the game. Every solution it finds is re-checked with the game's own trace().
//
// How the search works: it follows the light from the laser. Whenever light
// reaches an empty cell, it tries every part that could go there (in every
// rotation / setting), and also "leave it empty" (the light is lost there).
// Cells the light never reaches don't matter, so they're never tried. Two checks
// cut the search down:
//   - too much: a circle got more of some colour than it wants. Light only ever
//     adds up, so this board can't be fixed by placing more parts.
//   - not enough: the light still travelling is less than the circles still
//     need. Light is never created, only split, filtered or lost, so this can't
//     be fixed either.
//   - too far: a circle still needs light, but there aren't enough parts left
//     to build a path to it from any light that's still travelling.
"use strict";
const fs = require('fs'), path = require('path'), vm = require('vm');

// ---------------------------------------------------------------------------
// load the game's simulation code
// ---------------------------------------------------------------------------
// command-line options, read only when this file is run directly (generate.js
// loads it as a library, with options of its own); an unknown option is an error
const { values: O, positionals: POS } = require.main !== module ? { values: {}, positionals: [] } : require('util').parseArgs({
  allowPositionals: true, options: {
    max: { type: 'string', default: '20000' }, time: { type: 'string', default: '300' }, show: { type: 'string', default: '1' },
    quick: { type: 'string', default: '20' }, engine: { type: 'string' },
    check: { type: 'boolean' }, save: { type: 'boolean' }, sort: { type: 'boolean' } } });
const htmlPath = POS.find(a => a.endsWith('.html')) || path.join(__dirname, 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];
const core = script.slice(0, script.indexOf('// state'));                       // the light rules
// the levels live in levels.js, next to index.html (older copies of the game
// kept them inside index.html, which also still works)
const levelsPath = path.join(path.dirname(htmlPath), 'levels.js');
const hasLevelsFile = fs.existsSync(levelsPath) && !core.includes('const PUZZLES = [');
const levelsSrc = () => hasLevelsFile ? fs.readFileSync(levelsPath, 'utf8') : '';
const a = script.indexOf('const PORTS'), b = script.indexOf('\n', script.indexOf('const oriented'));
const orient = script.slice(a, b);                                              // MZI auto-orientation

// n is a level number (1-based), or a puzzle object { targets, parts } to load
// as if it were in index.html (used by generate.js for levels not added yet)
function loadLevel(n) {
  let src = levelsSrc() + '\n' + core;
  if (typeof n === 'object') { src = src.replace('const PUZZLES = [', 'const PUZZLES = [' + JSON.stringify(n) + ','); n = 1; }
  const ctx = {
    getComputedStyle: () => ({ getPropertyValue: () => '#000000' }),
    document: { documentElement: {}, getElementById: () => ({}) },
    location: { search: '?level=' + n, href: 'http://x/?level=' + n },
    URLSearchParams, URL,
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\n' + orient + `
    this.G = { behave, trace, hit, oriented, PORTS, PUZZLES, PUZZLE, PIDX, DETS, WG, CP, RING,
               MZ_PORTS, MZ_LEVELS, DX, DY, opp, COLS, ROWS, LASER_ROW };`, ctx);
  return ctx.G;
}
const NLEVELS = loadLevel(1).PUZZLES.length;

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------
const EPS = 0.004, TOL = 0.02, MAX_STEPS = 2000;     // light steps per board (combined beams settle well within this)
const partKey = c => c.t === 'r' ? 'r' + c.k : c.t;
const KINDS = ['w', 'c', 'm', 'r0', 'r1', 'r2'];
// the Rust version of the search, if it has been built (cd search-rs && cargo build --release);
// set PHOTONLE_NO_RUST=1 to use the JavaScript search instead
const RUST_BIN = (() => {
  const bin = path.join(__dirname, 'search-rs', 'target', 'release', 'photonle-search' + (process.platform === 'win32' ? '.exe' : ''));
  return !process.env.PHOTONLE_NO_RUST && fs.existsSync(bin) ? bin : null;
})();

function solve(n, maxSolutions, timeLimit, wBudget) {
  const G = loadLevel(n), { COLS, ROWS, DX, DY, opp, behave, DETS } = G;
  const parts = { ...G.PUZZLE.parts };
  if (wBudget !== undefined) parts.w = wBudget;
  // every part that can go in a cell, in every rotation / setting
  const CAND = [];
  if (parts.w || wBudget !== undefined) G.WG.forEach((_, v) => CAND.push({ t: 'w', v }));
  if (parts.c) G.CP.forEach((_, v) => CAND.push({ t: 'c', v }));
  // MZIs go in at full brightness; the setting is picked once the board is done
  // (until then the light after an MZI is tracked as a range, see below)
  const LMAX = G.MZ_LEVELS.indexOf(Math.max(...G.MZ_LEVELS));
  const DIM = Math.min(...G.MZ_LEVELS) / Math.max(...G.MZ_LEVELS);
  if (parts.m) G.MZ_PORTS.forEach((_, v) => CAND.push({ t: 'm', v, l: LMAX }));
  for (let k = 0; k < 3; k++) if (parts['r' + k]) G.RING.forEach((_, v) => CAND.push({ t: 'r', v, k }));
  // what each candidate does to light coming in on each side, worked out once
  // from the game's behave(): light is traced colour by colour and every part
  // scales each colour by a fixed amount, so feeding in one colour at a time
  // gives exact multipliers. FX[j][side] = [{ s: out side, m: [mb, my, mp] }]
  const FX = CAND.map(c => [0, 1, 2, 3].map(e => {
    const out = new Map();
    for (let k = 0; k < 3; k++) {
      const unit = [0, 0, 0]; unit[k] = 1;
      for (const o of behave(c, e, unit)) if (o.s >= 0) {
        if (!out.has(o.s)) out.set(o.s, [0, 0, 0]);
        out.get(o.s)[k] += o.p[k];
      }
    }
    // keep exits that exist even when they carry nothing for some colour
    for (const o of behave(c, e, [1, 1, 1])) if (o.s >= 0 && !out.has(o.s)) out.set(o.s, [0, 0, 0]);
    return [...out].map(([s, m]) => ({ s, m, lo: c.t === 'm' ? m.map(x => x * DIM) : m }));
  }));
  const takes = FX.map(f => f.map(outs => outs.length > 0));
  const takesMask = takes.map(t => t.reduce((m, v, s) => m | (v ? 1 << s : 0), 0));
  const kindOf = CAND.map(c => KINDS.indexOf(partKey(c)));
  const detRow = Array(ROWS).fill(-1); DETS.forEach((D, i) => detRow[D.row] = i);

  let nodes = 0, stopped = null;
  const t0 = Date.now();
  const sols = new Map();      // board signature -> { board, lit }

  // state: board[25] = null | { dead: mask of sides where light was lost } | part
  //        lit[25] = mask of sides light came in on (to spot merges)
  // Light is tracked as a range: p is the most there could be (every MZI at
  // full) and lo the least (every MZI at its dimmest). "Too much" uses lo,
  // "not enough" uses p, so no board that could work is thrown away.
  const peak = p => p[0] > p[1] ? (p[0] > p[2] ? p[0] : p[2]) : (p[1] > p[2] ? p[1] : p[2]);
  // Light arriving at the same cell from the same side is combined into one
  // beam (light simply adds up), so a loop of couplers settles in a few rounds
  // instead of splitting into thousands of separate beams. Beams are kept in
  // fixed number arrays, indexed by (cell, direction), reused between calls.
  const KW = COLS + 2, NK = (ROWS + 2) * KW * 4;          // the board plus a 1-cell border, 4 directions
  const keyOf = (x, y, d) => ((y + 1) * KW + x + 1) * 4 + d;
  const KX = new Int8Array(NK), KY = new Int8Array(NK), KD = new Int8Array(NK);
  for (let k = 0; k < NK; k++) { KD[k] = k & 3; const c = k >> 2; KX[k] = c % KW - 1; KY[k] = ((c / KW) | 0) - 1; }
  const P = new Float64Array(NK * 3), LO = new Float64Array(NK * 3), queued = new Uint8Array(NK);
  const ring = new Int32Array(NK + 1);                     // FIFO of keys waiting to be followed
  const WP = new Float64Array(NK * 3), WLO = new Float64Array(NK * 3), waiting = new Uint8Array(NK), waitKeys = [];
  function step(st) {
    // run all the light we can without making a choice. Beams that reach an
    // empty cell wait in st.q for a decision.
    let head = 0, tail = 0, count = 0, dead = false;
    const push = k => { if (!queued[k]) { queued[k] = 1; ring[tail] = k; tail = tail === NK ? 0 : tail + 1; count++; } };
    for (const b of st.q) {
      const k = keyOf(b.x, b.y, b.d);
      for (let i = 0; i < 3; i++) { P[k * 3 + i] += b.p[i]; LO[k * 3 + i] += b.lo[i]; }
      push(k);
    }
    waitKeys.length = 0;
    while (count) {
      const k = ring[head]; head = head === NK ? 0 : head + 1; count--; queued[k] = 0;
      const p0 = P[k * 3], p1 = P[k * 3 + 1], p2 = P[k * 3 + 2], l0 = LO[k * 3], l1 = LO[k * 3 + 1], l2 = LO[k * 3 + 2];
      P[k * 3] = P[k * 3 + 1] = P[k * 3 + 2] = LO[k * 3] = LO[k * 3 + 1] = LO[k * 3 + 2] = 0;
      if (dead) continue;                                  // just emptying the queue
      // Like the game's trace(), stop following light after MAX_STEPS: whatever
      // is still going round by then is lost (trapped in a loop for good).
      if (++st.steps > MAX_STEPS) continue;
      if ((p0 > p1 ? (p0 > p2 ? p0 : p2) : (p1 > p2 ? p1 : p2)) < EPS) continue;
      const x = KX[k], y = KY[k];
      if (x < 0 || y < 0 || x >= COLS || y >= ROWS) {
        const di = x === COLS && KD[k] === 0 ? detRow[y] : -1;
        if (di < 0) continue;                                                // off the board: lost
        const D = st.det[di], DL = st.detLo[di], W = DETS[di].w;
        D[0] += p0; D[1] += p1; D[2] += p2; DL[0] += l0; DL[1] += l1; DL[2] += l2;
        if (DL[0] > W[0] + TOL || DL[1] > W[1] + TOL || DL[2] > W[2] + TOL) dead = true;   // too much
        continue;
      }
      const ci = y * COLS + x, c = st.board[ci];
      if (!c || !c.t) {                                    // an empty cell: wait for a decision
        if (!waiting[k]) { waiting[k] = 1; waitKeys.push(k); }
        WP[k * 3] += p0; WP[k * 3 + 1] += p1; WP[k * 3 + 2] += p2;
        WLO[k * 3] += l0; WLO[k * 3 + 1] += l1; WLO[k * 3 + 2] += l2;
        continue;
      }
      const e = opp(KD[k]);
      st.lit[ci] |= 1 << e;
      for (const o of FX[c.j][e]) {
        const m = o.m, ml = o.lo, q0 = p0 * m[0], q1 = p1 * m[1], q2 = p2 * m[2];
        if (q0 <= 0 && q1 <= 0 && q2 <= 0) continue;
        const nk = keyOf(x + DX[o.s], y + DY[o.s], o.s);
        P[nk * 3] += q0; P[nk * 3 + 1] += q1; P[nk * 3 + 2] += q2;
        LO[nk * 3] += l0 * ml[0]; LO[nk * 3 + 1] += l1 * ml[1]; LO[nk * 3 + 2] += l2 * ml[2];
        push(nk);
      }
    }
    // collect the waiting beams (and reset the arrays for next time)
    st.q = [];
    for (const k of waitKeys) {
      st.q.push({ x: KX[k], y: KY[k], d: KD[k], p: [WP[k * 3], WP[k * 3 + 1], WP[k * 3 + 2]], lo: [WLO[k * 3], WLO[k * 3 + 1], WLO[k * 3 + 2]] });
      WP[k * 3] = WP[k * 3 + 1] = WP[k * 3 + 2] = WLO[k * 3] = WLO[k * 3 + 1] = WLO[k * 3 + 2] = 0; waiting[k] = 0;
    }
    if (dead) return 'dead';
    if (!st.q.length) return 'done';
    // not enough light left to fill the circles
    for (let k = 0; k < 3; k++) {
      let have = 0, need = 0;
      for (const b of st.q) have += b.p[k];
      for (let j = 0; j < DETS.length; j++) need += Math.max(0, DETS[j].w[k] - st.det[j][k]);
      if (have < need - TOL) return 'dead';
    }
    return 'choose';
  }
  const clone = st => ({ board: st.board.slice(), lit: st.lit.slice(), left: st.left.slice(),
                         q: st.q.map(b => ({ ...b, p: b.p.slice(), lo: b.lo.slice() })), det: st.det.map(d => d.slice()),
                         detLo: st.detLo.map(d => d.slice()), steps: st.steps });

  function check(st) {         // pick MZI settings, confirm with the game's own trace, record
    if (!DETS.every((D, i) => D.w.every((w, k) => st.det[i][k] >= w - TOL))) return;
    const base = st.board.map(c => { if (!c || !c.t) return null; const { j, ...part } = c; return part; });
    const mz = base.map((c, i) => c && c.t === 'm' ? i : -1).filter(i => i >= 0);
    for (let combo = 0; combo < G.MZ_LEVELS.length ** mz.length; combo++) {
      const cells = base.map(c => c && { ...c });
      let r = combo; for (const i of mz) { cells[i].l = r % G.MZ_LEVELS.length; r = Math.floor(r / G.MZ_LEVELS.length); }
      record(st, cells);
    }
  }
  function record(st, cells) {
    const grid = [];
    for (let y = 0; y < ROWS; y++) grid.push(cells.slice(y * COLS, (y + 1) * COLS));
    const { det } = G.trace(grid);
    if (!DETS.every((D, i) => G.hit(det[i], D.w))) return;
    // signature: only parts that carry light count, so boards that differ only
    // in unlit parts are the same solution
    const sig = grid.flat().map((c, i) => c && st.lit[i] ? JSON.stringify(c) : '.').join('|');
    if (!sols.has(sig)) {
      sols.set(sig, { grid: grid.map((r, y) => r.map((c, x) => st.lit[y * COLS + x] ? c : null)), lit: st.lit.slice() });
    }
  }

  // too far / can't reach: for each circle, add up the light that could still
  // get to it with the parts left in the box (filling an empty cell costs a
  // part, a cell that already holds a part costs nothing). If that's less than
  // the circle still needs, in any colour, this board can't work.
  const N = COLS * ROWS, FAR = COLS + ROWS - 1 + DETS.length;   // no bound below can ever exceed this
  const NDET = DETS.length, detCell = DETS.map(D => D.row * COLS + COLS - 1);
  const dist = new Int32Array(N), dq = new Int32Array(2 * N + 2), wt = new Uint8Array(N);
  // 0-1 BFS from one cell: filling an empty cell costs 1, a cell with a part
  // costs 0. The start cell's own cost isn't counted.
  function bfs(t) {
    dist.fill(1 << 20);
    let h = N + 1, tl = N + 1;
    dist[t] = 0; dq[tl++] = t;
    while (h < tl) {
      const ci = dq[h++], x = ci % COLS, y = (ci / COLS) | 0, dc = dist[ci];
      for (let sd = 0; sd < 4; sd++) {
        const nx = x + DX[sd], ny = y + DY[sd];
        if (nx < 0 || ny < 0 || nx >= COLS || ny >= ROWS) continue;
        const ni = ny * COLS + nx, c = wt[ni];
        if (dc + c < dist[ni]) { dist[ni] = dc + c; if (c) dq[tl++] = ni; else dq[--h] = ni; }
      }
    }
  }
  // Distances from every circle's cell to every cell. They depend only on which
  // cells hold parts, and many boards share that (every "leave it empty" choice
  // keeps it), so they're remembered, keyed by the occupied cells.
  const distCache = new Map();
  function circleDists(st) {
    let mask = 0;
    for (let i = 0; i < N; i++) if (st.board[i] && st.board[i].t) mask |= 1 << i;
    let D = distCache.get(mask);
    if (D) return D;
    for (let i = 0; i < N; i++) wt[i] = (mask >>> i) & 1 ? 0 : 1;
    D = new Uint8Array(NDET * N);
    for (let j = 0; j < NDET; j++) { bfs(detCell[j]); for (let i = 0; i < N; i++) D[j * N + i] = Math.min(255, dist[i]); }
    if (distCache.size > 300000) distCache.clear();
    distCache.set(mask, D);
    return D;
  }
  const short = new Uint8Array(NDET * 3);
  function tooFar(st) {
    const L = st.left, partsLeft = L[0] + L[1] + L[2] + L[3] + L[4] + L[5];
    if (partsLeft >= FAR) return false;              // everything is in reach; step() already did the sums
    const D = circleDists(st), q = st.q;
    // what each circle still needs, per colour
    for (let j = 0; j < NDET; j++) for (let k = 0; k < 3; k++) short[j * 3 + k] = DETS[j].w[k] - st.det[j][k] > TOL ? 1 : 0;
    const filled = j => st.board[detCell[j]] && st.board[detCell[j]].t ? 0 : 1;   // the circle's own cell still needs a part
    // 1. per circle: the light that can reach it must cover what it still needs
    for (let j = 0; j < NDET; j++) {
      if (!(short[j * 3] | short[j * 3 + 1] | short[j * 3 + 2])) continue;
      const lim = partsLeft - filled(j), W = DETS[j].w, Dj = st.det[j];
      let h0 = 0, h1 = 0, h2 = 0;
      for (const b of q) if (D[j * N + b.y * COLS + b.x] <= lim) { h0 += b.p[0]; h1 += b.p[1]; h2 += b.p[2]; }
      if (h0 < W[0] - Dj[0] - TOL || h1 < W[1] - Dj[1] - TOL || h2 < W[2] - Dj[2] - TOL) return true;
    }
    // 2. per colour: every circle short of it needs its end cell filled, and some
    //    light carrying that colour needs a path to the nearest of those cells
    for (let k = 0; k < 3; k++) {
      let need = 0, any = false;
      for (let j = 0; j < NDET; j++) if (short[j * 3 + k]) { any = true; need += filled(j); }
      if (!any) continue;
      let best = 1 << 20;
      for (const b of q) if (b.p[k] > EPS) {
        const ci = b.y * COLS + b.x;
        for (let j = 0; j < NDET; j++) if (short[j * 3 + k] && D[j * N + ci] < best) best = D[j * N + ci];
      }
      if (need + best > partsLeft) return true;
    }
    return false;
  }

  function search(st) {
    if (stopped) return;
    nodes++;
    if ((nodes & 1023) === 0 && Date.now() - t0 > timeLimit * 1000) { stopped = 'time'; return; }
    const r = step(st);
    if (r === 'dead') return;
    if (r === 'done') { check(st); if (sols.size >= maxSolutions) stopped = 'max'; return; }
    if (tooFar(st)) return;
    // choose for the first beam waiting at an empty cell
    // decide for the brightest waiting beam first: mistakes with it fail soonest
    let bi = 0; for (let i = 1; i < st.q.length; i++) if (peak(st.q[i].p) > peak(st.q[bi].p)) bi = i;
    if (bi) st.q.unshift(st.q.splice(bi, 1)[0]);
    const bm = st.q[0], ci = bm.y * COLS + bm.x, e = opp(bm.d), cell = st.board[ci], dead = cell ? cell.dead : 0;
    for (let j = 0; j < CAND.length && !stopped; j++) {
      if (!takes[j][e] || st.left[kindOf[j]] <= 0) continue;
      if (dead & takesMask[j]) continue;                 // must still reject where light was lost
      const ns = clone(st); ns.board[ci] = { ...CAND[j], j }; ns.left[kindOf[j]]--;
      search(ns);
    }
    if (stopped) return;
    // leave empty: light lost here. Skip it if losing this beam leaves too
    // little light for the circles: that board would fail straight away anyway.
    for (let k = 0; k < 3; k++) {
      let have = 0, need = 0;
      for (const b of st.q) have += b.p[k];
      have -= bm.p[k];
      for (let j = 0; j < DETS.length; j++) need += Math.max(0, DETS[j].w[k] - st.det[j][k]);
      if (have < need - TOL) return;
    }
    const ns = clone(st); ns.board[ci] = { dead: dead | (1 << e) }; ns.q.shift();
    search(ns);
  }

  // The same search in Rust (search-rs/), if it's been built: much faster. It
  // gets the multipliers worked out above, and every board it finds goes
  // through check() and the game's own trace(), just like the boards found here.
  if (RUST_BIN) {
    const nums = [COLS, ROWS, G.LASER_ROW, DETS.length];
    DETS.forEach(D => nums.push(D.row, ...D.w));
    nums.push(...KINDS.map(k => parts[k] || 0), CAND.length);
    CAND.forEach((c, j) => { nums.push(kindOf[j]); for (let e = 0; e < 4; e++) { nums.push(FX[j][e].length); for (const o of FX[j][e]) nums.push(o.s, ...o.m, ...o.lo); } });
    nums.push(timeLimit, maxSolutions);
    const r = spawnSync(RUST_BIN, [], { input: nums.join(' '), encoding: 'utf8', maxBuffer: 1 << 30 });
    if (r.status !== 0) throw new Error('photonle-search failed:\n' + r.stderr);
    for (const line of r.stdout.split('\n')) {
      const f = line.split(' ');
      if (f[0] === 'leaf') {
        const N = COLS * ROWS, cand = f.slice(1, 1 + N).map(Number), lit = f.slice(1 + N, 1 + 2 * N).map(Number);
        check({ board: cand.map(j => j >= 0 ? { ...CAND[j], j } : null), lit, det: DETS.map(D => D.w.slice()) });
      } else if (f[0] === 'end') {
        nodes = +f[1];
        stopped = f[2] === '1' ? 'time' : f[2] === '2' ? 'max' : null;
      }
    }
    return { G, sols: [...sols.values()], nodes, stopped, secs: (Date.now() - t0) / 1000, rust: true };
  }

  const start = { board: Array(COLS * ROWS).fill(null), lit: Array(COLS * ROWS).fill(0), left: Int8Array.from(KINDS, k => parts[k] || 0),
                  q: [{ x: 0, y: G.LASER_ROW, d: 0, p: [1, 1, 1], lo: [1, 1, 1] }], det: DETS.map(() => [0, 0, 0]),
                  detLo: DETS.map(() => [0, 0, 0]), steps: 0 };
  search(start);
  return { G, sols: [...sols.values()], nodes, stopped, secs: (Date.now() - t0) / 1000 };
}

// ---------------------------------------------------------------------------
// metrics
// ---------------------------------------------------------------------------
// What a solution asks of the player, read off with the game's own trace().
//   merges   couplers combining two beams: light comes in on two neighbouring
//            sides, so both outputs carry a mix of both (light coming in on
//            opposite sides just passes through each other, nothing mixes)
//   chained  merges feeding into further merges, on the way to one circle
//   splits   couplers used only to split one beam in two
//   dims     MZIs set below full brightness
//   rings    rings used to pull colours apart
//   depth    most parts (not counting waveguides) light passes through on its
//            way to any one circle
function describe(G, sol) {
  const cells = sol.grid.flat(), COLS = G.COLS;
  const n = t => cells.filter(c => c && c.t === t).length;
  const isMerge = cells.map((c, i) => !!c && c.t === 'c' && [0, 1, 2, 3].some(sd => (sol.lit[i] >> sd & 1) && (sol.lit[i] >> ((sd + 1) % 4) & 1)));
  const merges = isMerge.filter(Boolean).length;
  const splits = cells.filter((c, i) => c && c.t === 'c' && sol.lit[i] && !isMerge[i]).length;
  const dims = cells.filter(c => c && c.t === 'm' && G.MZ_LEVELS[c.l] < 1).length;
  const { lit, arrivals } = G.trace(sol.grid);
  let depth = 0, chainMax = 0;
  for (const a of arrivals) {
    const on = new Set(a.path.map(k => lit[k].y * COLS + lit[k].x));
    const parts = [...on].filter(i => cells[i] && cells[i].t !== 'w');
    depth = Math.max(depth, parts.length);
    chainMax = Math.max(chainMax, parts.filter(i => isMerge[i]).length);
  }
  const d = { w: n('w'), c: n('c'), m: n('m'), r: n('r'), merges, chained: Math.max(0, chainMax - 1), splits, dims, depth,
              core: cells.map(c => c && c.t !== 'w' ? JSON.stringify(c) : '.').join('|') };
  d.concepts = 3 * d.merges + 2 * d.chained + d.splits + d.dims + d.depth;   // used to pick the easiest solution
  d.techniques = [d.splits && 'split', d.dims && 'dim', d.r && 'rings', d.merges && 'merge', d.chained && 'merge→merge']
                 .filter(Boolean).join(', ');
  return d;
}
// What the targets themselves ask for.
//   levels   different brightnesses wanted (1, ½, ¼, ⅛ ...): more halving to plan
//   uneven   circles wanting colours at different strengths (like ¼ blue + ½
//            yellow); white light can't give that, so it forces a merge
function targetFeatures(G) {
  const ws = G.DETS.map(D => D.w);
  const levels = new Set(ws.flat().filter(v => v > 0).map(v => v.toFixed(4))).size;
  const uneven = ws.filter(w => new Set(w.filter(v => v > 0).map(v => v.toFixed(4))).size > 1).length;
  return { levels, uneven };
}
// a solution printed in the same notation as levels.js, with the laser and circles
function drawSol(G, sol) {
  return formatSolution(G, sol.grid).map((row, y) => {
    const D = G.DETS.find(D => D.row === y);
    return ((y === G.LASER_ROW ? '* ' : '  ') + row.padEnd(24) + (D ? ' → ○ ' + JSON.stringify(D.w) : '')).trimEnd();
  }).join('\n');
}

// ---------------------------------------------------------------------------
// solutions in levels.js
// ---------------------------------------------------------------------------
// A solution is written as one string per row of the board, one token per cell:
//   ·                      empty
//   ─ │ ┘ └ ┌ ┐            waveguides (their shape)
//   ╱ ╲                    couplers (the way the half-mirror leans)
//   M100 M50 M25           MZI at that brightness, in % (it turns by itself)
//   B↑ Y→ P↓ B←            ring: colour (Blue, Yellow, Pink), then the side
//                          its colour drops out of; the other two sides are the
//                          straight-through waveguide
const WG_GLYPH = ['─', '│', '┘', '└', '┌', '┐'], CP_GLYPH = ['╱', '╲'];
const ARROW = ['→', '↓', '←', '↑'];             // by side: 0=E 1=S 2=W 3=N
function token(G, c) {
  if (!c) return '·';
  if (c.t === 'w') return WG_GLYPH[c.v];
  if (c.t === 'c') return CP_GLYPH[c.v];
  if (c.t === 'm') return 'M' + Math.round(G.MZ_LEVELS[c.l || 0] * 100);
  return 'BYP'[c.k] + ARROW[G.RING[c.v].drop];
}
function formatSolution(G, grid) {
  return grid.map(r => r.map(c => token(G, c).padEnd(4)).join(' ').trimEnd());
}
function parseSolution(G, rows) {
  if (!Array.isArray(rows) || rows.length !== G.ROWS) throw new Error(`a solution needs ${G.ROWS} rows`);
  return rows.map((row, y) => {
    const toks = row.trim().split(/\s+/);
    if (toks.length !== G.COLS) throw new Error(`row ${y} of the solution needs ${G.COLS} cells: "${row}"`);
    return toks.map(t => {
      if (t === '·' || t === '.') return null;
      if (WG_GLYPH.includes(t)) return { t: 'w', v: WG_GLYPH.indexOf(t) };
      if (CP_GLYPH.includes(t)) return { t: 'c', v: CP_GLYPH.indexOf(t) };
      let m = /^M(\d+)$/.exec(t);
      if (m) {
        const l = G.MZ_LEVELS.findIndex(L => Math.round(L * 100) === +m[1]);
        if (l < 0) throw new Error(`no MZI setting ${m[1]}%`);
        return { t: 'm', v: 0, l };
      }
      m = /^([BYP])([→↓←↑])$/.exec(t);
      if (m) return { t: 'r', k: 'BYP'.indexOf(m[1]), v: G.RING.findIndex(R => R.drop === ARROW.indexOf(m[2])) };
      throw new Error(`unknown solution token "${t}"`);
    });
  });
}
// check a stored solution with the game's own trace(), and that it sticks to the level's parts
function checkSolution(G, rows) {
  const grid = parseSolution(G, rows);
  const { det } = G.trace(grid);
  const bad = G.DETS.map((D, i) => G.hit(det[i], D.w) ? null : `circle on row ${D.row} gets [${det[i].map(v => +v.toFixed(3))}], wants [${D.w}]`).filter(Boolean);
  const need = {};
  for (const c of grid.flat()) if (c) { const k = partKey(c); need[k] = (need[k] || 0) + 1; }
  for (const [k, n] of Object.entries(need)) if (n > (G.PUZZLE.parts[k] || 0)) bad.push(`uses ${n} × ${k}, the level gives ${G.PUZZLE.parts[k] || 0}`);
  return bad;
}

// Find each level's { ... } in levels.js (skipping comments and strings), so a
// solution can be written into it without touching anything else in the file.
function levelSpans(src) {
  const start = src.indexOf('[', src.indexOf('const PUZZLES')) + 1, spans = [];
  let depth = 0, from = -1;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (ch === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i) + 1; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { i = src.indexOf(ch, i + 1); continue; }
    if (ch === '{' || ch === '[') { if (depth === 0 && ch === '{') from = i; depth++; }
    else if (ch === '}' || ch === ']') {
      if (depth === 0) { spans.end = i; break; }                // end of PUZZLES: its closing ]
      depth--;
      if (depth === 0 && ch === '}') spans.push([from, i + 1]);
    }
  }
  return spans;
}
// Reorder the levels in levels.js. order lists the old level numbers
// (1-based) in their new order. Each level keeps the comment lines above it
// and anything after it on its own line; the rest of the file is untouched.
function reorderLevels(src, order) {
  const spans = levelSpans(src);
  if (spans.end === undefined || order.length !== spans.length) throw new Error("can't reorder levels.js");
  const lineEnd = i => { const k = src.indexOf('\n', i); return k < 0 ? src.length : k + 1; };
  const first = lineEnd(src.indexOf('[', src.indexOf('const PUZZLES')));
  const starts = [first, ...spans.map(([, b]) => Math.min(lineEnd(b), spans.end))];
  const chunks = spans.map(([a, b], i) => {
    let c = src.slice(starts[i], starts[i + 1]);
    const objEnd = b - starts[i];
    if (!/^\s*,/.test(c.slice(objEnd))) c = c.slice(0, objEnd) + ',' + c.slice(objEnd);   // every level ends with a comma
    if (!c.endsWith('\n')) c += '\n';
    return c;
  });
  return src.slice(0, first) + order.map(n => chunks[n - 1]).join('') + src.slice(starts[spans.length]);
}
// add level entries (text) at the end of PUZZLES in levels.js, however the
// file is laid out; returns the new file text
function appendLevels(src, text) {
  const spans = levelSpans(src);
  if (spans.end === undefined) throw new Error("can't find the end of PUZZLES in levels.js");
  let before = src.slice(0, spans.end).replace(/\s*$/, '');
  if (spans.length && !before.endsWith(',') && !before.endsWith('[')) before += ',';   // comma after the last level
  return before + '\n' + text + '\n' + src.slice(spans.end);
}
// write a solution into level n (1-based) of levels.js, replacing any old one
function saveSolution(n, rows) {
  let src = fs.readFileSync(levelsPath, 'utf8');
  const [a, b] = levelSpans(src)[n - 1];
  let obj = src.slice(a, b);
  const block = 'solution: [\n' + rows.map(r => `      '${r}',`).join('\n') + '\n    ]';
  const k = obj.indexOf('solution:');
  if (k >= 0) {                                                 // replace the old one
    const open = obj.indexOf('[', k);
    let d = 0, e = open;
    for (; e < obj.length; e++) { if (obj[e] === '[') d++; else if (obj[e] === ']' && --d === 0) break; }
    obj = obj.slice(0, k) + block + obj.slice(e + 1);
  } else {
    obj = obj.replace(/\s*}$/, `,\n    ${block} }`);
  }
  fs.writeFileSync(levelsPath, src.slice(0, a) + obj + src.slice(b));
}

// ---------------------------------------------------------------------------
// CP-SAT engine (cpsat_solver.py, Google OR-Tools)
// ---------------------------------------------------------------------------
// The rules sent to the model are worked out here from the game's own
// behave(): for every part, in every rotation and setting, how much of each
// colour coming in on each side goes out of each side.
const { spawnSync } = require('child_process');
// Python goes by different names: python3 (Mac/Linux), py or python (Windows).
// Use the first one that has OR-Tools installed; set PYTHON to choose one.
const PY = [process.env.PYTHON, 'python3', 'py', 'python'].filter(Boolean)
  .find(cmd => spawnSync(cmd, ['-c', 'import ortools'], { encoding: 'utf8' }).status === 0) || 'python3';
const hasCpsat = () => spawnSync(PY, ['-c', 'import ortools'], { encoding: 'utf8' }).status === 0;

function rulesFor(G) {
  const parts = G.PUZZLE.parts, options = [];
  const add = (key, part) => options.push({
    key, part,
    M: [0, 1, 2, 3].map(e => {
      const M = [0, 1, 2, 3].map(() => [0, 0, 0]);
      for (let k = 0; k < 3; k++) {
        const unit = [0, 0, 0]; unit[k] = 1;
        for (const o of G.behave(part, e, unit)) if (o.s >= 0) M[o.s][k] += o.p[k];
      }
      return M;
    }),
    ports: G.PORTS(part),
  });
  G.WG.forEach((_, v) => add('w', { t: 'w', v }));
  if (parts.c) G.CP.forEach((_, v) => add('c', { t: 'c', v }));
  if (parts.m) G.MZ_PORTS.forEach((_, v) => G.MZ_LEVELS.forEach((_, l) => add('m', { t: 'm', v, l })));
  for (let k = 0; k < 3; k++) if (parts['r' + k]) G.RING.forEach((_, v) => add('r' + k, { t: 'r', v, k }));
  return { cols: G.COLS, rows: G.ROWS, laserRow: G.LASER_ROW, parts: { w: 0, ...parts },
           dets: G.DETS.map(D => ({ row: D.row, w: D.w })), options };
}

function solveCpsat(n, maxSolutions, timeLimit, threads = 8) {
  const G = loadLevel(n), rules = rulesFor(G), t0 = Date.now();
  const forbid = [];
  let branches = 0;
  for (let attempt = 0; attempt < 6; attempt++) {
    const left = Math.max(1, timeLimit - (Date.now() - t0) / 1000);
    const r = spawnSync(PY, [path.join(__dirname, 'cpsat_solver.py')], {
      input: JSON.stringify({ rules, maxSolutions, time: left, forbid, workers: threads }), encoding: 'utf8', maxBuffer: 1 << 30 });
    if (r.status !== 0) throw new Error('cpsat_solver.py failed:\n' + r.stderr);
    const out = JSON.parse(r.stdout);
    branches += out.branches;
    // turn boards back into parts, and check each one with the game's trace()
    const sols = [], bad = [];
    for (const { board, lit } of out.solutions) {
      const grid = [];
      for (let y = 0; y < G.ROWS; y++)
        grid.push(board.slice(y * G.COLS, (y + 1) * G.COLS).map(i => i >= 0 ? { ...rules.options[i].part } : null));
      const { det } = G.trace(grid);
      if (G.DETS.every((D, i) => G.hit(det[i], D.w))) sols.push({ grid, lit }); else bad.push(board);
    }
    // If the model's best boards don't actually work in the game (it can't see
    // the game's cut-off for very faint light, for example), rule them out and
    // ask again; the fewest-waveguide count may then go up.
    if ((out.status === 'complete' || out.status === 'capped') && !sols.length && bad.length) { forbid.push(...bad); continue; }
    return { G, sols, W: out.fewest, status: out.status, rejected: forbid.length + bad.length,
             branches, secs: (Date.now() - t0) / 1000 };
  }
  return { G, sols: [], W: null, status: 'notproven', rejected: forbid.length, branches, secs: (Date.now() - t0) / 1000 };
}

// ---------------------------------------------------------------------------
// analyse one level: solve it and work out the difficulty numbers
// ---------------------------------------------------------------------------
// The search engine tries 0 waveguides, then 1, then 2, ...; the first count
// that works is the fewest the level needs, and every solution with that many
// is found (the "tightest" solutions). The cpsat engine minimises directly.
// engine: 'search' (built-in backtracking), 'cpsat' (OR-Tools), or 'auto': the
// search first, for up to `quick` seconds (it's much faster on small levels),
// then CP-SAT if the search didn't finish (it's much faster on big ones).
function analyze(lv, { engine, maxSolutions = 20000, timeLimit = 300, quick = 20, threads = 8, log = () => {} } = {}) {
  const G0 = loadLevel(lv), parts = G0.PUZZLE.parts, given = parts.w || 0, t0 = Date.now();
  let R = null, effort = 0, W = 0, engineUsed = engine;
  if (engine === 'search' || engine === 'auto') {
    const limit = engine === 'auto' ? Math.min(quick, timeLimit) : timeLimit;
    for (; W <= given; W++) {
      const left = limit - (Date.now() - t0) / 1000;
      R = solve(lv, maxSolutions, Math.max(1, left), W);
      effort += R.nodes;
      if (R.sols.length || R.stopped) break;
    }
    if (R.stopped === 'max') { R.capped = true; R.stopped = null; }     // stopped counting, not unfinished
    engineUsed = 'search';
    if (engine === 'auto' && R.stopped) { R = null; effort = 0; W = 0; }  // didn't finish in time: hand over
  }
  if (!R) {
    engineUsed = 'cpsat';
    const C = solveCpsat(lv, maxSolutions, Math.max(1, timeLimit - (Date.now() - t0) / 1000), threads);
    R = { G: C.G, sols: C.sols, capped: C.status === 'capped',
          stopped: ['complete', 'unsolvable', 'capped'].includes(C.status) ? null : C.status };
    W = C.W; effort = C.branches;
    if (C.rejected) log(`(${C.rejected} boards from the model failed the game's own check and were dropped)`);
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const tf = targetFeatures(G0);
  if (!R.sols.length) return { solvable: R.stopped ? null : false, used: engineUsed, row: { 'fewest wg': R.stopped ? '?' : 'unsolvable', ...tf, engine: engineUsed }, secs };
  if (W === null) W = Math.min(...R.sols.map(sol => sol.grid.flat().filter(c => c && c.t === 'w').length));
  const info = R.sols.map(sol => describe(R.G, sol)), more = R.stopped || R.capped ? '+' : '';
  const cores = new Set(info.map(d => d.core));
  const coreGiven = Object.entries(parts).filter(([k]) => k !== 'w').reduce((a, [, v]) => a + v, 0);
  const used = Math.max(...info.map(d => d.c + d.m + d.r));
  // the easiest tightest solution: the player only has to find one
  const easy = info.reduce((a, d) => d.concepts < a.concepts ? d : a);
  const row = {
    'fewest wg': W,                                  // fewest waveguides that can solve it
    slack: given - W,                                // spare waveguides the player gets
    'spare parts': coreGiven - used,                 // other parts the tightest solutions don't need
    solutions: R.sols.length + more,                 // tightest solutions (distinct boards)
    layouts: cores.size + more,                      // ...counting only where the non-waveguide parts go
    techniques: easy.techniques,                     // what the easiest tightest solution uses
    merges: easy.merges,
    chained: easy.chained,
    depth: easy.depth,
    levels: tf.levels,
    uneven: tf.uneven,
    engine: engineUsed,                              // which engine solved it
    effort: R.stopped ? '-' : +Math.log10(effort + 1).toFixed(1),   // log10 of boards tried (search) or branches (cpsat)
    secs,
  };
  if (!R.stopped) row.score = score(easy, tf, row.slack, cores.size);
  return { solvable: true, complete: !R.stopped, row, R, info, easy, W, effort, used: engineUsed, secs };
}
// one rough number to rank levels by (higher = harder). A starting point:
// tune the weights once you have real solve rates.
// (Search effort isn't part of it: the two engines measure effort differently.)
function score(easy, tf, slack, layouts) {
  return +(3 * easy.merges + 2 * easy.chained + easy.splits + easy.dims + easy.depth
           + (tf.levels - 1) + tf.uneven + Math.max(0, 3 - slack)
           + 3 / Math.log2(layouts + 1)).toFixed(1);
}
const pickEngine = name => name || (hasCpsat() ? 'auto' : 'search');

module.exports = { loadLevel, analyze, score, describe, targetFeatures, drawSol, pickEngine, hasCpsat,
                   formatSolution, parseSolution, checkSolution, levelsPath, hasLevelsFile, appendLevels, reorderLevels };

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
if (require.main === module) {
  const maxSolutions = +O.max, timeLimit = +O.time, show = +O.show;
  const engine = pickEngine(O.engine);
  if (engine === 'search' && !O.engine) console.log('(OR-Tools not found, using the built-in search. pip install ortools for the fast solver.)');
  const only = POS.filter(x => /^\d+$/.test(x)).map(Number);
  const levels = only.length ? only : Array.from({ length: NLEVELS }, (_, i) => i + 1);
  const table = [];

  // --check: verify the solutions stored in levels.js (instant, no solving)
  if (O.check) {
    let fails = 0;
    for (const n of levels) {
      const G = loadLevel(n), rows = G.PUZZLE.solution;
      if (!rows) { console.log(`level ${n}: no solution stored`); continue; }
      let bad;
      try { bad = checkSolution(G, rows); } catch (e) { bad = [e.message]; }
      if (bad.length) fails++;
      console.log(`level ${n}: ${bad.length ? 'WRONG: ' + bad.join('; ') : 'ok'}`);
    }
    process.exit(fails ? 1 : 0);
  }
  const { save, sort } = O;
  if (sort && !hasLevelsFile) { console.log('--sort needs levels.js next to index.html'); process.exit(1); }
  if (sort && only.length) { console.log('--sort solves every level, so give no level numbers'); process.exit(1); }
  if (save && !hasLevelsFile) { console.log('--save needs levels.js next to index.html'); process.exit(1); }

  for (const n of levels) {
    console.log(`\n=== level ${n}  parts ${JSON.stringify(loadLevel(n).PUZZLE.parts)}`);
    const A = analyze(n, { engine, maxSolutions, timeLimit, quick: +O.quick, log: console.log });
    table.push({ level: n, ...A.row });
    if (!A.solvable) {
      console.log(A.solvable === null ? `gave up after ${A.secs}s without a solution`
                                      : `NO SOLUTION: this level can't be solved with these parts (${A.secs}s)`);
      continue;
    }
    const row = A.row;
    console.log(`fewest waveguides ${A.W} (slack ${row.slack}), ${row.solutions} tightest solutions in ${row.layouts} layouts, ` +
                `uses ${row.techniques}, depth ${row.depth}, solved by ${A.used}, ` +
                `${A.secs}s` + (A.complete ? '' : '  [stopped early]'));
    A.R.sols.slice(0, show).forEach(sol => console.log('\n' + drawSol(A.R.G, sol)));
    if (save) {                                        // store the easiest tightest solution in levels.js
      saveSolution(n, formatSolution(A.R.G, A.R.sols[A.info.indexOf(A.easy)].grid));
      console.log(`(solution saved to levels.js)`);
    }
  }

  if (table.length > 1) {
    console.log('\n=== summary (score: higher = harder)');
    console.table(table);
  }

  // --sort: reorder levels.js from easiest to hardest. Levels without a score
  // (unsolvable, or the solver gave up) go at the end, in their current order.
  if (sort) {
    const scored = table.filter(r => typeof r.score === 'number').sort((a, b) => a.score - b.score || a.level - b.level);
    const order = [...scored.map(r => r.level), ...table.filter(r => typeof r.score !== 'number').map(r => r.level)];
    fs.writeFileSync(levelsPath, reorderLevels(fs.readFileSync(levelsPath, 'utf8'), order));
    console.log('\nlevels.js reordered, easiest first (new level: old level, score):');
    order.forEach((old, i) => { const r = table.find(t => t.level === old); console.log(`  ${String(i + 1).padStart(2)}: level ${old}, ${r.score ?? 'no score'}`); });
  }
}
