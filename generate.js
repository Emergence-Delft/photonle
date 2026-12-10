#!/usr/bin/env node
// photonle level generator: makes new levels of a chosen difficulty, whose
// solution uses the techniques you ask for.
//
//   node generate.js --difficulty hard
//   node generate.js --score 15 --uses merge,dim
//   node generate.js --difficulty medium --avoid merge --slack 4 --count 3
//   node generate.js --difficulty expert --uses merge --chained 1 --add
//
// Options
//   --difficulty easy|medium|hard|expert   score band (easy < 8, medium 8-13,
//                                           hard 13-19, expert 19+; the current
//                                           levels score 6.5 to 24)
//   --score S [--tolerance T]              or aim at a score, ± T (default 1.5)
//   --uses a,b      techniques the easiest solution must use:
//                   split, dim, rings, merge, merge→merge (or "chain")
//   --avoid a,b     techniques the easiest solution must not use
//   --merges N      at least N merges in the easiest solution
//   --chained N     at least N chained merges (a merge feeding another merge)
//   --depth N       light passes through at least N parts to reach some circle
//   --max-layouts N at most N different layouts of the tightest solutions
//                   (1 = a single way to place the parts)
//   --targets N     number of circles (default 3)
//   --slack N       spare waveguides to give beyond the fewest needed (default 2)
//   --count N       how many levels to make (default 1)
//   --tries N       give up after checking this many candidates with the solver (default 40)
//   --seed N        random seed, to get the same levels again
//   --engine auto|cpsat|search, --time S   solver and seconds per candidate (default 120)
//   --jobs N        candidates checked at the same time (default: number of CPU cores)
//   --add           append the levels, with a solution, to levels.js
//
// How it works
//   1. Plant a solution: build a random circuit by following the light from
//      the laser and placing random parts where it goes, steered towards the
//      techniques you asked for (e.g. sending beams back into couplers to make
//      merges). Then strip out every part whose removal doesn't change what
//      comes out on the right, so every part matters.
//   2. Whatever light leaves on the right becomes the circles' targets, and the
//      parts the circuit used (plus spare waveguides) become the level's parts.
//   3. Solve it with solver.js. The player may find an easier way than the
//      planted one, so the level is judged by its easiest solution: it's kept
//      only if that solution's score and techniques match what you asked for.
"use strict";
const fs = require('fs'), path = require('path');
const S = require('./solver.js');

// ---------------------------------------------------------------------------
// options
// ---------------------------------------------------------------------------
const str = (def) => ({ type: 'string', default: def });
const { values: O } = require('util').parseArgs({ options: {         // an unknown option is an error
  difficulty: str('medium'), score: { type: 'string' }, tolerance: str('1.5'), uses: str(''), avoid: str(''),
  merges: str('0'), chained: str('0'), depth: str('0'), 'max-layouts': str('Infinity'), targets: str('3'), slack: str('2'),
  count: str('1'), tries: str('40'), seed: { type: 'string' }, engine: { type: 'string' }, time: str('120'),
  jobs: { type: 'string' }, add: { type: 'boolean' }, worker: { type: 'boolean' } } });
const list = name => O[name].split(',').map(t => t.trim()).filter(Boolean)
  .map(t => t === 'chain' || t === 'chained' || t === 'merge->merge' ? 'merge→merge' : t);
const BANDS = { easy: [0, 8], medium: [8, 13], hard: [13, 19], expert: [19, 99] };
let band;
if (O.score !== undefined) band = [+O.score - +O.tolerance, +O.score + +O.tolerance];
else band = BANDS[O.difficulty] || (() => { throw new Error('unknown --difficulty'); })();
const TECH = ['split', 'dim', 'rings', 'merge', 'merge→merge'];
const uses = list('uses'), avoid = list('avoid');
for (const t of [...uses, ...avoid]) if (!TECH.includes(t)) throw new Error(`unknown technique "${t}" (use ${TECH.join(', ')})`);
const want = {
  merges: Math.max(+O.merges, uses.includes('merge') ? 1 : 0, uses.includes('merge→merge') ? 2 : 0),
  chained: Math.max(+O.chained, uses.includes('merge→merge') ? 1 : 0),
  depth: +O.depth, maxLayouts: +O['max-layouts'], targets: +O.targets, slack: +O.slack,
};
if (want.chained && want.merges < 2) want.merges = 2;
if (avoid.includes('merge') && want.merges) throw new Error('can\'t both use and avoid merges');
const count = +O.count, tries = +O.tries, timeLimit = +O.time;
const engine = S.pickEngine(O.engine);
let seed = O.seed !== undefined ? +O.seed : Date.now() % 1e9;

