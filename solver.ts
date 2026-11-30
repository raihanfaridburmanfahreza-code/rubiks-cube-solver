// Two-phase solver (Kociemba's approach, implemented from scratch here):
// phase 1 brings the cube into the subgroup <U, D, R2, F2, L2, B2> with an
// IDA* search over the flip/twist/slice coordinates, phase 2 solves inside
// the subgroup over corner/edge/slice permutation coordinates. Both phases
// prune with the BFS distance tables from tables.ts.
//
// After a first complete solution is known, an improvement pass enumerates
// phase-1 prefixes by increasing length and completes each one with a
// phase-2 search bounded to beat the best total length so far.
//
// The whole search runs in several frames (see frames.ts): the cube viewed
// with each pair of faces as the U/D axis, and as its own inverse. Each
// frame has a different two-phase split, so the best solution over all
// frames is usually several moves shorter than any single frame's. All
// limits are deterministic node budgets, never the clock, so repeated
// runs of the entry produce byte-identical output.

import {
  cloneCube, applyMoves, isSolved, simplifyMoves, invertMove,
  solvedCube, copyCube, applyMoveInPlace,
} from './cube.ts';
import type { Cubie } from './cube.ts';
import {
  SLICE_N, SLICE_PERM_N, PHASE2_MOVES, meetKey,
  twistOf, flipOf, sliceOf, cornerPermOf, udEdgePermOf, slicePermOf,
} from './tables.ts';
import type { Tables } from './tables.ts';
import { FRAMES, FRAMES_DEEP, FRAMES_C } from './frames.ts';
import type { Frame } from './frames.ts';

const MAX_DEPTH1 = 12;
// Deterministic per-cube node budgets. Sweep A gives every frame a modest
// improvement budget; sweep B re-runs the plain frames with a deeper one
// when the best solution is still long.
const SWEEP_A_PHASE1_NODES = 1_200_000;
const SWEEP_A_PHASE2_NODES = 2_000_000;
const SWEEP_B_PHASE1_NODES = 3_000_000;
const SWEEP_B_PHASE2_NODES = 5_000_000;
// At or below these lengths a cube is at (or one move above) the best
// length this class of solver can expect, so searching further frames is
// not worth the node budget.
const STOP_SWEEP_A = 16;
const STOP_SWEEP_B = 17;
const RUN_SWEEP_B_FROM = 18;
// Bound-ordered depth-13 finisher for cubes still at 19+ after the main
// sweeps: a separate enumeration that visits phase-1 children in
// increasing-bound order, which reaches the fruitful deep prefixes far
// earlier than the fixed move order does.
const FINISHER_PHASE1_NODES = 4_500_000;
const FINISHER_PHASE2_NODES = 2_000_000;
const RUN_FINISHER_FROM = 20;
const STOP_FINISHER = 17;
// Total finisher nodes across the whole run (all instances share one
// Solver). The finisher is a lottery ticket per hard cube — it cracked
// one of four in development — so its total cost is capped; main.ts
// spends it in a second pass over the cubes that stayed long.
const FINISHER_RUN_ALLOWANCE = 9_500_000;

// Move-order pruning shared by both phases: never turn the same face twice
// in a row, and within a pair of opposite faces keep one canonical order
// (opposite turns commute, so no shortest solution is lost).
function moveAllowed(face: number, prevFace: number, prevPrevFace: number): boolean {
  if (face === prevFace) return false;
  if (prevFace >= 0 && face === prevPrevFace && Math.abs(face - prevFace) === 3) return false;
  if (prevFace >= 0 && face - prevFace === -3) return false;
  return true;
}

// Decodes a packed phase2Meet sequence (see tables.ts) into the given
// buffer, in the order the moves are applied to the solved cube, and
// returns its length. No allocation.
function unpackMeetInto(pack: number, buf: Int32Array): number {
  let n = 0;
  while (pack > 0) {
    const digit = pack % 11;
    buf[n++] = PHASE2_MOVES[digit - 1];
    pack = (pack - digit) / 11;
  }
  return n;
}

