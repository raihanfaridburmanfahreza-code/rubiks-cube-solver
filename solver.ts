// Two-phase solver (Kociemba's approach, implemented from scratch here):
// phase 1 brings the cube into the subgroup <U, D, R2, F2, L2, B2> with an
// IDA* search over the flip/twist/slice coordinates, phase 2 solves inside
// the subgroup over corner/edge/slice permutation coordinates. Phase 1
// prunes with three exact BFS tables (flip/slice, twist/slice and the
// symmetry-compressed twist/flip table), phase 2 with two tables plus a
// meet-in-the-middle hash of every state within 6 moves of solved.
//
// V5 search organisation:
// - The improvement pass is interleaved over all six frames (3 axes x
//   normal/inverse) depth by depth, with one shared best length: as soon
//   as one frame finds a shorter solution, every other frame's remaining
//   search is bounded by it (snowball pruning). A cube stops as soon as
//   it reaches 14 moves, the shortest scramble par, where the score is
//   already maximal.
// - Phase-1 children are pre-pruned in the parent loop (child coordinates
//   and bound are computed before recursing), and at the last phase-1
//   step the ten subgroup moves are blocked: ending phase 1 with a
//   subgroup move means the prefix one step earlier was already in the
//   subgroup and was completed with a larger phase-2 allowance.
// - Cubes that stay long go to a bound-ordered depth-13 finisher that is
//   resumable and round-robin: every hard cube receives equal quanta of
//   nodes across all six frames in turn, so no cube can starve the
//   others the way the old first-come-first-served allowance did.
// All limits are deterministic node budgets, never the clock, so
// repeated runs of the entry produce byte-identical output.

import {
  cloneCube, applyMoves, isSolved, simplifyMoves, invertMove,
} from './cube.ts';
import type { Cubie } from './cube.ts';
import {
  SLICE_N, FLIP_N, TWIST_N, SLICE_PERM_N, SLICE_GOAL, PHASE2_MOVES, MEET_DEPTH, meetKey, meetLookup, prun3Get,
  twistOf, flipOf, sliceOf, cornerPermOf, udEdgePermOf, slicePermOf,
} from './tables.ts';
import type { Tables } from './tables.ts';
import { FRAMES } from './frames.ts';
import type { Frame } from './frames.ts';

const MAX_DEPTH1 = 12;
// 14 is the minimum par (scrambles are 16-18 moves, par = length - 2),
// so a 14-move solution scores the maximum 100,000 for its cube and any
// further search on it is worthless.
const EARLY_EXIT = 14;
// The main interleaved pass stops improving a cube at this length; the
// finisher takes over from there.
const MAIN_STOP = 16;
// Deterministic node budgets for the main pass: per-call phase-1
// budgets, plus per-cube totals across the whole improvement pass so
// no single cube can eat the run (phase 2 is shared because a leaf's
// completion cost varies wildly with the remaining depth).
const MAIN_BUDGET1_LOW = 500_000;
const MAIN_BUDGET1_DEEP = 1_200_000;
const MAIN_BUDGET1_CUBE = 4_800_000;
// Tiered soft-cap (V6 direction 1): a cube that is already at 17 or
// better leaves the main pass early once it has spent this many
// phase-1 nodes — the remaining runtime belongs to the cubes still at
// 18+, which keep the full MAIN_BUDGET1_CUBE above. Cubes at 17 are
// NOT abandoned: the finisher still serves them (POLISH_FROM = 17).
const TIER17_NODE_CAP = 1_000_000;
const MAIN_BUDGET2 = 1_500_000;
// Per-completion phase-2 node cap in the main pass: a leaf whose
// phase-2 search needs more than this is almost always a leaf whose
// true phase-2 distance exceeds the remaining depth anyway (the
// meet table keeps genuine completions cheap), and one runaway leaf
// must not eat the whole call budget.
const MAIN_LEAF_BUDGET2 = 12_000;
// Bound-ordered finisher (see OrderedSearch and Solver.polish).
const FINISHER_DEPTH = 13;
const FINISHER_QUANTUM = 1_000_000;
const FINISHER_PHASE2_NODES = 2_000_000;
const POLISH_FROM = 17; // cubes at this length or longer enter the finisher
// Finisher scheduling strategy (V8 A/B): 'B' = multi-frame d1=13
// round-robin directly; 'A' = exhaust d1<=12 in all frames first,
// then raise the cap to 13.
const POLISH_STRATEGY: 'A' | 'B' = 'B';
// Frame serve order: rotX first (historically the winning frame),
// then the rest.
const FRAME_ORDER = [1, 2, 3, 4, 5, 0];
const POLISH_TARGET = 16; // ... and leave it at this length or shorter

// The ten subgroup (phase-2) moves, for the last-step phase-1 block.
const G1: boolean[] = new Array<boolean>(18).fill(false);
for (const m of PHASE2_MOVES) G1[m] = true;

