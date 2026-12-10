//! photonle-search: the backtracking search from solver.js, in Rust.
//!
//! solver.js runs this program and talks to it in plain text, so it needs no
//! libraries. solver.js works out every part's light multipliers from the
//! game's own behave(), sends them here, and checks every board that comes
//! back with the game's own trace(). This program only does the searching.
//!
//! It is a faithful copy of solve() in solver.js: same order of decisions, same
//! pruning, same arithmetic, so it visits exactly the same boards (and reports
//! the same count), just faster.
//!
//! Input (whitespace-separated numbers):
//!   cols rows laser_row
//!   ndet, then per circle: row w0 w1 w2
//!   left[6]                      parts available: w c m r0 r1 r2
//!   ncand, then per candidate: kind, then for each entry side 0..3:
//!       nouts, then per exit: side m0 m1 m2 lo0 lo1 lo2
//!   time_limit_seconds max_leaves
//! Output:
//!   one line per finished board whose circles could all be satisfied:
//!     "leaf" then cols*rows candidate indices (-1 = empty), then cols*rows
//!     masks of the sides light came in on
//!   then "end <boards tried> <0 finished | 1 out of time | 2 hit max_leaves>"

use std::collections::HashMap;
use std::io::{self, BufWriter, Read, Write};
use std::time::Instant;

const EPS: f64 = 0.004;
const TOL: f64 = 0.02;
const MAX_STEPS: u32 = 2000;
const DX: [i32; 4] = [1, 0, -1, 0];
const DY: [i32; 4] = [0, 1, 0, -1];

// Fixed sizes, so copying a board (done at every branch) is a single block
// copy with no memory allocation. The game's board is 5×5 with up to 5 circles.
const MAXN: usize = 32;      // cells (the occupied-cells mask is 32 bits)
const MAXDET: usize = 5;     // circles
const MAXQ: usize = 24;      // beams waiting at empty cells (the game's levels need at most 12)

#[derive(Clone, Copy)]
struct Beam { x: i32, y: i32, d: i32, p: [f64; 3], lo: [f64; 3] }
const NOBEAM: Beam = Beam { x: 0, y: 0, d: 0, p: [0.0; 3], lo: [0.0; 3] };

#[derive(Clone, Copy)]
struct State {
    part: [i16; MAXN],     // candidate index per cell, -1 = no part
    dead: [u8; MAXN],      // sides where light was lost into this (empty) cell
    lit: [u8; MAXN],       // sides light came in on
    left: [i32; 6],
    q: [Beam; MAXQ],       // beams waiting at empty cells
    nq: usize,
    det: [[f64; 3]; MAXDET],    // light reaching each circle: most there could be
    det_lo: [[f64; 3]; MAXDET], // ... and least (MZIs at their dimmest)
    steps: u32,
    occ: u32,                // which cells hold a part
}
impl State {
    fn beams(&self) -> &[Beam] { &self.q[..self.nq] }
    fn push(&mut self, b: Beam) { assert!(self.nq < MAXQ, "too many beams"); self.q[self.nq] = b; self.nq += 1; }
    fn remove(&mut self, i: usize) -> Beam { let b = self.q[i]; self.q.copy_within(i + 1..self.nq, i); self.nq -= 1; b }
    fn insert_front(&mut self, b: Beam) { assert!(self.nq < MAXQ, "too many beams"); self.q.copy_within(0..self.nq, 1); self.q[0] = b; self.nq += 1; }
}

struct Exit { s: i32, m: [f64; 3], lo: [f64; 3] }

enum Step { Dead, Done, Choose }