export class Solver {
  private tables: Tables;
  private path1: Int8Array = new Int8Array(32);
  private path2: Int8Array = new Int8Array(32);
  private nodes1 = 0;
  private nodes2 = 0;
  private budget1 = SWEEP_A_PHASE1_NODES;
  private budget2 = SWEEP_A_PHASE2_NODES;
  private aborted = false;

  constructor(tables: Tables) {
    this.tables = tables;
  }

  // Phase 1 lower bound from the two coordinate-pair pruning tables. (A
  // third twist/flip table was tried during development: its bound is
  // stronger, but the 4.5 MB table's cache misses made every search node
  // slower than the pruning saved, so it is not used.)
  private bound1(flip: number, twist: number, slice: number): number {
    const t = this.tables;
    return Math.max(
      t.pruneFlipSlice[flip * SLICE_N + slice],
      t.pruneTwistSlice[twist * SLICE_N + slice],
    );
  }

  // Phase 1 IDA*, first solution: returns the solution length when the goal
  // (all three coordinates at their solved values) is reached within
  // `depth`, else -1. The found moves are left in this.path1[0..length).
  private search1(
    depth: number, flip: number, twist: number, slice: number,
    prevFace: number, prevPrevFace: number, at: number,
  ): number {
    const t = this.tables;
    const h = this.bound1(flip, twist, slice);
    if (h === 0) return at;
    if (h > depth) return -1;
    for (let face = 0; face < 6; face++) {
      if (!moveAllowed(face, prevFace, prevPrevFace)) continue;
      for (let power = 0; power < 3; power++) {
        const m = face * 3 + power;
        this.path1[at] = m;
        const found = this.search1(
          depth - 1,
          t.flipMove[flip * 18 + m],
          t.twistMove[twist * 18 + m],
          t.sliceMove[slice * 18 + m],
          face, prevFace, at + 1,
        );
        if (found >= 0) return found;
      }
    }
    return -1;
  }

  // Phase 1 enumeration at one exact depth: calls visit() for every move
  // sequence of exactly `depth` moves that ends in the subgroup. Stops
  // early when the node budget is spent (this.aborted) or visit() returns
  // false.
  private enum1(
    depth: number, flip: number, twist: number, slice: number,
    prevFace: number, prevPrevFace: number, at: number,
    visit: () => boolean,
  ): boolean {
    if (this.aborted) return false;
    if (++this.nodes1 > this.budget1) {
      this.aborted = true;
      return false;
    }
    const t = this.tables;
    const h = this.bound1(flip, twist, slice);
    if (h > depth) return true;
    if (depth === 0) return h === 0 ? visit() : true;
    for (let face = 0; face < 6; face++) {
      if (!moveAllowed(face, prevFace, prevPrevFace)) continue;
      for (let power = 0; power < 3; power++) {
        const m = face * 3 + power;
        this.path1[at] = m;
        const keep = this.enum1(
          depth - 1,
          t.flipMove[flip * 18 + m],
          t.twistMove[twist * 18 + m],
          t.sliceMove[slice * 18 + m],
          face, prevFace, at + 1, visit,
        );
        if (!keep || this.aborted) return false;
      }
    }
    return true;
  }

  // Per-level scratch for the bound-ordered enumeration below: up to 18
  // children per node with their move and bound, plus an index array the
  // selection step permutes.
  private kidMove: Int32Array = new Int32Array(32 * 18);
  private kidH: Int32Array = new Int32Array(32 * 18);
  private kidIdx: Int32Array = new Int32Array(32 * 18);

