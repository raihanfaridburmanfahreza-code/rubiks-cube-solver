// Two-phase solver (Kociemba's approach, implemented from scratch here):
// phase 1 brings the cube into the subgroup <U, D, R2, F2, L2, B2> with an
// IDA* search over the flip/twist/slice coordinates, phase 2 solves inside
// the subgroup over corner/edge/slice permutation coordinates. Both phases
// prune with the BFS distance tables from tables.ts. The search order and
// all limits are fixed, so the output is fully deterministic.

import {
  cloneCube, applyMoves, isSolved, simplifyMoves,
} from './cube.ts';
import type { Cubie } from './cube.ts';
import {
  SLICE_GOAL, SLICE_N, SLICE_PERM_N, PHASE2_MOVES,
  twistOf, flipOf, sliceOf, cornerPermOf, udEdgePermOf, slicePermOf,
} from './tables.ts';
import type { Tables } from './tables.ts';

const MAX_DEPTH1 = 12;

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

  constructor(tables: Tables) {
    this.tables = tables;
  }

  // Phase 1 IDA*: returns the solution length when the goal (all three
  // coordinates at their solved values) is reached within `depth`, else -1.
  // The found moves are left in this.path1[0..length).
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

  // Phase 2 IDA* over the ten subgroup moves; same contract as search1,
  // with the moves left in this.path2.
  private search2(
    depth: number, cp: number, ep: number, sp: number,
    prevFace: number, prevPrevFace: number, at: number,
  ): number {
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
    }
    return -1;
  }

  // Completes a phase-1 prefix: applies it to a clone of the cube and runs
  // phase 2 with iterative deepening up to maxDepth2. Returns the combined
  // move list, or null when phase 2 cannot finish within maxDepth2.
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
      const len2 = this.search2(d2, cp, ep, sp, -1, -1, 0);
      if (len2 >= 0) {
        const out: number[] = [];
        for (let i = 0; i < len1; i++) out.push(this.path1[i]);
        for (let i = 0; i < len2; i++) out.push(this.path2[i]);
        return out;
      }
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
    // First complete solution: smallest phase-1 depth, then smallest
    // phase-2 depth. Phase 2 is allowed generous room here; the result is
    // the guaranteed fallback answer.
    for (let d1 = h1; d1 <= MAX_DEPTH1; d1++) {
      const len1 = this.search1(d1, flip, twist, slice, -1, -1, 0);
      if (len1 < 0) continue;
      const solution = this.complete(cube, len1, 24);
      if (solution !== null) {
        const clean = simplifyMoves(solution);
        const check = applyMoves(cloneCube(cube), clean);
        if (!isSolved(check)) throw new Error('internal: solution does not solve the cube');
        return clean;
      }
    }
    throw new Error('internal: no phase-1 solution found');
  }
}