struct Search {
    cols: i32, rows: i32, n: usize,
    det_w: Vec<[f64; 3]>, det_row: Vec<i32>, det_cell: Vec<usize>,
    fx: Vec<[Vec<Exit>; 4]>, kind: Vec<usize>, takes_mask: Vec<u8>,
    // beam bookkeeping, reused between calls
    kw: i32, nk: usize, kx: Vec<i32>, ky: Vec<i32>, kd: Vec<i32>,
    pp: Vec<f64>, plo: Vec<f64>, queued: Vec<u8>, ring: Vec<usize>,
    wp: Vec<f64>, wlo: Vec<f64>, waiting: Vec<u8>, wait_keys: Vec<usize>,
    // reach check
    far: i32, dist: Vec<i32>, dq: Vec<usize>, wt: Vec<u8>,
    dist_cache: HashMap<u32, Vec<u8>>, dbuf: Vec<u8>,
    // results
    nodes: u64, stopped: u8, t0: Instant, time_limit: f64, max_leaves: usize, leaves: usize,
    out: BufWriter<io::Stdout>,
}

fn peak(p: &[f64; 3]) -> f64 {
    if p[0] > p[1] { if p[0] > p[2] { p[0] } else { p[2] } } else if p[1] > p[2] { p[1] } else { p[2] }
}
fn opp(s: i32) -> i32 { (s + 2) % 4 }

impl Search {
    fn key_of(&self, x: i32, y: i32, d: i32) -> usize { (((y + 1) * self.kw + x + 1) * 4 + d) as usize }

    fn step(&mut self, st: &mut State) -> Step {
        let nk = self.nk;
        let (mut head, mut tail, mut count, mut dead) = (0usize, 0usize, 0usize, false);
        macro_rules! push {
            ($k:expr) => {{ let k = $k; if self.queued[k] == 0 { self.queued[k] = 1; self.ring[tail] = k; tail = if tail == nk { 0 } else { tail + 1 }; count += 1; } }};
        }
        for bi in 0..st.nq {
            let b = st.q[bi];
            let k = self.key_of(b.x, b.y, b.d);
            for i in 0..3 { self.pp[k * 3 + i] += b.p[i]; self.plo[k * 3 + i] += b.lo[i]; }
            push!(k);
        }
        self.wait_keys.clear();
        while count > 0 {
            let k = self.ring[head]; head = if head == nk { 0 } else { head + 1 }; count -= 1; self.queued[k] = 0;
            let p = [self.pp[k * 3], self.pp[k * 3 + 1], self.pp[k * 3 + 2]];
            let l = [self.plo[k * 3], self.plo[k * 3 + 1], self.plo[k * 3 + 2]];
            for i in 0..3 { self.pp[k * 3 + i] = 0.0; self.plo[k * 3 + i] = 0.0; }
            if dead { continue; }
            st.steps += 1;
            if st.steps > MAX_STEPS { continue; }
            if peak(&p) < EPS { continue; }
            let (x, y) = (self.kx[k], self.ky[k]);
            if x < 0 || y < 0 || x >= self.cols || y >= self.rows {
                let di = if x == self.cols && self.kd[k] == 0 { self.det_row[y as usize] } else { -1 };
                if di < 0 { continue; }
                let di = di as usize;
                let w = self.det_w[di];
                for i in 0..3 { st.det[di][i] += p[i]; st.det_lo[di][i] += l[i]; }
                if st.det_lo[di][0] > w[0] + TOL || st.det_lo[di][1] > w[1] + TOL || st.det_lo[di][2] > w[2] + TOL { dead = true; }
                continue;
            }
            let ci = (y * self.cols + x) as usize;
            let c = st.part[ci] as i32;
            if c < 0 {
                if self.waiting[k] == 0 { self.waiting[k] = 1; self.wait_keys.push(k); }
                for i in 0..3 { self.wp[k * 3 + i] += p[i]; self.wlo[k * 3 + i] += l[i]; }
                continue;
            }
            let e = opp(self.kd[k]);
            st.lit[ci] |= 1 << e;
            let nexits = self.fx[c as usize][e as usize].len();
            for oi in 0..nexits {
                let (s, m, ml) = { let o = &self.fx[c as usize][e as usize][oi]; (o.s, o.m, o.lo) };
                let q = [p[0] * m[0], p[1] * m[1], p[2] * m[2]];
                if q[0] <= 0.0 && q[1] <= 0.0 && q[2] <= 0.0 { continue; }
                let nkey = self.key_of(x + DX[s as usize], y + DY[s as usize], s);
                for i in 0..3 { self.pp[nkey * 3 + i] += q[i]; self.plo[nkey * 3 + i] += l[i] * ml[i]; }
                push!(nkey);
            }
        }
        st.nq = 0;
        for wi in 0..self.wait_keys.len() {
            let k = self.wait_keys[wi];
            st.push(Beam { x: self.kx[k], y: self.ky[k], d: self.kd[k],
                             p: [self.wp[k * 3], self.wp[k * 3 + 1], self.wp[k * 3 + 2]],
                             lo: [self.wlo[k * 3], self.wlo[k * 3 + 1], self.wlo[k * 3 + 2]] });
            for i in 0..3 { self.wp[k * 3 + i] = 0.0; self.wlo[k * 3 + i] = 0.0; }
            self.waiting[k] = 0;
        }
        if dead { return Step::Dead; }
        if st.nq == 0 { return Step::Done; }
        // not enough light left to fill the circles
        for k in 0..3 {
            let mut have = 0.0;
            for b in st.beams() { have += b.p[k]; }
            let mut need = 0.0;
            for j in 0..self.det_w.len() { need += f64::max(0.0, self.det_w[j][k] - st.det[j][k]); }
            if have < need - TOL { return Step::Dead; }
        }
        Step::Choose
    }