  // Bound-ordered variant of enum1: same exact-depth enumeration and the
  // same node budget, but children are visited most-promising first
  // (increasing full phase-1 bound). Only (move, bound) pairs are stored
  // per child; coordinates are recomputed during the descent exactly as
  // in enum1, which keeps the per-node cost moderate. Under a budget
  // this reaches the short-phase-2 prefixes that the fixed order only
  // finds late.
  private enum1Ordered(
    depth: number, flip: number, twist: number, slice: number,
    prevFace: number, prevPrevFace: number, at: number,
    visit: () => boolean,
  ): boolean {
    if (this.aborted) return false;
    if (++this.nodes1 > this.budget1) {
      this.aborted = true;
      return false;
    }
    const t = this.tables;
    const h = this.bound1(flip, twist, slice);
    if (h > depth) return true;
    if (depth === 0) return h === 0 ? visit() : true;
    const base = at * 18;
    let n = 0;
    for (let face = 0; face < 6; face++) {
      if (!moveAllowed(face, prevFace, prevPrevFace)) continue;
      for (let power = 0; power < 3; power++) {
        const m = face * 3 + power;
        const f = t.flipMove[flip * 18 + m];
        const sl = t.sliceMove[slice * 18 + m];
        // Cheap half of the bound first: most children die here and
        // never pay for the twist lookup.
        const hF = t.pruneFlipSlice[f * SLICE_N + sl];
        if (hF > depth - 1) continue;
        const tw = t.twistMove[twist * 18 + m];
        const h = Math.max(hF, t.pruneTwistSlice[tw * SLICE_N + sl]);
        if (h > depth - 1) continue;
        const j = base + n++;
        this.kidMove[j] = m;
        this.kidH[j] = h;
        this.kidIdx[j] = j - base;
      }
    }
    for (let k = 0; k < n; k++) {
      // Select the smallest-bound remaining child.
      let argmin = k;
      for (let j = k + 1; j < n; j++) {
        if (this.kidH[base + this.kidIdx[base + j]] < this.kidH[base + this.kidIdx[base + argmin]]) {
          argmin = j;
        }
      }
      const tmp = this.kidIdx[base + k];
      this.kidIdx[base + k] = this.kidIdx[base + argmin];
      this.kidIdx[base + argmin] = tmp;
      const m = this.kidMove[base + this.kidIdx[base + k]];
      this.path1[at] = m;
      const keep = this.enum1Ordered(
        depth - 1,
        t.flipMove[flip * 18 + m],
        t.twistMove[twist * 18 + m],
        t.sliceMove[slice * 18 + m],
        (m / 3) | 0, prevFace, at + 1, visit,
      );
      if (!keep || this.aborted) return false;
    }
    return true;
  }

  // Phase 2 IDA* over the ten subgroup moves, with the meet-in-the-middle
  // table as an early goal: a state in the table finishes the search when
  // its exact tabled distance fits the remaining depth, and prunes the
  // branch when it does not. `depth` is the remaining TOTAL phase-2
  // depth, so the pruning tables keep their full strength. Returns the
  // number of front moves used (the tabled suffix, to be inverted, is
  // left in this.meetBuf[0..meetLen)), -1 on failure, or -2 when the
  // shared phase-2 node budget runs out mid-search.
  private meetBuf: Int32Array = new Int32Array(8);
  private meetLen = 0;
  // Scratch cubes for the allocation-free completion path.
  private stage: Cubie = solvedCube();
  private scratch: Cubie = solvedCube();

  private search2meet(
    depth: number, cp: number, ep: number, sp: number,
    prevFace: number, prevPrevFace: number, at: number,
  ): number {
    if (++this.nodes2 > this.budget2) {
      this.aborted = true;
      return -2;
    }
    const t = this.tables;
    const h = Math.max(
      t.pruneCpSp[cp * SLICE_PERM_N + sp],
      t.pruneEpSp[ep * SLICE_PERM_N + sp],
    );
    if (h > depth) return -1;
    // Only states within MEET_DEPTH of solved can be in the meet table,
    // and those all have h <= MEET_DEPTH, so the map lookup is gated on
    // the cheap tabled bound first. This check comes before the depth-0
    // rejection so a solved state (tabled distance 0) is still accepted
    // with no depth left.
    if (h <= 6) {
      const pack = t.phase2Meet.get(meetKey(cp, ep, sp));
      if (pack !== undefined) {
        const len = unpackMeetInto(pack, this.meetBuf);
        if (len <= depth) {
          this.meetLen = len;
          return at;
        }
        // The tabled length is the exact distance to solved, so no
        // continuation from this state can fit the remaining depth.
        return -1;
      }
    }
    if (depth === 0) return -1;
    for (let k = 0; k < 10; k++) {
      const m = PHASE2_MOVES[k];
      const face = (m / 3) | 0;
      if (!moveAllowed(face, prevFace, prevPrevFace)) continue;
      this.path2[at] = m;
      const found = this.search2meet(
        depth - 1,
        t.cpMove[cp * 10 + k],
        t.epMove[ep * 10 + k],
        t.spMove[sp * 10 + k],
        face, prevFace, at + 1,
      );
      if (found >= 0) return found;
      if (found === -2) return -2;
    }
    return -1;
  }

