#!/usr/bin/env python3
"""photonle level solver using Google OR-Tools CP-SAT.

Called by solver.js, which reads the game's rules out of index.html and sends
them here as JSON on stdin. Prints JSON on stdout. You don't normally run this
directly: use `node solver.js`.

The model
---------
* Every cell picks exactly one option: empty, or one part in one rotation /
  setting (the options and what each does to light come from the game).
* Light is a flow, per colour, on every side of every cell, in whole numbers:
  1 = 1/SCALE of the laser's brightness. All brightnesses in the game are
  halves, quarters, eighths..., so whole numbers are exact.
* A part's outputs are fixed multiples of its inputs (a coupler sends half of
  each input each way, a ring passes some colours and drops one, an MZI dims).
  These are linear equations, switched on only when the cell holds that part.
* Light leaving one cell is the light entering its neighbour. The laser feeds
  the left edge of its row; each circle must receive exactly what it wants;
  light leaving the board anywhere else is lost.
* MZIs turn to fit their neighbours in the game, so that rule is built in too.
* No part may sit where it carries no light (those are the same solution as
  leaving the cell empty).

It first finds the fewest waveguides that can solve the level, then lists every
solution with that many. solver.js checks each one with the game's own trace().
"""
import json, sys, time
from ortools.sat.python import cp_model

SCALE = 1024          # light unit: 1/1024 of the laser
D = 4                 # every multiplier in the game is a multiple of 1/4

DX, DY = [1, 0, -1, 0], [0, 1, 0, -1]   # sides: 0=E 1=S 2=W 3=N
opp = lambda s: (s + 2) % 4


def build(R, w_exact=None, forbid=()):
    C, Rw, LR = R["cols"], R["rows"], R["laserRow"]
    dets = {d["row"]: d["w"] for d in R["dets"]}
    opts = R["options"]                       # [{key, part, M[e][s][k], ports}]
    m = cp_model.CpModel()
    cells = [(x, y) for y in range(Rw) for x in range(C)]

    # which option each cell holds
    pick = {(x, y): [m.NewBoolVar(f"p{x}{y}_{i}") for i in range(len(opts))] for (x, y) in cells}
    empty = {c: m.NewBoolVar(f"e{c}") for c in cells}
    for c in cells:
        m.AddExactlyOne(pick[c] + [empty[c]])

    # how many of each part
    for key, n in R["parts"].items():
        idx = [i for i, o in enumerate(opts) if o["key"] == key]
        tot = sum(pick[c][i] for c in cells for i in idx)
        if key == "w" and w_exact is not None:
            m.Add(tot == w_exact)
        else:
            m.Add(tot <= n)
    wcount = sum(pick[c][i] for c in cells for i, o in enumerate(opts) if o["key"] == "w")

    # light flow, per cell side and colour
    fin = {(x, y, s, k): m.NewIntVar(0, SCALE, f"i{x}{y}{s}{k}") for (x, y) in cells for s in range(4) for k in range(3)}
    fout = {(x, y, s, k): m.NewIntVar(0, SCALE, f"o{x}{y}{s}{k}") for (x, y) in cells for s in range(4) for k in range(3)}
    for (x, y) in cells:
        for s in range(4):
            nx, ny = x + DX[s], y + DY[s]
            inside = 0 <= nx < C and 0 <= ny < Rw
            for k in range(3):
                if inside:
                    m.Add(fout[x, y, s, k] == fin[nx, ny, opp(s), k])
                else:
                    # light coming in from outside the board: only the laser
                    m.Add(fin[x, y, s, k] == (SCALE if (s == 2 and x == 0 and y == LR) else 0))
                    # light leaving at a circle must be exactly what it wants
                    if s == 0 and x == C - 1 and y in dets:
                        m.Add(fout[x, y, s, k] == round(dets[y][k] * SCALE))

    # what each part does to light
    for c in cells:
        x, y = c
        for k in range(3):
            for s in range(4):
                m.Add(fout[x, y, s, k] == 0).OnlyEnforceIf(empty[c])
        for i, o in enumerate(opts):
            M = o["M"]
            for k in range(3):
                for s in range(4):
                    terms = [(round(M[e][s][k] * D), fin[x, y, e, k]) for e in range(4) if M[e][s][k]]
                    m.Add(D * fout[x, y, s, k] == sum(a * v for a, v in terms)).OnlyEnforceIf(pick[c][i])
        # a part must carry some light out
        m.Add(sum(fout[x, y, s, k] for s in range(4) for k in range(3)) >= 1).OnlyEnforceIf(empty[c].Not())

    # MZIs lie along the axis with more connecting neighbours (horizontal on a tie)
    mz = [i for i, o in enumerate(opts) if o["part"]["t"] == "m"]
    if mz:
        def port(nx, ny, side):          # does the (non-MZI) part at (nx, ny) connect on `side`?
            if not (0 <= nx < C and 0 <= ny < Rw):
                return 0
            return sum(pick[nx, ny][i] for i, o in enumerate(opts) if o["part"]["t"] != "m" and side in o["ports"])
        for (x, y) in cells:
            h = port(x - 1, y, 0) + port(x + 1, y, 2) + (1 if (x == 0 and y == LR) else 0) + (1 if (x == C - 1 and y in dets) else 0)
            v = port(x, y - 1, 1) + port(x, y + 1, 3)
            for i in mz:
                if opts[i]["part"]["v"] == 1:
                    m.Add(v - h >= 1).OnlyEnforceIf(pick[x, y][i])
                else:
                    m.Add(h - v >= 0).OnlyEnforceIf(pick[x, y][i])

    # boards already ruled out (they failed the game's own check)
    for board in forbid:
        lits = [pick[cells[j]][i] if i >= 0 else empty[cells[j]] for j, i in enumerate(board)]
        m.AddBoolOr([l.Not() for l in lits])

    return m, cells, pick, empty, fin, wcount


