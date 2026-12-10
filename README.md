# photonle

A daily puzzle about light and photonic chip components. Play it at
https://emergence-delft.github.io/photonle/ (or `?level=N` for a specific level).

## Levels

The levels live in `levels.js`, which `index.html` loads before the game. Each
level has its targets, its parts, and one known solution drawn as a small grid:

```js
{ targets: { 0: [.5, .5, 0], 1: [.25, .25, .25], 2: [0, 0, .5] }, parts: { w: 5, c: 3, r0: 1, r1: 1 },
  solution: [
    '·    ·    ·    ┌    ─',
    '·    ·    ┌    ╱    ╱',
    '─    ─    Y↑   B↑   ╱',
    '·    ·    ·    ·    ·',
    '·    ·    ·    ·    ·',
  ] },
```

`─ │ ┘ └ ┌ ┐` are waveguides, `╱ ╲` couplers, `M100`/`M50`/`M25` an MZI at
that brightness, and a ring is its colour (`B`lue, `Y`ellow, `P`ink) plus the
side its colour drops out of (`↑ → ↓ ←`). The game ignores the solution; the
solver checks it. Note that anyone can read `levels.js` in the page source,
solutions included.

The game plays the levels in this order, one per day, starting again after the
last. `node solver.js --sort` puts them in order of difficulty score (each
level's comments move with it). Reordering changes which level is "today", and
level numbers in `?level=N` links.

```bash
node solver.js --check         # check every stored solution (instant)
node solver.js 12 --save       # solve level 12 and store its easiest solution
node solver.js --sort          # solve every level, then reorder levels.js easiest first
```

## Intro

New players start with a short intro before the daily levels: `INTRO` in
`levels.js`, after `PUZZLES`. Each step adds one idea (waveguides, bends,
rings, couplers, MZIs, merging) and has a `name` for the tutorial menu and a
`title` shown above the board; otherwise it's the same format as the daily
levels. A "next →" button appears once a step is solved, and the last one leads
to today's puzzle. Finishing the intro, or choosing daily or a level from the
archive, is remembered, so the intro only starts by itself on a first visit.
`?intro=N` opens step N.

The top right has three ways in: **daily** (today's level), **tutorial** (the
intro's steps) and **archive** (every level in `PUZZLES`, today's marked).

The intro is kept out of `PUZZLES`, so `--sort` never mixes it into the daily
rotation, and `--check` doesn't read it. To check its stored solutions with the
solver's own checker:

```bash
node -e "const S=require('./solver.js'),fs=require('fs'),vm=require('vm'),c={};vm.createContext(c);vm.runInContext(fs.readFileSync('levels.js','utf8')+';this.I=INTRO',c);c.I.forEach((L,i)=>console.log('intro',i+1,S.checkSolution(S.loadLevel({targets:L.targets,parts:L.parts}),L.solution).join('; ')||'ok'))"
```

## Solver

`solver.js` finds every way to solve each level and reports how hard it is.
It reads the light rules from `index.html` and the levels from `levels.js`, so
it always agrees with the game, and every solution is re-checked with the game's
own `trace()`.

It has two engines, and by default uses both:

- **search**: a built-in backtracking search that needs only Node. Very fast on
  small levels (often under a second), but it grows exponentially with the
  number of parts, so big levels can take hours.
- **cpsat**: a constraint model solved by Google OR-Tools CP-SAT
  (`cpsat_solver.py`). Needs Python 3 and `pip install ortools`. Takes 15–60
  seconds even on small levels, but every level, including the hardest, finishes
  within about 3 minutes, and it can prove a level is unsolvable.
  If the Rust version of the search is built (see below), it's used instead of
  the JavaScript one: the same search, about 6× faster.
- **auto** (the default when OR-Tools is installed): the search first, for up
  to 20 seconds (`--quick`), then CP-SAT if the search didn't finish. The
  search also hands over if light went round a loop for too long, since it
  can't trust its answer then.

```bash
pip install ortools
node solver.js                  # every level
node solver.js 10               # one level
node solver.js 3 7              # a few levels
node solver.js 10 --show 3      # also draw 3 of the solutions
node solver.js --engine cpsat   # one engine only: cpsat or search
node solver.js --time 600       # seconds per level before giving up (default 300)
```

It finds the fewest waveguides that can solve the level, then every solution
with exactly that many (the "tightest" solutions).

How the CP-SAT model works: every cell picks one option (empty, or a part in
one rotation and setting). Light is a whole-number flow per colour on every
side of every cell, in units of 1/1024 of the laser, which is exact because
every brightness in the game is a half, quarter, eighth and so on. Each part's
outputs are fixed multiples of its inputs (worked out from the game's
`behave()`), switched on only when the cell holds that part. Light leaving one
cell enters the next; each circle must get exactly what it wants. The MZI's
turn-to-fit-its-neighbours rule is built in, and parts that carry no light
aren't allowed (they'd be the same solution as an empty cell).