  // Completes the phase-1 prefix currently in this.path1[0..len1): applies
  // it to the reusable stage cube (no allocation) and runs phase 2 with
  // iterative deepening up to maxDepth2. Returns the combined move list,
  // or null.
  private complete(cube: Cubie, len1: number, maxDepth2: number): number[] | null {
    const t = this.tables;
    copyCube(this.stage, cube);
    for (let i = 0; i < len1; i++) applyMoveInPlace(this.stage, this.scratch, this.path1[i]);
    const cp = cornerPermOf(this.stage.cp);
    const ep = udEdgePermOf(this.stage.ep);
    const sp = slicePermOf(this.stage.ep);
    const h2 = Math.max(
      t.pruneCpSp[cp * SLICE_PERM_N + sp],
      t.pruneEpSp[ep * SLICE_PERM_N + sp],
    );
    for (let d2 = h2; d2 <= maxDepth2; d2++) {
      if (this.aborted) return null;
      const used = this.search2meet(d2, cp, ep, sp, -1, -1, 0);
      if (used >= 0) {
        const out: number[] = [];
        for (let i = 0; i < len1; i++) out.push(this.path1[i]);
        for (let i = 0; i < used; i++) out.push(this.path2[i]);
        // The meet suffix solves the stage from solved, so the moves
        // that finish the stage are its inverse sequence.
        for (let i = this.meetLen - 1; i >= 0; i--) out.push(invertMove(this.meetBuf[i]));
        return out;
      }
      if (used === -2) return null;
    }
    return null;
  }

  // Finisher phase-1 nodes spent so far across all instances.
  private finisherSpent = 0;

  // Solves one frame's cube: a first complete solution, then the
  // improvement pass under the given node budgets. The improvement pass
  // only chases totals below `limit` (the best length known across all
  // frames), which keeps later frames cheap once a good solution exists.
  private solveFrame(
    cube: Cubie, budget1: number, budget2: number, limit: number, depthCap: number,
    ordered = false,
  ): number[] {
    const t = this.tables;
    const flip = flipOf(cube.eo);
    const twist = twistOf(cube.co);
    const slice = sliceOf(cube.ep);
    const h1 = this.bound1(flip, twist, slice);

    // Pass 1: a first complete solution (smallest phase-1 depth, then
    // smallest phase-2 depth). This is the guaranteed fallback answer, so
    // it runs with fresh counters and a far larger phase-2 budget than
    // the improvement pass below.
    this.nodes1 = 0;
    this.nodes2 = 0;
    this.aborted = false;
    this.budget2 = 100_000_000;
    let best: number[] | null = null;
    for (let d1 = h1; d1 <= depthCap && best === null; d1++) {
      const len1 = this.search1(d1, flip, twist, slice, -1, -1, 0);
      if (len1 < 0) continue;
      const solution = this.complete(cube, len1, 24);
      if (solution !== null) best = simplifyMoves(solution);
    }
    if (best === null) throw new Error('internal: no phase-1 solution found');

    // Pass 2: improvement. Enumerate phase-1 prefixes by increasing length;
    // complete each with phase 2 allowed at most (goal - len1) moves and
    // keep the candidate when its simplified length actually improves on
    // the best total. The phase-boundary merge can save one extra move,
    // which is why phase 2 gets goal - len1 rather than goal - len1 - 1.
    this.nodes1 = 0;
    this.nodes2 = 0;
    this.aborted = false;
    this.budget1 = budget1;
    this.budget2 = budget2;
    let goal = Math.min(best.length, limit);
    const enumerate = ordered ? this.enum1Ordered.bind(this) : this.enum1.bind(this);
    for (let d1 = h1; d1 <= depthCap && d1 < goal && !this.aborted; d1++) {
      enumerate(d1, flip, twist, slice, -1, -1, 0, () => {
        const candidate = this.complete(cube, d1, goal - d1);
        if (candidate !== null) {
          const clean = simplifyMoves(candidate);
          if (clean.length < best!.length) {
            best = clean;
            goal = Math.min(best.length, limit);
          }
        }
        return !this.aborted && d1 < goal;
      });
    }

    const check = applyMoves(cloneCube(cube), best);
    if (!isSolved(check)) throw new Error('internal: solution does not solve the cube');
    return best;
  }