// Move-order pruning shared by both phases: never turn the same face
// twice in a row, and within a pair of opposite faces keep one canonical
// order (opposite turns commute, so no shortest solution is lost).
function moveAllowed(face: number, prevFace: number, prevPrevFace: number): boolean {
  if (face === prevFace) return false;
  if (prevFace >= 0 && face === prevPrevFace && Math.abs(face - prevFace) === 3) return false;
  if (prevFace >= 0 && face - prevFace === -3) return false;
  return true;
}

// Decodes a packed meet sequence (see tables.ts) into the given buffer,
// in the order the moves are applied to the solved cube, and returns its
// length. No allocation.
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
  private budget1 = MAIN_BUDGET1_LOW;
  private budget2 = MAIN_BUDGET2;
  private aborted = false;
  // Leaf-local phase-2 budget (main pass completions): leafStart2 is
  // the nodes2 snapshot at the current completion's start; when the
  // leaf's share is spent, leafAbort is set (not aborted) so the
  // enumeration carries on with the next leaf.
  private leafBudget2 = Number.MAX_SAFE_INTEGER;
  private leafStart2 = 0;
  private leafAbort = false;
  // Cumulative node counters for diagnostics.
  statsNodes1 = 0;
  statsNodes2 = 0;

  constructor(tables: Tables) {
    this.tables = tables;
  }

  // Phase 1 lower bound: the max of the three exact coordinate-pair
  // distances. The twist/flip term goes through the symmetry classes:
  // dist(twist, flip) = table[class(twist)][flip transformed by the
  // symmetry that carries twist to its class representative].
  private bound1(flip: number, twist: number, slice: number): number {
    const t = this.tables;
    const a = t.pruneFlipSlice[flip * SLICE_N + slice];
    const b = t.pruneTwistSlice[twist * SLICE_N + slice];
    const s = t.twistSymToRep[twist];
    const c = t.pruneTwistFlip[t.twistClassOf[twist] * FLIP_N + t.flipBySym[flip * 8 + s]];
    const packed = t.rawFsToSym[flip * SLICE_N + slice];
    const idx3 = (packed >>> 4) * TWIST_N + t.twistConj[twist * 16 + (packed & 15)];
    const d = prun3Get(t, idx3);
    return Math.max(a, b, c, d);
  }

  // Phase 1 IDA*, first solution: returns the solution length when the
  // goal (all three coordinates at their solved values) is reached
  // within `depth`, else -1. The found moves are left in
  // this.path1[0..length).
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

  // Phase 1 enumeration at one exact depth with parent-side pre-pruning:
  // a child's coordinates and bound are computed in this loop and the
  // recursive call happens only when the child can still fit. Calls
  // visit() for every move sequence of exactly `depth` moves that ends
  // in the subgroup (the caller guarantees the root bound fits `depth`,
  // and the pre-prune guarantees it at every deeper node). Stops early
  // when the node budget is spent or visit() returns false.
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
    if (depth === 0) return visit();
    const t = this.tables;
    const fBase = flip * 18;
    const tBase = twist * 18;
    const sBase = slice * 18;
    for (let face = 0; face < 6; face++) {
      if (!moveAllowed(face, prevFace, prevPrevFace)) continue;
      for (let power = 0; power < 3; power++) {
        const m = face * 3 + power;
        if (depth === 1 && G1[m]) continue; // last-step subgroup block
        const nf = t.flipMove[fBase + m];
        const ns = t.sliceMove[sBase + m];
        if (t.pruneFlipSlice[nf * SLICE_N + ns] > depth - 1) continue;
        const nt = t.twistMove[tBase + m];
        if (t.pruneTwistSlice[nt * SLICE_N + ns] > depth - 1) continue;
        if (depth - 1 < t.prun3Cap) {
          // The 3-coordinate bound is exact in this range and
          // dominates TwistFlip, so it replaces it here.
          const packed = t.rawFsToSym[nf * SLICE_N + ns];
          const idx3 = (packed >>> 4) * TWIST_N + t.twistConj[nt * 16 + (packed & 15)];
          if (prun3Get(t, idx3) > depth - 1) continue;
        } else {
          const s = t.twistSymToRep[nt];
          if (t.pruneTwistFlip[t.twistClassOf[nt] * FLIP_N + t.flipBySym[nf * 8 + s]] > depth - 1) continue;
        }
        this.path1[at] = m;
        const keep = this.enum1(depth - 1, nf, nt, ns, face, prevFace, at + 1, visit);
        if (!keep || this.aborted) return false;
      }
    }
    return true;
  }

  // Per-level scratch for the bound-ordered enumeration below.
  private kidMove: Int32Array = new Int32Array(32 * 18);
  private kidH: Int32Array = new Int32Array(32 * 18);
  private kidIdx: Int32Array = new Int32Array(32 * 18);

  // Bound-ordered variant of enum1: children are visited
  // most-promising first (increasing phase-1 bound). Under a budget
  // this reaches the short-phase-2 prefixes that the fixed order only
  // finds late. Same pre-pruning and last-step block as enum1.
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
    if (depth === 0) return visit();
    const t = this.tables;
    const base = at * 18;
    let n = 0;
    for (let face = 0; face < 6; face++) {
      if (!moveAllowed(face, prevFace, prevPrevFace)) continue;
      for (let power = 0; power < 3; power++) {
        const m = face * 3 + power;
        if (depth === 1 && G1[m]) continue;
        const f = t.flipMove[flip * 18 + m];
        const sl = t.sliceMove[slice * 18 + m];
        const hF = t.pruneFlipSlice[f * SLICE_N + sl];
        if (hF > depth - 1) continue;
        const tw = t.twistMove[twist * 18 + m];
        const hT = t.pruneTwistSlice[tw * SLICE_N + sl];
        let h = Math.max(hF, hT);
        if (h > depth - 1) continue;
        const s = t.twistSymToRep[tw];
        const hTF = t.pruneTwistFlip[t.twistClassOf[tw] * FLIP_N + t.flipBySym[f * 8 + s]];
        if (hTF > h) h = hTF;
        if (depth - 1 < t.prun3Cap) {
          const packed = t.rawFsToSym[f * SLICE_N + sl];
          const idx3 = (packed >>> 4) * TWIST_N + t.twistConj[tw * 16 + (packed & 15)];
          const h3 = prun3Get(t, idx3);
          if (h3 > h) h = h3;
        }
        if (h > depth - 1) continue;
        const j = base + n++;
        this.kidMove[j] = m;
        this.kidH[j] = h;
        this.kidIdx[j] = j - base;
      }
    }
    for (let k = 0; k < n; k++) {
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

  // Phase 2 IDA* over the ten subgroup moves, with the meet-in-the-
  // middle hash as an early goal: a state in the hash finishes the
  // search when its exact tabled distance fits the remaining depth, and
  // prunes the branch when it does not. Returns the number of front
  // moves used (the tabled suffix, to be inverted, is left in
  // this.meetBuf[0..meetLen)), -1 on failure, or -2 when the shared
  // phase-2 node budget runs out mid-search.
  private meetBuf: Int32Array = new Int32Array(8);
  private meetLen = 0;
  // Scratch permutation arrays for composing a phase-1 prefix into
  // the stage's phase-2 coordinates (see completeWithPath).
  private stageCp = new Uint8Array(8);
  private stageEp = new Uint8Array(12);
  private stageCpW = new Uint8Array(8);
  private stageEpW = new Uint8Array(12);

  private search2meet(
    depth: number, cp: number, ep: number, sp: number,
    prevFace: number, prevPrevFace: number, at: number,
  ): number {
    if (++this.nodes2 > this.budget2) {
      this.aborted = true;
      return -2;
    }
    if (this.nodes2 - this.leafStart2 > this.leafBudget2) {
      this.leafAbort = true;
      return -2;
    }
    const t = this.tables;
    const h = Math.max(
      t.pruneCpSp[cp * SLICE_PERM_N + sp],
      t.pruneEpSp[ep * SLICE_PERM_N + sp],
      t.pruneEpCComb[t.epClassOfEp[ep] * 70 + t.ccombTrans[t.ccombOfCp[cp] * t.ccombSymN + t.epSymToRep[ep]]],
    );
    if (h > depth) return -1;
    // Only states within MEET_DEPTH of solved can be in the meet hash,
    // and those all have h <= MEET_DEPTH, so the lookup is gated on the
    // cheap tabled bound first. This check comes before the depth-0
    // rejection so a solved state (tabled distance 0) is still accepted
    // with no depth left.
    if (h <= MEET_DEPTH) {
      const pack = meetLookup(t, meetKey(cp, ep, sp));
      if (pack >= 0) {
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
    // MITM base case (consultant fix, V7): the meet table holds EVERY
    // state within MEET_DEPTH of solved, so a lookup miss at
    // depth <= MEET_DEPTH proves the true distance exceeds the
    // remaining depth — the whole subtree below is hopeless and must
    // not be explored. The previous code kept recursing to depth 0
    // under a miss, re-searching up to 6 plies of dead tree at every
    // leaf (the dominant phase-2 node cost).
    if (depth <= MEET_DEPTH) return -1;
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

  // Builds the combined move list from the phase-1 prefix in
  // path[0..len1), the `used` front phase-2 moves in this.path2, and
  // the meet suffix in this.meetBuf[0..meetLen) (inverted: the tabled
  // sequence solves the stage from solved).
  private assemble(path: Int8Array, len1: number, used: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < len1; i++) out.push(path[i]);
    for (let i = 0; i < used; i++) out.push(this.path2[i]);
    for (let i = this.meetLen - 1; i >= 0; i--) out.push(invertMove(this.meetBuf[i]));
    return out;
  }

  // Runs phase 2 for a stage whose phase-2 coordinates are
  // (cp, ep, sp) (the phase-1 prefix of length len1, in
  // path[0..len1), applied to the caller's cube), with iterative
  // deepening up to maxDepth2. Returns the combined move list, or
  // null.
  private finishStage(len1: number, maxDepth2: number, path: Int8Array,
    cp: number, ep: number, sp: number): number[] | null {
    const t = this.tables;
    if (this.aborted || this.leafAbort) return null;
    if (maxDepth2 <= MEET_DEPTH) {
      // One O(1) meet lookup settles the leaf completely (V8 fast
      // path): the table holds EVERY state within MEET_DEPTH of
      // solved with its exact distance, so a miss proves the distance
      // exceeds the allowance and a hit gives the exact completion.
      // No h2 chain, no IDA* call.
      const pack = meetLookup(t, meetKey(cp, ep, sp));
      if (pack < 0) return null;
      const len = unpackMeetInto(pack, this.meetBuf);
      if (len > maxDepth2) return null;
      this.meetLen = len;
      return this.assemble(path, len1, 0);
    }
    if (maxDepth2 === MEET_DEPTH + 1) {
      // One-ply MITM (V8 fast path): root lookup, then each subgroup
      // move whose projection bounds allow a finish within MEET_DEPTH
      // gets exactly one child lookup. No IDA* recursion. A root hit
      // longer than the allowance settles the leaf negatively, since
      // the tabled length is the exact distance.
      const pack0 = meetLookup(t, meetKey(cp, ep, sp));
      if (pack0 >= 0) {
        const len = unpackMeetInto(pack0, this.meetBuf);
        if (len > maxDepth2) return null;
        this.meetLen = len;
        return this.assemble(path, len1, 0);
      }
      for (let k = 0; k < 10; k++) {
        const ncp = t.cpMove[cp * 10 + k];
        const nep = t.epMove[ep * 10 + k];
        const nsp = t.spMove[sp * 10 + k];
        if (t.pruneCpSp[ncp * SLICE_PERM_N + nsp] > MEET_DEPTH) continue;
        if (t.pruneEpSp[nep * SLICE_PERM_N + nsp] > MEET_DEPTH) continue;
        const pack = meetLookup(t, meetKey(ncp, nep, nsp));
        if (pack < 0) continue;
        const len = unpackMeetInto(pack, this.meetBuf);
        if (len > MEET_DEPTH) continue;
        this.meetLen = len;
        this.path2[0] = PHASE2_MOVES[k];
        return this.assemble(path, len1, 1);
      }
      return null;
    }
    const h2 = Math.max(
      t.pruneCpSp[cp * SLICE_PERM_N + sp],
      t.pruneEpSp[ep * SLICE_PERM_N + sp],
      t.pruneEpCComb[t.epClassOfEp[ep] * 70 + t.ccombTrans[t.ccombOfCp[cp] * t.ccombSymN + t.epSymToRep[ep]]],
    );
    for (let d2 = h2; d2 <= maxDepth2; d2++) {
      if (this.aborted || this.leafAbort) return null;
      const used = this.search2meet(d2, cp, ep, sp, -1, -1, 0);
      if (used >= 0) return this.assemble(path, len1, used);
      if (used === -2) return null;
    }
    return null;
  }

  // Completes the phase-1 prefix in path[0..len1): applies it to the
  // reusable stage cube (no allocation) and runs phase 2 under the
  // caller's current budget state. Returns the combined move list,
  // or null.
  private complete(cube: Cubie, len1: number, maxDepth2: number): number[] | null {
    return this.completeWithPath(cube, this.path1, len1, maxDepth2, 'main');
  }

  // mode 'first': the caller manages the (huge) phase-2 budget, no
  // leaf cap. mode 'main': shared call budget plus the per-leaf cap.
  // mode 'finisher': a fresh per-completion budget, no leaf cap.
  private completeWithPath(
    cube: Cubie, path: Int8Array, len1: number, maxDepth2: number,
    mode: 'first' | 'main' | 'finisher',
  ): number[] | null {
    if (mode === 'finisher') {
      this.nodes2 = 0;
      this.aborted = false;
      this.budget2 = FINISHER_PHASE2_NODES;
      this.leafBudget2 = Number.MAX_SAFE_INTEGER;
    } else if (mode === 'main') {
      this.leafBudget2 = MAIN_LEAF_BUDGET2;
    } else {
      this.leafBudget2 = Number.MAX_SAFE_INTEGER;
    }
    this.leafStart2 = this.nodes2;
    this.leafAbort = false;
    // Compose the phase-1 prefix into the stage's phase-2 coordinates
    // by bare permutation composition (after move m, cp'[i] =
    // cp[moveCpPerm[m][i]] — the same composition the move tables are
    // built with). finishStage needs only (cp, ep, sp) of the stage,
    // and this replaces the old cubie rebuild (copyCube plus one full
    // multiply per quarter turn of every prefix move) with 20 array
    // lookups per prefix move and no orientation work at all.
    const t = this.tables;
    const sCp = this.stageCp, sEp = this.stageEp;
    const wCp = this.stageCpW, wEp = this.stageEpW;
    for (let i = 0; i < 8; i++) sCp[i] = cube.cp[i];
    for (let i = 0; i < 12; i++) sEp[i] = cube.ep[i];
    for (let j = 0; j < len1; j++) {
      const m = path[j];
      const cb = m * 8, eb = m * 12;
      for (let i = 0; i < 8; i++) wCp[i] = sCp[t.moveCpPerm[cb + i]];
      for (let i = 0; i < 12; i++) wEp[i] = sEp[t.moveEpPerm[eb + i]];
      for (let i = 0; i < 8; i++) sCp[i] = wCp[i];
      for (let i = 0; i < 12; i++) sEp[i] = wEp[i];
    }
    const out = this.finishStage(len1, maxDepth2, path,
      cornerPermOf(sCp), udEdgePermOf(sEp), slicePermOf(sEp));
    if (mode === 'finisher') {
      this.statsNodes2 += this.nodes2;
      const wasAborted = this.aborted;
      this.aborted = false;
      return wasAborted ? null : out;
    }
    return out;
  }

  // A first complete solution for one frame's cube, with a far larger
  // phase-2 budget than the improvement passes: this is the guaranteed
  // fallback answer. (A V8 experiment replaced this with an
  // enumerating bootstrap hunting a <=21-move first solution under
  // per-leaf caps; measured on practice it made the main pass SLOWER
  // — 4,726 ms vs 4,034 ms — and tripled counted phase-2 nodes,
  // because most cubes have no <=21 solution at the cheap depths and
  // the enumeration burned its budgets level after level. Reverted;
  // the fast finishStage paths below are what actually cut the
  // phase-2 wall time.)
  private firstSolution(frameCube: Cubie): number[] {
    const flip = flipOf(frameCube.eo);
    const twist = twistOf(frameCube.co);
    const slice = sliceOf(frameCube.ep);
    const h1 = this.bound1(flip, twist, slice);
    this.nodes2 = 0;
    this.aborted = false;
    this.budget2 = 100_000_000;
    for (let d1 = h1; d1 <= MAX_DEPTH1; d1++) {
      const len1 = this.search1(d1, flip, twist, slice, -1, -1, 0);
      if (len1 < 0) continue;
      const solution = this.completeWithPath(frameCube, this.path1, len1, 24, 'first');
      if (solution !== null) {
        this.statsNodes2 += this.nodes2;
        return simplifyMoves(solution);
      }
    }
    throw new Error('internal: no phase-1 solution found');
  }

  // Solves the cube and returns the move list (move numbers 0..17):
  // a first solution from the identity frame, then the interleaved
  // improvement pass over all six frames with a shared best length.
  solve(cube: Cubie): number[] {
    if (isSolved(cube)) return [];

    interface Ctx { frame: Frame; fc: Cubie; flip: number; twist: number; slice: number; h1: number }
    const ctxs: Ctx[] = FRAMES.map((frame) => {
      const fc = frame.fwd(cube);
      const flip = flipOf(fc.eo);
      const twist = twistOf(fc.co);
      const slice = sliceOf(fc.ep);
      return { frame, fc, flip, twist, slice, h1: this.bound1(flip, twist, slice) };
    });

    const first = this.firstSolution(ctxs[0].fc);
    let best = simplifyMoves(ctxs[0].frame.back(first));
    if (!isSolved(applyMoves(cloneCube(cube), best))) {
      throw new Error('internal: first solution does not solve the cube');
    }
    if (best.length <= EARLY_EXIT) return best;

    let minH1 = Number.MAX_SAFE_INTEGER;
    for (const ctx of ctxs) minH1 = Math.min(minH1, ctx.h1);
    // Visit frames in increasing phase-1 bound order at every depth:
    // the most promising frame's improvements land earlier and tighten
    // the shared goal for the expensive remaining frames (stronger
    // snowball). The identity frame keeps index 0 for firstSolution;
    // this order only drives the improvement pass.
    const order = ctxs.slice().sort((a, b) => a.h1 - b.h1);

    // Interleaved improvement: depth by depth, frame by frame, one
    // shared goal. Any improvement tightens the goal for every frame
    // that has not run yet at this depth (snowball pruning). The
    // per-cube phase-1 cap sits just past the deepest improvement
    // burst observed in development (~3.7M nodes); beyond it the
    // finisher's bound-ordered search is the better tool.
    let cubeNodes1 = 0;
    outer:
    for (let d1 = minH1; d1 <= MAX_DEPTH1 && d1 < best.length; d1++) {
      for (const ctx of order) {
        if (best.length <= MAIN_STOP) break outer;
        if (ctx.h1 > d1) continue;
        // The depth-12 calls are the most expensive in the pass and
        // their only possible gain for a cube already at 17 is a
        // single move; the finisher (which serves 17+ cubes) is the
        // better place to hunt for it.
        if (d1 >= MAX_DEPTH1 && best.length <= 17) continue;
        this.nodes1 = 0;
        this.nodes2 = 0;
        this.aborted = false;
        this.budget1 = d1 >= MAX_DEPTH1 ? MAIN_BUDGET1_DEEP : MAIN_BUDGET1_LOW;
        this.budget2 = MAIN_BUDGET2;
        const visit = () => {
          const candidate = this.complete(ctx.fc, d1, best.length - d1);
          if (candidate !== null) {
            const clean = simplifyMoves(candidate);
            if (clean.length <= best.length) {
              const mapped = simplifyMoves(ctx.frame.back(clean));
              if (mapped.length < best.length &&
                  isSolved(applyMoves(cloneCube(cube), mapped))) {
                best = mapped;
              }
            }
          }
          return !this.aborted && d1 < best.length;
        };
        if (d1 >= MAX_DEPTH1) {
          this.enum1Ordered(d1, ctx.flip, ctx.twist, ctx.slice, -1, -1, 0, visit);
        } else {
          this.enum1(d1, ctx.flip, ctx.twist, ctx.slice, -1, -1, 0, visit);
        }
        this.statsNodes1 += this.nodes1;
        this.statsNodes2 += this.nodes2;
        cubeNodes1 += this.nodes1;
        if (cubeNodes1 > MAIN_BUDGET1_CUBE) break outer;
        if (best.length <= 17 && cubeNodes1 > TIER17_NODE_CAP) break outer;
      }
    }

    if (!isSolved(applyMoves(cloneCube(cube), best))) {
      throw new Error('internal: solution does not solve the cube');
    }
    return best;
  }

  // Serve accounting for diagnostics: "idx:frameIdx" -> phase-1
  // nodes served in the last polish() call.
  polishServeNodes = new Map<string, number>();

  // Multi-frame finisher over the instances that stayed long. Each
  // item's moves are improved in place.
  //
  // V8 re-architecture. The V7 scheduler was broken in a way the
  // numbers only hinted at: the budget is GLOBAL, a cube rotated
  // frames only after 3 serves of 1M nodes, so with a 2.5M budget
  // each cube received at most ONE serve, always on its starting
  // frame (rotX) — frames #2..#6 were never touched (and indeed 100%
  // of V7's finisher wins came from rotX). The searches are fully
  // resumable, so contiguity is worthless; what matters is the TOTAL
  // nodes each (cube, frame) accumulates and that hard cubes are
  // served first. Scheduling is therefore frame-major round-robin:
  // in every pass, each active cube (worst first) receives one
  // quantum on frame f, for f in FRAME_ORDER, before any cube gets a
  // second quantum on the next frame; passes repeat until the budget
  // is spent or everything is exhausted / at target.
  //
  // Strategy 'B': searches run at full FINISHER_DEPTH from the start.
  // Strategy 'A': every search is first capped at d1 = 12 (the
  // cheaper leaves, with one more ply of phase-2 allowance) and only
  // when a whole pass finds nothing left to serve does the cap rise
  // to FINISHER_DEPTH.
  polish(items: { cube: Cubie; moves: number[] }[], totalNodes: number): number {
    interface PState {
      idx: number;
      cube: Cubie;
      best: number[];
      goalObj: { goal: number };
      searches: (OrderedSearch | null)[];
      done: boolean;
    }
    const states: PState[] = [];
    items.forEach((item, idx) => {
      if (item.moves.length < POLISH_FROM) return;
      states.push({
        idx, cube: item.cube, best: item.moves,
        goalObj: { goal: item.moves.length },
        searches: new Array(6).fill(null), done: false,
      });
    });
    states.sort((a, b) => b.best.length - a.best.length || a.idx - b.idx);
    this.polishServeNodes.clear();

    let d1Cap = POLISH_STRATEGY === 'A' ? 12 : FINISHER_DEPTH;
    const getSearch = (p: PState, fi: number): OrderedSearch => {
      if (p.searches[fi] === null) {
        const s = new OrderedSearch(this, fi, FRAMES[fi].fwd(p.cube), p.goalObj);
        s.d1Limit = d1Cap;
        p.searches[fi] = s;
      }
      return p.searches[fi]!;
    };

    let spent = 0;
    let phase2 = POLISH_STRATEGY !== 'A';
    while (spent < totalNodes) {
      let progressed = false;
      for (const fi of FRAME_ORDER) {
        for (const p of states) {
          if (spent >= totalNodes) break;
          if (p.done || p.best.length <= POLISH_TARGET) continue;
          const search = getSearch(p, fi);
          if (search.exhausted || search.blocked) continue;
          const used = search.run(FINISHER_QUANTUM);
          if (used <= 0) continue;
          spent += used;
          progressed = true;
          const key = `${p.idx}:${fi}`;
          this.polishServeNodes.set(key, (this.polishServeNodes.get(key) ?? 0) + used);
          if (search.bestFound !== null) {
            const found = search.bestFound;
            search.bestFound = null;
            const mapped = simplifyMoves(FRAMES[fi].back(found));
            if (mapped.length < p.best.length &&
                isSolved(applyMoves(cloneCube(p.cube), mapped))) {
              p.best = mapped;
              items[p.idx].moves = mapped;
              p.goalObj.goal = Math.min(p.goalObj.goal, mapped.length);
            }
          }
          if (p.best.length <= POLISH_TARGET) p.done = true;
        }
        if (spent >= totalNodes) break;
      }
      if (!progressed && !phase2) {
        // Strategy A phase transition: a full pass served nothing
        // (every search is exhausted, blocked at the d1=12 cap, or
        // done) — raise the cap to full depth and go on.
        phase2 = true;
        d1Cap = FINISHER_DEPTH;
        for (const p of states) {
          for (const s of p.searches) {
            if (s !== null && s.blocked) { s.d1Limit = FINISHER_DEPTH; s.blocked = false; }
          }
        }
        continue;
      }
      if (!progressed) break;
    }
    return spent;
  }

  // Hooks for OrderedSearch: the tables, the stage based completion,
  // and the bound. (Module-internal by convention.)
  get searchTables(): Tables { return this.tables; }
  boundPublic(flip: number, twist: number, slice: number): number {
    return this.bound1(flip, twist, slice);
  }
  completeFromPath(cube: Cubie, path: Int8Array, len1: number, maxDepth2: number): number[] | null {
    return this.completeWithPath(cube, path, len1, maxDepth2, 'finisher');
  }
}

// Resumable bound-ordered phase-1 enumeration at depths up to
// FINISHER_DEPTH for one frame of one cube. The explicit stack (child
// lists and coordinates per level, plus the move path) lets the
// search stop after a fixed node quantum and resume exactly where it
// stopped, which is what makes fair round-robin scheduling possible.
export class OrderedSearch {
  readonly frameIdx: number;
  exhausted = false;
  bestFound: number[] | null = null;
  dbgLeaves = 0;
  dbgCompletes = 0;
  dbgState(): string {
    return `d1=${this.d1} depth=${this.depth} exhausted=${this.exhausted}`;
  }

  private solver: Solver;
  private frameCube: Cubie;
  private goalObj: { goal: number };
  private rootFlip: number;
  private rootTwist: number;
  private rootSlice: number;
  private h1: number;

  private started = false;
  private d1 = 0;
  private depth = 0;
  private needEnter = true;
  // Strategy A support: a per-search phase-1 depth limit. When the
  // enumeration wants to advance past it, the search parks as
  // `blocked` (not exhausted) until polish raises the limit.
  d1Limit = FINISHER_DEPTH;
  blocked = false;
  // This search's own phase-1 path buffer. (Sharing the solver's
  // buffer across interleaved searches corrupts their prefixes.)
  // The stage cube is deliberately NOT maintained incrementally:
  // applying/inverting a move on every tree edge costs far more than
  // rebuilding the stage from the path at the rare leaves.
  private path = new Int8Array(16);
  private coordF = new Int32Array(16);
  private coordT = new Int32Array(16);
  private coordS = new Int32Array(16);
  private kidMove = new Int32Array(16 * 18);
  private kidFlip = new Int32Array(16 * 18);
  private kidTwist = new Int32Array(16 * 18);
  private kidSlice = new Int32Array(16 * 18);
  private kidBound = new Int32Array(16 * 18);
  private kidCount = new Int32Array(16);
  private kidPtr = new Int32Array(16);

  constructor(solver: Solver, frameIdx: number, frameCube: Cubie, goalObj: { goal: number }) {
    this.solver = solver;
    this.frameIdx = frameIdx;
    this.frameCube = frameCube;
    this.goalObj = goalObj;
    this.rootFlip = flipOf(frameCube.eo);
    this.rootTwist = twistOf(frameCube.co);
    this.rootSlice = sliceOf(frameCube.ep);
    this.h1 = solver.boundPublic(this.rootFlip, this.rootTwist, this.rootSlice);
  }

  private reset(): void {
    this.depth = 0;
    this.coordF[0] = this.rootFlip;
    this.coordT[0] = this.rootTwist;
    this.coordS[0] = this.rootSlice;
    this.needEnter = true;
  }

  private advance(): boolean {
    this.d1++;
    if (this.d1 > FINISHER_DEPTH || this.d1 >= this.goalObj.goal) {
      this.exhausted = true;
      return false;
    }
    if (this.d1 > this.d1Limit) {
      // Park WITHOUT consuming the level: a later run() with a raised
      // limit must enumerate exactly this d1.
      this.blocked = true;
      this.d1--;
      return false;
    }
    this.reset();
    return true;
  }

  private backtrack(): boolean {
    if (this.depth === 0) return false;
    this.depth--;
    return true;
  }

  // Generates the sorted child list for the node at the current depth.
  private generateKids(): void {
    const t = this.solver.searchTables;
    const at = this.depth;
    const rem = this.d1 - at;
    const flip = this.coordF[at];
    const twist = this.coordT[at];
    const slice = this.coordS[at];
    const path = this.path;
    const prevFace = at >= 1 ? ((path[at - 1] / 3) | 0) : -1;
    const prevPrevFace = at >= 2 ? ((path[at - 2] / 3) | 0) : -1;
    const base = at * 18;
    let n = 0;
    for (let face = 0; face < 6; face++) {
      if (!moveAllowed(face, prevFace, prevPrevFace)) continue;
      for (let power = 0; power < 3; power++) {
        const m = face * 3 + power;
        if (rem === 1 && G1[m]) continue; // last-step subgroup block
        const nf = t.flipMove[flip * 18 + m];
        const ns = t.sliceMove[slice * 18 + m];
        const hF = t.pruneFlipSlice[nf * SLICE_N + ns];
        if (hF > rem - 1) continue;
        const nt = t.twistMove[twist * 18 + m];
        const hT = t.pruneTwistSlice[nt * SLICE_N + ns];
        let h = Math.max(hF, hT);
        if (h > rem - 1) continue;
        if (rem - 1 < t.prun3Cap) {
          // prun3 is exact in this range and dominates TwistFlip, so
          // it replaces it (same rule as enum1) — computing both and
          // maxing them, as the V7 finisher did, is pure waste here.
          const packed = t.rawFsToSym[nf * SLICE_N + ns];
          const idx3 = (packed >>> 4) * TWIST_N + t.twistConj[nt * 16 + (packed & 15)];
          const h3 = prun3Get(t, idx3);
          if (h3 > h) h = h3;
        } else {
          const s = t.twistSymToRep[nt];
          const hTF = t.pruneTwistFlip[t.twistClassOf[nt] * FLIP_N + t.flipBySym[nf * 8 + s]];
          if (hTF > h) h = hTF;
        }
        if (h > rem - 1) continue;
        const j = base + n++;
        this.kidMove[j] = m;
        this.kidFlip[j] = nf;
        this.kidTwist[j] = nt;
        this.kidSlice[j] = ns;
        this.kidBound[j] = h;
      }
    }
    // Insertion sort by bound, ascending (n <= 18). (A flat,
    // unsorted variant was A/B-tested in the V8 sprint: identical
    // node throughput, but it lost the i007 depth-13 win and dropped
    // practice to 775,553 — bound-ordering stays.)
    for (let i = 1; i < n; i++) {
      const km = this.kidMove[base + i];
      const kf = this.kidFlip[base + i];
      const kt = this.kidTwist[base + i];
      const ks = this.kidSlice[base + i];
      const kh = this.kidBound[base + i];
      let j = i - 1;
      while (j >= 0 && this.kidBound[base + j] > kh) {
        this.kidMove[base + j + 1] = this.kidMove[base + j];
        this.kidFlip[base + j + 1] = this.kidFlip[base + j];
        this.kidTwist[base + j + 1] = this.kidTwist[base + j];
        this.kidSlice[base + j + 1] = this.kidSlice[base + j];
        this.kidBound[base + j + 1] = this.kidBound[base + j];
        j--;
      }
      this.kidMove[base + j + 1] = km;
      this.kidFlip[base + j + 1] = kf;
      this.kidTwist[base + j + 1] = kt;
      this.kidSlice[base + j + 1] = ks;
      this.kidBound[base + j + 1] = kh;
    }
    this.kidCount[at] = n;
    this.kidPtr[at] = 0;
  }

  // Runs the enumeration for at most `quantum` phase-1 nodes. Returns
  // the number of nodes consumed. Stops early when an improvement is
  // found (bestFound set) or the search space is exhausted.
  run(quantum: number): number {
    if (this.exhausted || this.blocked) return 0;
    if (!this.started) {
      this.started = true;
      this.d1 = this.h1;
      if (this.d1 >= this.goalObj.goal || this.d1 > FINISHER_DEPTH) {
        this.exhausted = true;
        return 0;
      }
      if (this.d1 > this.d1Limit) {
        this.blocked = true;
        this.reset();
        return 0;
      }
      this.reset();
    }
    let used = 0;
    while (used < quantum) {
      if (this.needEnter) {
        used++;
        this.needEnter = false;
        const at = this.depth;
        if (at === this.d1) {
          // Leaf: the prefix ends in the subgroup exactly when its
          // bound is 0 (guaranteed for generated children; checked
          // here for the root and for safety).
          this.dbgLeaves++;
          // In the subgroup exactly when all three coordinates sit at
          // their goal values (equivalent to boundPublic(...) === 0,
          // without paying for the full bound at every leaf).
          if (this.coordF[at] === 0 && this.coordT[at] === 0 && this.coordS[at] === SLICE_GOAL) {
            this.dbgCompletes++;
            const cand = this.solver.completeFromPath(this.frameCube, this.path, at, this.goalObj.goal - at);
            if (cand !== null) {
              const clean = simplifyMoves(cand);
              if (clean.length < this.goalObj.goal) {
                this.bestFound = clean;
                return used;
              }
            }
          }
          if (!this.backtrack() && !this.advance()) break;
          continue;
        }
        this.generateKids();
      }
      if (this.kidPtr[this.depth] < this.kidCount[this.depth]) {
        const at = this.depth;
        const j = at * 18 + this.kidPtr[at]++;
        this.path[at] = this.kidMove[j];
        this.depth++;
        this.coordF[this.depth] = this.kidFlip[j];
        this.coordT[this.depth] = this.kidTwist[j];
        this.coordS[this.depth] = this.kidSlice[j];
        this.needEnter = true;
      } else {
        if (!this.backtrack() && !this.advance()) break;
      }
    }
    return used;
  }
}