// ---------------------------------------------------------------------------
// random numbers (seeded, so a run can be repeated)
// ---------------------------------------------------------------------------
function mulberry32(a) {
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
const rng = mulberry32(seed);
const pick = arr => arr[Math.floor(rng() * arr.length)];
function weighted(items) {          // [[value, weight], ...]
  const tot = items.reduce((a, [, w]) => a + w, 0);
  let r = rng() * tot;
  for (const [v, w] of items) { if ((r -= w) <= 0) return v; }
  return items[items.length - 1][0];
}

// ---------------------------------------------------------------------------
// light, the game's way
// ---------------------------------------------------------------------------
// While planting, the game is loaded with a circle on every row, so light
// leaving on any row is counted. trace() itself only reports the circles'
// rows, so this mirrors it (same queue, same faint-light cut-off) and also
// records every row's output and which sides of each cell light came in on.
const ALLROWS = S.loadLevel({ targets: { 0: [1, 1, 1], 1: [1, 1, 1], 2: [1, 1, 1], 3: [1, 1, 1], 4: [1, 1, 1] }, parts: { w: 1 } });
const { COLS, ROWS, DX, DY, opp, LASER_ROW } = ALLROWS;
const EPS = 0.004;
function shine(G, grid) {
  const out = Array.from({ length: ROWS }, () => [0, 0, 0]), lit = Array(COLS * ROWS).fill(0);
  const q = [{ x: 0, y: LASER_ROW, d: 0, p: [1, 1, 1] }];
  let steps = 0;
  while (q.length && steps++ < 5000) {
    const b = q.shift();
    if (Math.max(...b.p) < EPS) continue;
    if (b.x < 0 || b.y < 0 || b.x >= COLS || b.y >= ROWS) {
      if (b.x === COLS && b.d === 0) b.p.forEach((v, k) => out[b.y][k] += v);
      continue;
    }
    if (!grid[b.y][b.x]) continue;
    lit[b.y * COLS + b.x] |= 1 << opp(b.d);
    for (const o of G.behave(G.oriented(grid, b.x, b.y), opp(b.d), b.p))
      if (o.s >= 0) q.push({ x: b.x + DX[o.s], y: b.y + DY[o.s], d: o.s, p: o.p });
  }
  return { out, lit };
}
const sameOut = (a, b) => a.every((r, y) => r.every((v, k) => Math.abs(v - b[y][k]) < 1e-9));

// ---------------------------------------------------------------------------
// 1. plant a solution
// ---------------------------------------------------------------------------
const MAX = { w: 14, c: 3, m: 2, r: 2, core: 7 };
function plant() {
  const G = ALLROWS, grid = Array.from({ length: ROWS }, () => Array(COLS).fill(null));
  const used = { w: 0, c: 0, m: 0, r0: 0, r1: 0, r2: 0 };
  const core = () => used.c + used.m + used.r0 + used.r1 + used.r2;
  const wantMerge = want.merges > 0;
  // how keen to be on each kind of part
  const W = {
    w: 3,
    c: avoid.includes('split') && !wantMerge ? 0 : (wantMerge ? 2.5 : 1) + (uses.includes('split') ? 1 : 0),
    m: avoid.includes('dim') ? 0 : uses.includes('dim') ? 1.6 : .6,
    r: avoid.includes('rings') ? 0 : uses.includes('rings') ? 1.4 : .9,
  };
  const couplers = [];                    // cells holding couplers, to steer beams back into for merges
  const q = [{ x: 0, y: LASER_ROW, d: 0, p: [1, 1, 1], goal: null }];
  let steps = 0;
  const newGoal = () => {
    if (wantMerge && couplers.length && rng() < .6) return pick(couplers);
    return [COLS, Math.floor(rng() * ROWS)];          // the right edge, some row
  };
  while (q.length && steps++ < 400) {
    const b = q.shift();
    if (Math.max(...b.p) < EPS || b.x < 0 || b.y < 0 || b.x >= COLS || b.y >= ROWS) continue;
    const e = opp(b.d), here = grid[b.y][b.x];
    let c = here;
    if (!c) {
      // choose a part for this cell, or let the light go (more likely as the circuit grows)
      const stop = .03 + .035 * (used.w / 2 + core());
      const goal = b.goal || newGoal();
      const kinds = [['stop', stop]];
      if (used.w < MAX.w) kinds.push(['w', W.w]);
      if (used.c < MAX.c && core() < MAX.core) kinds.push(['c', W.c]);
      if (used.m < MAX.m && core() < MAX.core) kinds.push(['m', W.m]);
      if (core() < MAX.core) for (let k = 0; k < 3; k++) if (used['r' + k] < MAX.r) kinds.push(['r' + k, W.r / 3]);
      const kind = weighted(kinds.filter(([, w]) => w > 0));
      if (kind === 'stop') continue;
      if (kind === 'w') {
        // a waveguide, usually turned towards this beam's goal
        const opts = G.WG.map((g, v) => ({ v, g })).filter(o => o.g.includes(e)).map(o => {
          const out = o.g[0] === e ? o.g[1] : o.g[0], nx = b.x + DX[out], ny = b.y + DY[out];
          return { v: o.v, dist: Math.abs(goal[0] - nx) + Math.abs(goal[1] - ny) };
        });
        opts.sort((a, z) => a.dist - z.dist);
        c = { t: 'w', v: rng() < .75 ? opts[0].v : pick(opts).v };
        b.goal = goal;
      } else if (kind === 'c') { c = { t: 'c', v: Math.floor(rng() * 2) }; couplers.push([b.x, b.y]); }
      else if (kind === 'm') {
        const dimLevels = G.MZ_LEVELS.map((l, i) => i).filter(i => G.MZ_LEVELS[i] < 1);
        c = { t: 'm', v: G.MZ_PORTS.findIndex(pp => pp.includes(e)), l: rng() < .85 ? pick(dimLevels) : 0 };
      } else {
        const k = +kind[1];
        c = { t: 'r', k, v: pick(G.RING.map((R, v) => ({ R, v })).filter(o => o.R.bus.includes(e))).v };
      }
      grid[b.y][b.x] = c;
      used[c.t === 'r' ? 'r' + c.k : c.t]++;
    }
    for (const o of G.behave(c, e, b.p)) if (o.s >= 0)
      q.push({ x: b.x + DX[o.s], y: b.y + DY[o.s], d: o.s, p: o.p,
               goal: c.t === 'w' ? b.goal : null });            // a new branch picks its own goal
  }
  // strip out every part that doesn't change what comes out on the right
  let base = shine(G, grid).out;
  for (let changed = true; changed;) {
    changed = false;
    for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) {
      const c = grid[y][x]; if (!c) continue;
      grid[y][x] = null;
      if (sameOut(shine(G, grid).out, base)) { changed = true; continue; }
      grid[y][x] = c;
    }
  }
  return grid;
}