    fn bfs(&mut self, t: usize) {
        let n = self.n;
        for v in self.dist.iter_mut() { *v = 1 << 20; }
        let (mut h, mut tl) = (n + 1, n + 1);
        self.dist[t] = 0; self.dq[tl] = t; tl += 1;
        while h < tl {
            let ci = self.dq[h]; h += 1;
            let (x, y, dc) = (ci as i32 % self.cols, ci as i32 / self.cols, self.dist[ci]);
            for sd in 0..4 {
                let (nx, ny) = (x + DX[sd], y + DY[sd]);
                if nx < 0 || ny < 0 || nx >= self.cols || ny >= self.rows { continue; }
                let ni = (ny * self.cols + nx) as usize;
                let c = self.wt[ni] as i32;
                if dc + c < self.dist[ni] {
                    self.dist[ni] = dc + c;
                    if c != 0 { self.dq[tl] = ni; tl += 1; } else { h -= 1; self.dq[h] = ni; }
                }
            }
        }
    }

    // fills self.dbuf with the distances for this board's occupied cells
    fn circle_dists(&mut self, st: &State) {
        let n = self.n;
        let mask = st.occ;
        if let Some(d) = self.dist_cache.get(&mask) { self.dbuf.copy_from_slice(d); return; }
        for i in 0..n { self.wt[i] = if (mask >> i) & 1 == 1 { 0 } else { 1 }; }
        let nd = self.det_w.len();
        let mut d = vec![0u8; nd * n];
        for j in 0..nd {
            let t = self.det_cell[j];
            self.bfs(t);
            for i in 0..n { d[j * n + i] = self.dist[i].min(255) as u8; }
        }
        if self.dist_cache.len() > 300000 { self.dist_cache.clear(); }
        self.dbuf.copy_from_slice(&d);
        self.dist_cache.insert(mask, d);
    }

