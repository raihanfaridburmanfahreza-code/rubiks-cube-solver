// Two-phase solver (Kociemba's approach, implemented from scratch here):
// phase 1 brings the cube into the subgroup <U, D, R2, F2, L2, B2> with an
// IDA* search over the flip/twist/slice coordinates, phase 2 solves inside
// the subgroup over corner/edge/slice permutation coordinates. Both phases
// prune with the BFS distance tables from tables.ts.
//
// After a first complete solution is known, an improvement pass enumerates
// phase-1 prefixes by increasing length and completes each one with a
// phase-2 search bounded to beat the best total length so far. All limits
// are deterministic node budgets, never the clock, so repeated runs of the
// entry produce byte-identical output.

import {
  cloneCube, applyMoves, isSolved, simplifyMoves,
} from './cube.ts';
import type { Cubie } from './cube.ts';
import {
  SLICE_N, SLICE_PERM_N, PHASE2_MOVES,
  twistOf, flipOf, sliceOf, cornerPermOf, udEdgePermOf, slicePermOf,
} from './tables.ts';
import type { Tables } from './tables.ts';

const MAX_DEPTH1 = 12;
// Deterministic per-cube node budgets for the improvement pass.
const BUDGET_PHASE1_NODES = 12_000_000;
const BUDGET_PHASE2_NODES = 20_000_000;

// Move-order pruning shared by both phases: never turn the same face twice
// in a row, and within a pair of opposite faces keep one canonical order
// (opposite turns commute, so no shortest solution is lost).
function moveAllowed(face: number, prevFace: number, prevPrevFace: number): boolean {
  if (face === prevFace) return false;
  if (prevFace >= 0 && face === prevPrevFace && Math.abs(face - prevFace) === 3) return false;
  if (prevFace >= 0 && face - prevFace === -3) return false;
  return true;
}

export class Solver {
  private tables: Tables;
  private path1: Int8Array = new Int8Array(32);
  private path2: Int8Array = new Int8Array(32);
  private nodes1 = 0;
  private nodes2 = 0;
  private budget2 = BUDGET_PHASE2_NODES;
  private aborted = false;

  constructor(tables: Tables) {
    this.tables = tables;
  }

  // Phase 1 IDA*, first solution: returns the solution length when the goal
  // (all three coordinates at their solved values) is reached within
  // `depth`, else -1. The found moves are left in this.path1[0..length).
  private search1(
    depth: number, flip: number, twist: number, slice: number,
    prevFace: number, prevPrevFace: number, at: number,
  ): number {
    const t = this.tables;
    const h = Math.max(
      t.pruneFlipSlice[flip * SLICE_N + slice],
      t.pruneTwistSlice[twist * SLICE_N + slice],
    );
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
    if (++this.nodes1 > BUDGET_PHASE1_NODES) {
      this.aborted = true;
      return false;
    }
    const t = this.tables;
    const h = Math.max(
      t.pruneFlipSlice[flip * SLICE_N + slice],
      t.pruneTwistSlice[twist * SLICE_N + slice],
    );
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

  // Phase 2 IDA* over the ten subgroup moves; same contract as search1,
  // with the moves left in this.path2. Returns -2 when the shared phase-2
  // node budget runs out mid-search.
  private search2(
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
    if (h === 0) return at;
    if (h > depth) return -1;
    for (let k = 0; k < 10; k++) {
      const m = PHASE2_MOVES[k];
      const face = (m / 3) | 0;
      if (!moveAllowed(face, prevFace, prevPrevFace)) continue;
      this.path2[at] = m;
      const found = this.search2(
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
  // it to a clone of the cube and runs phase 2 with iterative deepening up
  // to maxDepth2. Returns the combined move list, or null.
  private complete(cube: Cubie, len1: number, maxDepth2: number): number[] | null {
    const t = this.tables;
    const stage = applyMoves(cloneCube(cube), this.path1.subarray(0, len1));
    const cp = cornerPermOf(stage.cp);
    const ep = udEdgePermOf(stage.ep);
    const sp = slicePermOf(stage.ep);
    const h2 = Math.max(
      t.pruneCpSp[cp * SLICE_PERM_N + sp],
      t.pruneEpSp[ep * SLICE_PERM_N + sp],
    );
    for (let d2 = h2; d2 <= maxDepth2; d2++) {
      if (this.aborted) return null;
      const len2 = this.search2(d2, cp, ep, sp, -1, -1, 0);
      if (len2 >= 0) {
        const out: number[] = [];
        for (let i = 0; i < len1; i++) out.push(this.path1[i]);
        for (let i = 0; i < len2; i++) out.push(this.path2[i]);
        return out;
      }
      if (len2 === -2) return null;
    }
    return null;
  }

  // Solves the cube and returns the move list (move numbers 0..17).
  solve(cube: Cubie): number[] {
    if (isSolved(cube)) return [];
    const t = this.tables;
    const flip = flipOf(cube.eo);
    const twist = twistOf(cube.co);
    const slice = sliceOf(cube.ep);
    const h1 = Math.max(
      t.pruneFlipSlice[flip * SLICE_N + slice],
      t.pruneTwistSlice[twist * SLICE_N + slice],
    );

    // Pass 1: a first complete solution (smallest phase-1 depth, then
    // smallest phase-2 depth). This is the guaranteed fallback answer, so
    // it runs with fresh counters and a far larger phase-2 budget than
    // the improvement pass below.
    this.nodes1 = 0;
    this.nodes2 = 0;
    this.aborted = false;
    this.budget2 = 100_000_000;
    let best: number[] | null = null;
    for (let d1 = h1; d1 <= MAX_DEPTH1 && best === null; d1++) {
      const len1 = this.search1(d1, flip, twist, slice, -1, -1, 0);
      if (len1 < 0) continue;
      const solution = this.complete(cube, len1, 24);
      if (solution !== null) best = simplifyMoves(solution);
    }
    if (best === null) throw new Error('internal: no phase-1 solution found');

    // Pass 2: improvement. Enumerate phase-1 prefixes by increasing length;
    // complete each with phase 2 allowed at most (best - len1) moves and
    // keep the candidate when its simplified length actually improves on
    // the best total. The phase-boundary merge can save one extra move,
    // which is why phase 2 gets best - len1 rather than best - len1 - 1.
    this.nodes1 = 0;
    this.nodes2 = 0;
    this.aborted = false;
    this.budget2 = BUDGET_PHASE2_NODES;
    for (let d1 = h1; d1 <= MAX_DEPTH1 && d1 < best.length && !this.aborted; d1++) {
      this.enum1(d1, flip, twist, slice, -1, -1, 0, () => {
        const candidate = this.complete(cube, d1, best!.length - d1);
        if (candidate !== null) {
          const clean = simplifyMoves(candidate);
          if (clean.length < best!.length) best = clean;
        }
        return !this.aborted && d1 < best!.length;
      });
    }

    const check = applyMoves(cloneCube(cube), best);
    if (!isSolved(check)) throw new Error('internal: solution does not solve the cube');
    return best;
  }
}