// ---------------------------------------------------------------------------
// 2. turn a planted circuit into a level
// ---------------------------------------------------------------------------
const onGrid = v => Math.abs(v * 8 - Math.round(v * 8)) < 1e-9;       // a multiple of 1/8
function toLevel(grid) {
  const { out } = shine(ALLROWS, grid);
  const rows = out.map((p, y) => ({ y, p })).filter(r => Math.max(...r.p) > EPS);
  if (rows.length !== want.targets) return null;
  if (!rows.every(r => r.p.every(onGrid))) return null;                 // only ½, ¼, ⅛ ... amounts
  const targets = {}; rows.forEach(r => targets[r.y] = r.p.map(v => +v.toFixed(4)));
  const parts = {};
  for (const c of grid.flat()) if (c) { const k = c.t === 'r' ? 'r' + c.k : c.t; parts[k] = (parts[k] || 0) + 1; }
  const puzzle = { targets, parts: { w: parts.w || 0, ...parts } };
  // check it with the game loaded for real (MZIs turn to fit, which can depend
  // on where the circles are)
  const G = S.loadLevel(puzzle);
  const { det } = G.trace(grid);
  if (!G.DETS.every((D, i) => G.hit(det[i], D.w))) return null;
  return { puzzle, G, planted: { grid, lit: shine(G, grid).lit } };
}