    fn too_far(&mut self, st: &State) -> bool {
        let parts_left: i32 = st.left.iter().sum();
        if parts_left >= self.far { return false; }
        self.circle_dists(st);
        let d = &self.dbuf;
        let (n, nd, cols) = (self.n, self.det_w.len(), self.cols);
        let mut short = [false; MAXDET * 3];
        for j in 0..nd { for k in 0..3 { short[j * 3 + k] = self.det_w[j][k] - st.det[j][k] > TOL; } }
        let filled = |j: usize| if st.part[self.det_cell[j]] >= 0 { 0 } else { 1 };
        // 1. per circle: the light that can reach it must cover what it still needs
        for j in 0..nd {
            if !(short[j * 3] || short[j * 3 + 1] || short[j * 3 + 2]) { continue; }
            let lim = parts_left - filled(j);
            let mut h = [0.0f64; 3];
            for b in st.beams() {
                if (d[j * n + (b.y * cols + b.x) as usize] as i32) <= lim { for i in 0..3 { h[i] += b.p[i]; } }
            }
            let (w, dj) = (self.det_w[j], st.det[j]);
            if h[0] < w[0] - dj[0] - TOL || h[1] < w[1] - dj[1] - TOL || h[2] < w[2] - dj[2] - TOL { return true; }
        }
        // 2. per colour: every circle short of it needs its end cell filled, and
        //    some light carrying that colour needs a path to the nearest of them
        for k in 0..3 {
            let (mut need, mut any) = (0, false);
            for j in 0..nd { if short[j * 3 + k] { any = true; need += filled(j); } }
            if !any { continue; }
            let mut best: i32 = 1 << 20;
            for b in st.beams() {
                if b.p[k] > EPS {
                    let ci = (b.y * cols + b.x) as usize;
                    for j in 0..nd { if short[j * 3 + k] && (d[j * n + ci] as i32) < best { best = d[j * n + ci] as i32; } }
                }
            }
            if need + best > parts_left { return true; }
        }
        false
    }

    fn leaf(&mut self, st: &State) {
        // could every circle be satisfied? (MZI settings are picked by solver.js)
        for j in 0..self.det_w.len() { for k in 0..3 { if st.det[j][k] < self.det_w[j][k] - TOL { return; } } }
        let mut line = String::from("leaf");
        for v in &st.part[..self.n] { line.push(' '); line.push_str(&v.to_string()); }
        for v in &st.lit[..self.n] { line.push(' '); line.push_str(&v.to_string()); }
        writeln!(self.out, "{}", line).unwrap();
        self.leaves += 1;
        if self.leaves >= self.max_leaves { self.stopped = 2; }
    }

    fn search(&mut self, st: &mut State) {
        if self.stopped != 0 { return; }
        self.nodes += 1;
        if self.nodes & 1023 == 0 && self.t0.elapsed().as_secs_f64() > self.time_limit { self.stopped = 1; return; }
        match self.step(st) {
            Step::Dead => return,
            Step::Done => { self.leaf(st); return; }
            Step::Choose => {}
        }
        if self.too_far(st) { return; }
        // decide for the brightest waiting beam first: mistakes with it fail soonest
        let mut bi = 0;
        for i in 1..st.nq { if peak(&st.q[i].p) > peak(&st.q[bi].p) { bi = i; } }
        if bi != 0 { let b = st.remove(bi); st.insert_front(b); }
        let (bx, by, bd) = (st.q[0].x, st.q[0].y, st.q[0].d);
        let ci = (by * self.cols + bx) as usize;
        let e = opp(bd);
        let dead = st.dead[ci];
        for j in 0..self.fx.len() {
            if self.stopped != 0 { break; }
            if self.takes_mask[j] & (1 << e) == 0 || st.left[self.kind[j]] <= 0 { continue; }
            if dead & self.takes_mask[j] != 0 { continue; }   // must still reject where light was lost
            let mut ns = *st;
            ns.part[ci] = j as i16; ns.dead[ci] = 0; ns.left[self.kind[j]] -= 1; ns.occ |= 1 << ci;
            self.search(&mut ns);
        }
        if self.stopped != 0 { return; }
        // leave empty: light lost here (this is the last branch, so reuse st).
        // Skip it if losing this beam leaves too little light for the circles:
        // that board would fail straight away anyway.
        for k in 0..3 {
            let mut have = 0.0;
            for b in st.beams() { have += b.p[k]; }
            have -= st.q[0].p[k];
            let mut need = 0.0;
            for j in 0..self.det_w.len() { need += f64::max(0.0, self.det_w[j][k] - st.det[j][k]); }
            if have < need - TOL { return; }
        }
        st.dead[ci] = dead | (1 << e);
        st.remove(0);
        self.search(st);
    }
}