def board_of(solver, cells, pick, empty, fin):
    board, lit = [], []
    for c in cells:
        x, y = c
        i = next((i for i, b in enumerate(pick[c]) if solver.Value(b)), -1)
        board.append(i)
        lit.append(sum(1 << s for s in range(4) if any(solver.Value(fin[x, y, s, k]) for k in range(3))))
    return board, lit


def main():
    req = json.load(sys.stdin)
    R, max_sols, tlimit = req["rules"], req.get("maxSolutions", 20000), req.get("time", 300)
    forbid = req.get("forbid", [])
    t0 = time.time()
    out = {"status": None, "fewest": None, "solutions": [], "branches": 0, "secs": 0}

    # 1. fewest waveguides
    m, cells, pick, empty, fin, wcount = build(R, forbid=forbid)
    m.Minimize(wcount)
    s = cp_model.CpSolver()
    s.parameters.max_time_in_seconds = tlimit
    s.parameters.num_workers = req.get("workers", 8)
    st = s.Solve(m)
    out["branches"] += s.NumBranches()
    if st == cp_model.INFEASIBLE:
        out["status"] = "unsolvable"
    elif st != cp_model.OPTIMAL:
        out["status"] = "timeout" if st == cp_model.UNKNOWN else "notproven"
        if st == cp_model.FEASIBLE:
            b, l = board_of(s, cells, pick, empty, fin)
            out["solutions"].append({"board": b, "lit": l})
    else:
        W = int(round(s.ObjectiveValue()))
        out["fewest"] = W
        # 2. every solution with that many waveguides
        m, cells, pick, empty, fin, _ = build(R, w_exact=W, forbid=forbid)
        s2 = cp_model.CpSolver()
        s2.parameters.enumerate_all_solutions = True
        s2.parameters.num_workers = 1       # enumeration needs a single worker
        s2.parameters.max_time_in_seconds = max(1, tlimit - (time.time() - t0))
        seen = set()

        class Collect(cp_model.CpSolverSolutionCallback):
            def on_solution_callback(self):
                b, l = board_of(self, cells, pick, empty, fin)
                if tuple(b) not in seen:
                    seen.add(tuple(b))
                    out["solutions"].append({"board": b, "lit": l})
                if len(out["solutions"]) >= max_sols:
                    self.StopSearch()

        st2 = s2.Solve(m, Collect())
        out["branches"] += s2.NumBranches()
        if len(out["solutions"]) >= max_sols:
            out["status"] = "capped"        # stopped counting at max_sols
        else:
            out["status"] = "complete" if st2 == cp_model.OPTIMAL else "partial"
    out["secs"] = round(time.time() - t0, 2)
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