What the columns mean. "Easiest solution" is the tightest solution that asks
the least of the player, since they only need to find one.

| column | meaning |
|---|---|
| fewest wg | fewest waveguides that can solve the level |
| slack | spare waveguides the player gets beyond that |
| spare parts | other parts the tightest solutions don't need (red herrings) |
| solutions | number of tightest solutions |
| layouts | the same, counting only where the non-waveguide parts go |
| techniques | what the easiest solution uses: split (coupler copying one beam), dim (MZI below full), rings, merge (coupler combining two beams), merge→merge (a merge feeding another merge) |
| merges | couplers combining two beams in the easiest solution (the hardest idea in the game) |
| chained | merges that feed further merges on the way to one circle |
| depth | most parts (not waveguides) light passes through to reach any one circle |
| levels | different brightnesses the circles want (1, ½, ¼, ⅛): more halving to plan |
| uneven | circles wanting colours at different strengths, like ¼ blue + ½ yellow, which forces a merge |
| engine | which engine solved it |
| effort | how much searching it took: log10 of the boards tried (search) or the solver's branches (cpsat). Only compare levels solved by the same engine |
| score | a rough single number to rank levels by, higher = harder |

The score is

    3 × merges + 2 × chained + splits + dims + depth
    + (levels − 1) + uneven + (3 − slack, if positive)
    + 3 / log2(layouts + 1)

Search effort isn't in the score, because the two engines measure it
differently. It's a starting point: once you have real solve rates and times from players,
adjust the weights so the score matches them.

Parts the light never reaches don't count as different solutions.

### Faster search in Rust (optional)

`search-rs/` holds the same backtracking search written in Rust. It visits
exactly the same boards as the JavaScript version and finds the same
solutions, about 6× faster (a hard level: 16 s → 3 s). `solver.js` uses it
automatically once it's built, and falls back to JavaScript otherwise.

To build it once:

1. Install Rust from https://rustup.rs (on Windows, run `rustup-init.exe` and
   accept the default; it may ask to install the Visual Studio C++ build tools,
   which Rust needs to make Windows programs).
2. In a new terminal:
   ```bash
   cd search-rs
   cargo build --release
   ```

That makes `search-rs/target/release/photonle-search` (`.exe` on Windows).
Rebuild only if `search-rs/src/main.rs` changes. To use the JavaScript search
anyway, set the environment variable `PHOTONLE_NO_RUST=1`.

## Level generator

`generate.js` makes new levels of a chosen difficulty whose solution uses the
techniques you ask for. It uses the solver, so it needs the same setup.

```bash
node generate.js --difficulty hard                     # easy, medium, hard or expert
node generate.js --score 15 --uses merge,dim           # aim at a score (± 1.5)
node generate.js --difficulty medium --avoid merge --count 3
node generate.js --difficulty expert --uses chain --add   # add the result to levels.js
```

| option | meaning |
|---|---|
| `--difficulty` | score band: easy < 8, medium 8–13, hard 13–19, expert 19+ (the current levels score 6.5 to 24) |
| `--score S --tolerance T` | or aim at score S ± T (default 1.5) |
| `--uses a,b` | techniques the easiest solution must use: `split`, `dim`, `rings`, `merge`, `chain` (a merge feeding another merge) |
| `--avoid a,b` | techniques it must not use |
| `--merges N`, `--chained N`, `--depth N` | at least this many merges / chained merges / parts on the way to one circle |
| `--max-layouts N` | at most N ways to place the parts (1 = a single way) |
| `--targets N` | number of circles (default 3) |
| `--slack N` | spare waveguides beyond the fewest needed (default 2) |
| `--count N` | how many levels to make |
| `--tries N` | give up after checking this many candidates with the solver (default 40) |
| `--seed N` | random seed, to get the same levels again |
| `--jobs N` | candidates checked at the same time (default: number of CPU cores) |
| `--add` | append the levels, with their easiest solution, to `levels.js` |

How it works:

1. **Plant a solution.** It follows the light from the laser and places random
   parts where it goes, steered towards what you asked for (for merges, it
   steers beams back into couplers). Then it strips out every part that
   doesn't change what comes out on the right, so every part matters.
2. **Make it a level.** The light leaving on the right becomes the circles'
   targets (only amounts like ½, ¼, ⅛ are allowed), and the parts the circuit
   used, plus spare waveguides, become the level's parts.
3. **Judge it by its easiest solution.** The player might find an easier way
   than the planted one, so the level is solved with `solver.js` and kept only
   if the easiest tightest solution has the score and techniques you asked for.

Candidates are checked in parallel, one per CPU core. Small candidates take
the solver a second or two; big ones up to a couple of minutes. Very specific
requests take longer, and the generator prints why each candidate was rejected,
which shows which option to loosen.