fn main() {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).unwrap();
    let mut it = input.split_ascii_whitespace();
    let mut num = || -> f64 { it.next().expect("input ended early").parse().expect("bad number") };
    let (cols, rows, laser_row) = (num() as i32, num() as i32, num() as i32);
    let ndet = num() as usize;
    let mut det_w = Vec::new();
    let mut det_row = vec![-1i32; rows as usize];
    let mut det_cell = Vec::new();
    for j in 0..ndet {
        let r = num() as i32;
        det_w.push([num(), num(), num()]);
        det_row[r as usize] = j as i32;
        det_cell.push((r * cols + cols - 1) as usize);
    }
    let mut left = [0i32; 6];
    for v in left.iter_mut() { *v = num() as i32; }
    let ncand = num() as usize;
    let mut fx: Vec<[Vec<Exit>; 4]> = Vec::new();
    let mut kind = Vec::new();
    let mut takes_mask = Vec::new();
    for _ in 0..ncand {
        kind.push(num() as usize);
        let mut sides: [Vec<Exit>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
        let mut mask = 0u8;
        for e in 0..4 {
            let nouts = num() as usize;
            if nouts > 0 { mask |= 1 << e; }
            for _ in 0..nouts {
                let s = num() as i32;
                sides[e].push(Exit { s, m: [num(), num(), num()], lo: [num(), num(), num()] });
            }
        }
        fx.push(sides);
        takes_mask.push(mask);
    }
    let time_limit = num();
    let max_leaves = num() as usize;

    let n = (cols * rows) as usize;
    let kw = cols + 2;
    let nk = ((rows + 2) * kw * 4) as usize;
    let (mut kx, mut ky, mut kd) = (vec![0; nk], vec![0; nk], vec![0; nk]);
    for k in 0..nk { kd[k] = (k & 3) as i32; let c = (k >> 2) as i32; kx[k] = c % kw - 1; ky[k] = c / kw - 1; }
    let mut s = Search {
        cols, rows, n, det_w: det_w.clone(), det_row, det_cell, fx, kind, takes_mask,
        kw, nk, kx, ky, kd,
        pp: vec![0.0; nk * 3], plo: vec![0.0; nk * 3], queued: vec![0; nk], ring: vec![0; nk + 1],
        wp: vec![0.0; nk * 3], wlo: vec![0.0; nk * 3], waiting: vec![0; nk], wait_keys: Vec::new(),
        far: cols + rows - 1 + ndet as i32, dist: vec![0; n], dq: vec![0; 2 * n + 2], wt: vec![0; n],
        dist_cache: HashMap::new(), dbuf: vec![0; ndet * n],
        nodes: 0, stopped: 0, t0: Instant::now(), time_limit, max_leaves, leaves: 0,
        out: BufWriter::new(io::stdout()),
    };
    assert!(n <= MAXN && ndet <= MAXDET, "board too big for this build");
    let mut start = State {
        part: [-1; MAXN], dead: [0; MAXN], lit: [0; MAXN], left,
        q: [NOBEAM; MAXQ], nq: 0,
        det: [[0.0; 3]; MAXDET], det_lo: [[0.0; 3]; MAXDET], steps: 0, occ: 0,
    };
    start.push(Beam { x: 0, y: laser_row, d: 0, p: [1.0; 3], lo: [1.0; 3] });
    s.search(&mut start);
    writeln!(s.out, "end {} {}", s.nodes, s.stopped).unwrap();
    s.out.flush().unwrap();
}