  // Solves the cube and returns the move list (move numbers 0..17),
  // taking the shortest verified solution over all frames.
  solve(cube: Cubie): number[] {
    if (isSolved(cube)) return [];
    let best: number[] | null = null;

    const consider = (frame: Frame, solution: number[]) => {
      const mapped = simplifyMoves(frame.back(solution));
      if (best !== null && mapped.length >= best.length) return;
      // The frame algebra was verified during development; verify again
      // here so a wrong candidate can never replace a good one.
      if (!isSolved(applyMoves(cloneCube(cube), mapped))) return;
      best = mapped;
    };

    // Sweep A: every frame with a modest budget.
    for (const frame of FRAMES) {
      if (best !== null && best.length <= STOP_SWEEP_A) break;
      consider(frame, this.solveFrame(
        frame.fwd(cube),
        SWEEP_A_PHASE1_NODES, SWEEP_A_PHASE2_NODES,
        best === null ? Number.MAX_SAFE_INTEGER : best.length,
        MAX_DEPTH1,
      ));
    }
    if (best === null) throw new Error('internal: no frame produced a solution');

    // Sweep B: the plain frames again with a deeper budget, but only
    // while the best solution is still long enough to be worth it.
    if (best.length >= RUN_SWEEP_B_FROM && best.length < RUN_FINISHER_FROM) {
      for (const frame of FRAMES_DEEP) {
        if (best.length <= STOP_SWEEP_B) break;
        consider(frame, this.solveFrame(
          frame.fwd(cube),
          SWEEP_B_PHASE1_NODES, SWEEP_B_PHASE2_NODES,
          best.length,
          MAX_DEPTH1,
        ));
      }
    }

    const check = applyMoves(cloneCube(cube), best);
    if (!isSolved(check)) throw new Error('internal: solution does not solve the cube');
    return best;
  }

  // Second-pass improvement for a cube that stayed long, called by
  // main.ts after every instance has a first-pass answer: runs the
  // bound-ordered finisher frames (phase-1 prefixes one move deeper than
  // the usual cap — some cubes only enter the subgroup late, and their
  // short solutions hide behind depth-13 splits whose prefixes the
  // fixed-order enumeration reaches too late under any affordable
  // budget) while the run-wide finisher allowance lasts. Returns a
  // strictly shorter verified solution, or null.
  improve(cube: Cubie, currentBest: number): number[] | null {
    if (currentBest < RUN_FINISHER_FROM) return null;
    let best: number[] | null = null;
    let bestLen = currentBest;
    for (const frame of FRAMES_C) {
      if (bestLen <= STOP_FINISHER) break;
      const allowance = FINISHER_RUN_ALLOWANCE - this.finisherSpent;
      if (allowance <= 0) break;
      const solution = this.solveFrame(
        frame.fwd(cube),
        Math.min(FINISHER_PHASE1_NODES, allowance), FINISHER_PHASE2_NODES,
        bestLen,
        MAX_DEPTH1 + 1,
        true,
      );
      this.finisherSpent += this.nodes1;
      const mapped = simplifyMoves(frame.back(solution));
      if (mapped.length >= bestLen) continue;
      if (!isSolved(applyMoves(cloneCube(cube), mapped))) continue;
      best = mapped;
      bestLen = mapped.length;
    }
    return best;
  }
}
