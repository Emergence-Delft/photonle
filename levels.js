// photonle levels, one per day in rotation (index.html loads this file first).
//
// Each level has:
//   targets:  circle row -> wanted brightness of [blue, yellow, pink]
//             (1 = the laser's full brightness; couplers halve, MZIs dim)
//   parts:    the level's parts (w waveguide, c coupler, m MZI, r0/r1/r2 rings;
//             0 blue, 1 yellow, 2 pink)
//   solution: one known solution, a row of the board per string, one token
//             per cell. The game doesn't use it; the solver checks it
//             (node solver.js --check) and writes it (node solver.js --save).
//               ·               empty
//               ─ │ ┘ └ ┌ ┐     waveguides (their shape)
//               ╱ ╲             couplers (the way the half-mirror leans)
//               M100 M50 M25    MZI at that brightness, in % (it turns by itself)
//               B↑ Y→ P↓ B←     ring: colour (Blue, Yellow, Pink), then the side
//                               its colour drops out of
//
// Anything here is visible to anyone who opens the page source, solutions included.
const PUZZLES = [
  { targets: { 1: [.25, 0, 0], 2: [0, .25, .25], 4: [.25, .25, .25] }, parts: { w: 12, c: 1, m: 1, r0: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ┌',
      '─    M50  ─    ╲    B↑',
      '·    ·    ·    └    ┐',
      '·    ·    ·    ·    └',
    ] },
  // couplers essential: blue is wanted in all three circles, so the light has to
  // be copied twice, and with no MZI the ½ / ¼ brightness can only come from couplers
  { targets: { 0: [.5, 0, .5], 2: [.25, .25, 0], 4: [.25, .25, .25] }, parts: { w: 14, c: 2, r1: 1, r2: 1 },
    solution: [
      '·    ·    ·    ·    ┌',
      '·    ·    ┌    Y↑   ┘',
      '─    ─    ╱    ╲    P↑',
      '·    ·    ·    │    ·',
      '·    ·    ·    └    ─',
    ] },
  { targets: { 1: [0, 0, 1], 2: [.5, 0, 0], 4: [0, 1, 0] },          parts: { w: 14, m: 1, r1: 1, r2: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ·    ┌    ─    ─',
      '─    ─    P↑   Y↓   M50',
      '·    ·    ·    └    ┐',
      '·    ·    ·    ·    └',
    ] },
  { targets: { 1: [.25, 0, 0], 2: [0, .25, .25], 3: [0, .5, 0] },    parts: { w: 11, c: 1, m: 2, r0: 1, r1: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ┌',
      '─    ─    ╲    M50  B↑',
      '·    ·    Y→   M100 ─',
      '·    ·    ·    ·    ·',
    ] },
  { targets: { 0: [.25, .25, 0], 2: [.25, 0, .25], 4: [0, .5, 0] },  parts: { w: 13, c: 1, m: 2, r1: 1, r2: 1 },
    solution: [
      '·    ·    ┌    P↓   M50',
      '·    ·    │    ·    ·',
      '─    ─    ╱    Y↓   M50',
      '·    ·    ·    └    ┐',
      '·    ·    ·    ·    └',
    ] },
  { targets: { 0: [.5, .5, .5], 2: [0, .25, .25], 4: [.25, 0, 0] },  parts: { w: 14, c: 1, m: 1, r0: 1 },
    solution: [
      '·    ·    ·    ·    ┌',
      '·    ·    ┌    ─    ┘',
      '─    ─    ╱    M50  B↓',
      '·    ·    ·    ·    │',
      '·    ·    ·    ·    └',
    ] },
  // hard: every technique at once, and no spare waveguides. Separate blue and
  // yellow, get rid of pink, dim yellow, merge it back with blue (½ blue + ¼ yellow
  // is uneven, so merging is the only way), then split the coupler's second output
  // into its colours with the yellow ring: ¼ yellow and ½ blue.
  { targets: { 2: [.5, .25, 0], 3: [0, .25, 0], 4: [.5, 0, 0] }, parts: { w: 8, c: 1, m: 1, r0: 1, r1: 1, r2: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ·    ┌    ─    ┐',
      '─    P↑   B↑   M50  ╲',
      '·    ·    ·    ·    Y→',
      '·    ·    ·    ·    └',
    ] },
    { targets: { 0: [.125, .375, 0], 1: [0, 0, .25], 2: [.25, .25, .25] }, parts: { w: 6, c: 3, r0: 1, r2: 2 },
    solution: [
      '·    ·    ┌    P↑   ╱',
      '·    ·    B→   ·    P→',
      '─    ─    ╱    ─    ╱',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
  // merging essential: ¼ blue + ½ yellow is an uneven mix, which no single branch of
  // white light can give (couplers and MZIs dim every colour equally). Blue has to be
  // separated, dimmed, and brought back into yellow's waveguide with a coupler.
  { targets: { 2: [.25, .5, 0], 3: [.25, .5, 0], 4: [0, 0, 1] }, parts: { w: 14, c: 1, m: 1, r0: 1, r2: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ·    ┌    M50  ┐',
      '─    ─    B↑   P↓   ╲',
      '·    ·    ·    │    └',
      '·    ·    ·    └    ─',
    ] },
  // generated (seed 517258958): score 14.5, uses split, rings, merge, 1 merges (0 chained), depth 5, fewest waveguides 4, 48 layouts
  { targets: { 1: [1, 0, 0], 3: [0, .5, .25], 4: [0, .5, .25] }, parts: { w: 6, c: 2, m: 1, r1: 2, r2: 2 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ┌    M100 Y↓   P↓',
      '─    ┘    ·    P→   ╱',
      '·    ·    ·    Y→   ╲',
      '·    ·    ·    ·    └',
    ] },
  // generated (seed 517258958): score 14.9, uses split, rings, merge, 1 merges (0 chained), depth 5, fewest waveguides 3, 8 layouts
  { targets: { 0: [0, .25, .25], 2: [.125, .25, .25], 3: [.5, 0, 0] }, parts: { w: 5, c: 3, m: 1, r0: 2, r1: 1 },
    solution: [
      '·    ·    ·    ·    ┌',
      '·    ·    ·    ·    B→',
      '─    M100 B↓   ╱    ╱',
      '·    ·    └    ╱    Y↑',
      '·    ·    ·    ·    ·',
    ] },
  // generated (seed 517258958): score 15, uses split, dim, rings, merge, 1 merges (0 chained), depth 4, fewest waveguides 3, 1 layout
  { targets: { 0: [0, .375, 0], 1: [0, .25, 0], 2: [.25, 0, .25] }, parts: { w: 5, c: 3, m: 1, r1: 2 },
    solution: [
      '·    ·    ·    Y→   ╱',
      '·    ·    ·    ╱    ╱',
      '─    ─    ─    Y↑   M25',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
  // generated (seed 517258958): score 15.3, uses split, dim, rings, merge, 1 merges (0 chained), depth 4, fewest waveguides 5, 4 layouts
  { targets: { 1: [.25, .125, .25], 2: [.25, .125, .25], 3: [.25, .25, .25] }, parts: { w: 7, c: 3, m: 1, r1: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ┌',
      '─    ╲    M50  Y↑   ╱',
      '·    └    ─    ─    ╱',
      '·    ·    ·    ·    ·',
    ] },
  // generated (seed 517258958): score 15.3, uses split, rings, merge, 1 merges (0 chained), depth 4, fewest waveguides 6, 4 layouts
  { targets: { 0: [.25, .25, .5], 1: [.125, .125, .25], 2: [.5, .5, 0] }, parts: { w: 8, c: 3, r2: 1 },
    solution: [
      '·    ·    ·    ┌    ─',
      '·    ·    ┌    ╱    ╱',
      '─    ─    ╱    P↑   ─',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
  // generated (seed 517258958): score 15.8, uses split, rings, merge, 1 merges (0 chained), depth 5, fewest waveguides 3, 12 layouts
  { targets: { 0: [0, .25, .125], 1: [0, .5, .25], 2: [0, 0, .5] }, parts: { w: 5, c: 3, r0: 1, r1: 1 },
    solution: [
      '·    ·    ·    ·    ╱',
      '·    ·    ·    ┌    ╱',
      '─    ─    B↑   ╱    Y↑',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
  // generated (seed 516809074): score 16.3, uses split, dim, rings, merge, 1 merges (0 chained), depth 5, fewest waveguides 3, 4 layouts
  { targets: { 1: [.25, .125, .25], 2: [.25, .125, .25], 3: [.25, 0, .25] }, parts: { w: 5, c: 3, m: 2, r1: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ┌',
      '─    M100 ╲    M50  ╱',
      '·    ·    └    Y↑   ╱',
      '·    ·    ·    ·    ·',
    ] },
  // split and reunite: take white apart into all three colours, then put it back
  // together as white. The top circle wants ½ blue + ½ yellow and no pink, and
  // there's no pink ring, so the blue and yellow rings must pull all of the blue
  // and yellow out of the laser light, leaving pure pink, and a coupler merges
  // blue and yellow again. A second coupler halves the pink (one half goes to the
  // pink circle). The third coupler merges that other pink half with the leftover
  // blue + yellow, which brings back white at ¼ (its second output is spare).
  // No spare waveguides: the rings sit right next to the couplers.
  { targets: { 0: [.5, .5, 0], 1: [.25, .25, .25], 2: [0, 0, .5] }, parts: { w: 5, c: 3, r0: 1, r1: 1 },
    solution: [
      '·    ·    ·    ┌    ─',
      '·    ·    ┌    ╱    ╱',
      '─    ─    Y↑   B↑   ╱',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
  // hardest: two MZIs, two chained merges, and a final circle wanting all three
  // colours at three different strengths (¼ blue, ½ yellow, ⅛ pink). Split white
  // into its colours; halve pink (MZI 1); merge it with blue (coupler 1). One of
  // coupler 1's outputs is halved again (MZI 2) for the top circle; the other merges
  // with full yellow (coupler 2) for the final circle. Coupler 2's second output
  // gives up its yellow to a second yellow ring. No spare waveguides.
  { targets: { 2: [.25, 0, .125], 3: [.25, .5, .125], 4: [0, .5, 0] }, parts: { w: 8, c: 2, m: 2, r0: 1, r1: 2 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ┌    ─    ┐    ·',
      'Y↓   B↑   M50  ╲    M50',
      '└    ─    ─    ╲    ─',
      '·    ·    ·    Y→   ─',
    ] },
]
;

// The intro: a few small levels that each add one idea, in this order. New
// players start here; the daily levels above come after. They're kept apart
// from PUZZLES so `node solver.js --sort` never mixes them in. Same format as
// above, plus a title shown above the board. (The solver's --check only reads
// PUZZLES; see the README for checking these.)
const INTRO = [
  { name: 'light', title: 'light travels along waveguides', targets: { 2: [1, 1, 1] }, parts: { w: 6 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
      '─    ─    ─    ─    ─',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
  { name: 'bends', title: 'waveguides bend to reach the circle', targets: { 0: [1, 1, 1] }, parts: { w: 9 },
    solution: [
      '·    ┌    ─    ─    ─',
      '·    │    ·    ·    ·',
      '─    ┘    ·    ·    ·',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
  { name: 'rings', title: 'a ring takes one colour out', targets: { 1: [1, 0, 0], 2: [0, 1, 1] }, parts: { w: 10, r0: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '┌    ─    ─    ─    ─',
      'B↑   ─    ─    ─    ─',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
  { name: 'couplers', title: 'a coupler splits light in two', targets: { 1: [.5, .5, .5], 2: [.5, .5, .5] }, parts: { w: 9, c: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ┌    ─    ─    ─',
      '─    ╱    ─    ─    ─',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
  { name: 'MZIs', title: 'an MZI dims the light (tap it)', targets: { 2: [.25, .25, .25] }, parts: { w: 5, m: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
      '─    M25  ─    ─    ─',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
  { name: 'merging', title: 'a coupler can also merge light', targets: { 2: [.5, .25, 0] }, parts: { w: 6, c: 1, m: 1, r0: 1, r2: 1 },
    solution: [
      '·    ·    ·    ·    ·',
      '┌    ─    ─    ┐    ·',
      'B↑   P↓   M50  ╲    ─',
      '·    ·    ·    ·    ·',
      '·    ·    ·    ·    ·',
    ] },
];