// quick check on the planted solution, before spending time on the solver:
// the easiest solution can only be easier than this one
function plantedOk(L) {
  const d = S.describe(L.G, L.planted);
  if (d.merges < want.merges || d.chained < want.chained || d.depth < want.depth) return false;
  if (!uses.every(t => d.techniques.includes(t))) return false;
  const tf = S.targetFeatures(L.G);
  const est = S.score(d, tf, want.slack, 1);               // the most it could score
  return est >= band[0];
}

// ---------------------------------------------------------------------------
// 3. solve and judge
// ---------------------------------------------------------------------------
// Runs in a worker process, so it returns plain data (no game functions).
// Counting stops at 100 solutions: the score only uses the number of layouts
// through a term that hardly changes beyond a few dozen.
function judge(puzzle, threads) {
  const A = S.analyze(puzzle, { engine, timeLimit, maxSolutions: 100, threads });
  if (!A.solvable || !A.complete) return { ok: false, why: 'solver didn\'t finish' };
  const G = A.R.G, layouts = new Set(A.info.map(d => d.core)).size;
  const tf = S.targetFeatures(G), e = A.easy;
  const sc = S.score(e, tf, want.slack, layouts);
  const techs = e.techniques.split(', ').filter(Boolean);
  const why = [];
  if (sc < band[0] || sc > band[1]) why.push(`score ${sc}`);
  for (const t of uses) if (!techs.includes(t)) why.push(`no ${t}`);
  for (const t of avoid) if (techs.includes(t)) why.push(`uses ${t}`);
  if (e.merges < want.merges) why.push(`${e.merges} merges`);
  if (e.chained < want.chained) why.push(`${e.chained} chained`);
  if (e.depth < want.depth) why.push(`depth ${e.depth}`);
  if (layouts > want.maxLayouts) why.push(`${layouts} layouts`);
  const sol = A.R.sols[A.info.indexOf(e)];
  const { core, ...easy } = e;
  return { ok: !why.length, why: why.join(', '), sc, layouts, W: A.W, easy, secs: A.secs, used: A.used,
           puzzle: { targets: puzzle.targets, parts: { ...puzzle.parts, w: A.W + want.slack } },
           solution: S.formatSolution(G, sol.grid), drawing: S.drawSol(G, sol) };
}

// worker process: judge candidates sent by the main process
if (O.worker) {
  process.on('message', ({ id, puzzle, threads }) => {
    let res;
    try { res = judge(puzzle, threads); } catch (err) { res = { ok: false, why: 'error: ' + err.message }; }
    process.send({ id, res });
  });
  return;     // (module scope) don't run the main loop in a worker
}

// ---------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------
const fmt = v => v === 0 ? '0' : String(+v.toFixed(4)).replace(/^0\./, '.');
const ORDER = ['w', 'c', 'm', 'r0', 'r1', 'r2'];
function puzzleLine(p) {
  const t = Object.entries(p.targets).map(([r, w]) => `${r}: [${w.map(fmt).join(', ')}]`).join(', ');
  const parts = ORDER.filter(k => p.parts[k]).map(k => `${k}: ${p.parts[k]}`).join(', ');
  return `{ targets: { ${t} }, parts: { ${parts} } },`;
}
function comment(J) {
  const e = J.easy;
  return [`// generated (seed ${seed}): score ${J.sc}, uses ${e.techniques || 'nothing'}, ` +
          `${e.merges} merges (${e.chained} chained), depth ${e.depth}, fewest waveguides ${J.W}, ` +
          `${J.layouts} layout${J.layouts === 1 ? '' : 's'}`];
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
console.log(`making ${count} level${count === 1 ? '' : 's'}: score ${band[0]}–${band[1] === 99 ? '…' : band[1]}` +
            (uses.length ? `, uses ${uses.join(', ')}` : '') + (avoid.length ? `, avoids ${avoid.join(', ')}` : '') +
            `, ${want.targets} circles, ${want.slack} spare waveguides  [${engine}, seed ${seed}]`);
const made = [];
let checked = 0, planted = 0, inFlight = 0, exhausted = false;
const t0 = Date.now();
const seen = new Set();                     // candidates already sent, so none is checked twice
// plant until one passes the quick checks (cheap: thousands per second)
function nextCandidate() {
  for (let i = 0; i < 200000; i++) {
    planted++;
    const c = toLevel(plant());
    if (c && plantedOk(c) && !seen.has(puzzleLine(c.puzzle))) { seen.add(puzzleLine(c.puzzle)); return c; }
  }
  return null;
}

// Check candidates in parallel worker processes. The solver's own threads
// (CP-SAT) are shared out between the workers.
const os = require('os'), { fork } = require('child_process');
const cores = os.cpus().length, jobs = Math.max(1, Math.min(O.jobs !== undefined ? +O.jobs : cores, tries));
const threads = Math.max(1, Math.floor(cores / jobs));
const workers = Array.from({ length: jobs }, () => fork(__filename, [...process.argv.slice(2), '--worker']));
console.log(`checking ${jobs} candidate${jobs === 1 ? '' : 's'} at a time`);
const finish = () => new Promise(resolve => {
  let finished = false;
  const done = () => { if (!finished) { finished = true; resolve(); } };
  const pending = new Map();
  let nextId = 0;
  const feed = w => {
    // enough levels: stop now, without waiting for the candidates still being
    // checked (the workers are stopped afterwards)
    if (made.length >= count) { done(); return; }
    if (checked >= tries || exhausted) { if (!inFlight) done(); return; }
    const L = nextCandidate();
    if (!L) { exhausted = true; console.log('no more circuits with these properties turned up; try loosening the options'); if (!inFlight) done(); return; }
    checked++; inFlight++;
    const id = nextId++;
    pending.set(id, { n: checked, line: puzzleLine(L.puzzle) });
    w.send({ id, puzzle: L.puzzle, threads });
  };
  for (const w of workers) {
    w.on('message', ({ id, res }) => {
      inFlight--;
      const { n, line } = pending.get(id); pending.delete(id);
      if (made.length >= count) { /* already have enough */ }
      else if (!res.ok) console.log(`candidate ${n}: ${line} rejected (${res.why})`);
      else { console.log(`candidate ${n}: ${line} kept, score ${res.sc}`); made.push(res); }
      if (made.length >= count) { done(); return; }
      feed(w);
    });
    feed(w);
  }
});

(async () => {
await finish();
workers.forEach(w => w.kill());

made.length = Math.min(made.length, count);
console.log(`\n${made.length} level${made.length === 1 ? '' : 's'} made from ${planted} planted circuits, ` +
            `${checked} checked with the solver, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
for (const J of made) {
  console.log('\n' + comment(J).join('\n') + '\n' + puzzleLine(J.puzzle));
  console.log('easiest solution:\n' + J.drawing);
}

if (O.add && made.length) {
  // into levels.js (with the easiest solution), or into index.html for an older
  // copy of the game that still keeps its levels there
  const file = S.hasLevelsFile ? S.levelsPath : path.join(__dirname, 'index.html');
  let src = fs.readFileSync(file, 'utf8');
  const entry = J => {
    const line = '  ' + puzzleLine(J.puzzle);
    if (!S.hasLevelsFile) return line;
    const rows = J.solution;
    return line.replace(/ },$/, ',\n    solution: [\n' + rows.map(r => `      '${r}',`).join('\n') + '\n    ] },');
  };
  const add = made.map(J => comment(J).map(l => '  ' + l).join('\n') + '\n' + entry(J)).join('\n');
  fs.writeFileSync(file, S.appendLevels(src, add));
  console.log(`\nadded to ${path.basename(file)} (now ${S.loadLevel(1).PUZZLES.length} levels; open ?level=N to try them)`);
}
process.exit(0);
})();
