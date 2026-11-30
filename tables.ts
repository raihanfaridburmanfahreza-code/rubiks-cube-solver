// Coordinates, move tables and pruning tables for a two-phase search,
// generated at startup from the cubie model in cube.ts. Everything is
// derived deterministically; nothing is read from disk or the clock.

import { solvedCube, cloneCube, applyMove } from './cube.ts';
import type { Cubie } from './cube.ts';

// ---------- coordinate encodings ----------

export function twistOf(co: Uint8Array): number {
  let idx = 0;
  for (let i = 0; i < 7; i++) idx = idx * 3 + co[i];
  return idx;
}

export function decodeTwist(idx: number, out: Uint8Array): void {
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    out[i] = idx % 3;
    sum += out[i];
    idx = (idx / 3) | 0;
  }
  out[7] = (3 - (sum % 3)) % 3;
}

export function flipOf(eo: Uint8Array): number {
  let idx = 0;
  for (let i = 0; i < 11; i++) idx = idx * 2 + eo[i];
  return idx;
}

export function decodeFlip(idx: number, out: Uint8Array): void {
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    out[i] = idx & 1;
    sum += out[i];
    idx >>= 1;
  }
  out[11] = sum & 1;
}

function choose(n: number, k: number): number {
  if (k < 0 || n < k) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

// The slice coordinate: the combinatorial index of the four positions that
// hold the middle-slice edges (cubies 8..11). In the solved cube those are
// positions 8,9,10,11, whose index is SLICE_GOAL.
export function sliceOf(ep: Uint8Array): number {
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return choose(pos[0], 1) + choose(pos[1], 2) + choose(pos[2], 3) + choose(pos[3], 4);
}

export const SLICE_GOAL = 494; // sliceOf of the solved cube

export function decodeSlice(idx: number, out: number[]): void {
  // Greedy inversion of sliceOf: pick positions from the largest down.
  let rest = idx;
  let hi = 11;
  for (let k = 4; k >= 1; k--) {
    let p = hi;
    while (choose(p, k) > rest) p--;
    out[k - 1] = p;
    rest -= choose(p, k);
    hi = p - 1;
  }
}

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

// Factorial number system index of a permutation of 0..n-1 held in p[0..n-1].
export function permOf(p: ArrayLike<number>, n: number): number {
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) smaller++;
    idx += smaller * FACT[n - 1 - i];
  }
  return idx;
}

export function decodePerm(idx: number, n: number, out: number[]): void {
  const avail: number[] = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const pick = (idx / f) | 0;
    idx -= pick * f;
    out[i] = avail[pick];
    avail.splice(pick, 1);
  }
}

// Phase-2 coordinates, read off a cubie cube that is already in the
// subgroup <U, D, R2, F2, L2, B2>.
export function cornerPermOf(cp: Uint8Array): number {
  return permOf(cp, 8);
}

export function udEdgePermOf(ep: Uint8Array): number {
  return permOf(ep, 8); // first eight entries are the U/D edges, values 0..7
}

export function slicePermOf(ep: Uint8Array): number {
  const seq = [ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8];
  return permOf(seq, 4);
}

// ---------- tables ----------

export const TWIST_N = 2187;
export const FLIP_N = 2048;
export const SLICE_N = 495;
export const PERM_N = 40320;
export const SLICE_PERM_N = 24;

// The ten phase-2 moves as move numbers: U, U2, U', D, D2, D', R2, F2, L2, B2.
export const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];

// Meet-in-the-middle for phase 2: every subgroup state within MEET_DEPTH
// moves of solved is enumerated at startup. The map value is one shortest
// move sequence from solved to that state, packed base-11 with digit =
// PHASE2_MOVES slot + 1 and the least significant digit the first move.
export const MEET_DEPTH = 6;

export function meetKey(cp: number, ep: number, sp: number): number {
  return (cp * PERM_N + ep) * SLICE_PERM_N + sp;
}

export interface Tables {
  twistMove: Uint16Array;
  flipMove: Uint16Array;
  sliceMove: Uint16Array;
  cpMove: Uint16Array;
  epMove: Uint16Array;
  spMove: Uint16Array;
  pruneTwistSlice: Uint8Array;
  pruneFlipSlice: Uint8Array;
  pruneCpSp: Uint8Array;
  pruneEpSp: Uint8Array;
  phase2Meet: Map<number, number>;
}

function repCube(mutate: (c: Cubie) => void): Cubie {
  const c = solvedCube();
  mutate(c);
  return c;
}

function bfsPrune(
  size: number,
  start: number,
  transitions: (state: number, visit: (next: number) => void) => void,
): Uint8Array {
  const dist = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  dist[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const state = queue[head++];
    const d = dist[state] + 1;
    transitions(state, (next) => {
      if (dist[next] === 255) {
        dist[next] = d;
        queue[tail++] = next;
      }
    });
  }
  return dist;
}

export function buildTables(): Tables {
  const permScratch: number[] = new Array(8);

  // Move tables: apply each move to a representative cube of every
  // coordinate value and read the coordinate back.
  const twistMove = new Uint16Array(TWIST_N * 18);
  for (let t = 0; t < TWIST_N; t++) {
    const rep = repCube((c) => decodeTwist(t, c.co));
    for (let m = 0; m < 18; m++) {
      const moved = applyMove(cloneCube(rep), m);
      twistMove[t * 18 + m] = twistOf(moved.co);
    }
  }

  const flipMove = new Uint16Array(FLIP_N * 18);
  for (let f = 0; f < FLIP_N; f++) {
    const rep = repCube((c) => decodeFlip(f, c.eo));
    for (let m = 0; m < 18; m++) {
      const moved = applyMove(cloneCube(rep), m);
      flipMove[f * 18 + m] = flipOf(moved.eo);
    }
  }

  const sliceMove = new Uint16Array(SLICE_N * 18);
  const slicePos: number[] = new Array(4);
  for (let s = 0; s < SLICE_N; s++) {
    decodeSlice(s, slicePos);
    const rep = repCube((c) => {
      const inSlice = new Array<boolean>(12).fill(false);
      for (const p of slicePos) inSlice[p] = true;
      let nextEdge = 0;
      let nextSlice = 0;
      for (let i = 0; i < 12; i++) {
        if (inSlice[i]) c.ep[i] = 8 + nextSlice++;
        else c.ep[i] = nextEdge++;
      }
    });
    for (let m = 0; m < 18; m++) {
      const moved = applyMove(cloneCube(rep), m);
      sliceMove[s * 18 + m] = sliceOf(moved.ep);
    }
  }

  // Phase-2 move tables, indexed by slot into PHASE2_MOVES.
  const cpMove = new Uint16Array(PERM_N * 10);
  const epMove = new Uint16Array(PERM_N * 10);
  const spMove = new Uint16Array(SLICE_PERM_N * 10);
  for (let p = 0; p < PERM_N; p++) {
    decodePerm(p, 8, permScratch);
    const repC = repCube((c) => {
      for (let i = 0; i < 8; i++) c.cp[i] = permScratch[i];
    });
    const repE = repCube((c) => {
      for (let i = 0; i < 8; i++) c.ep[i] = permScratch[i];
    });
    for (let k = 0; k < 10; k++) {
      cpMove[p * 10 + k] = cornerPermOf(applyMove(cloneCube(repC), PHASE2_MOVES[k]).cp);
      epMove[p * 10 + k] = udEdgePermOf(applyMove(cloneCube(repE), PHASE2_MOVES[k]).ep);
    }
  }
  for (let s = 0; s < SLICE_PERM_N; s++) {
    decodePerm(s, 4, permScratch);
    const rep = repCube((c) => {
      for (let i = 0; i < 4; i++) c.ep[8 + i] = 8 + permScratch[i];
    });
    for (let k = 0; k < 10; k++) {
      spMove[s * 10 + k] = slicePermOf(applyMove(cloneCube(rep), PHASE2_MOVES[k]).ep);
    }
  }
  // Pruning tables: BFS distances over pairs of coordinates.
  const pruneTwistSlice = bfsPrune(TWIST_N * SLICE_N, SLICE_GOAL, (state, visit) => {
    const twist = (state / SLICE_N) | 0;
    const slice = state % SLICE_N;
    for (let m = 0; m < 18; m++) {
      visit(twistMove[twist * 18 + m] * SLICE_N + sliceMove[slice * 18 + m]);
    }
  });

  const pruneFlipSlice = bfsPrune(FLIP_N * SLICE_N, SLICE_GOAL, (state, visit) => {
    const flip = (state / SLICE_N) | 0;
    const slice = state % SLICE_N;
    for (let m = 0; m < 18; m++) {
      visit(flipMove[flip * 18 + m] * SLICE_N + sliceMove[slice * 18 + m]);
    }
  });

  const pruneCpSp = bfsPrune(PERM_N * SLICE_PERM_N, 0, (state, visit) => {
    const cp = (state / SLICE_PERM_N) | 0;
    const sp = state % SLICE_PERM_N;
    for (let k = 0; k < 10; k++) {
      visit(cpMove[cp * 10 + k] * SLICE_PERM_N + spMove[sp * 10 + k]);
    }
  });

  const pruneEpSp = bfsPrune(PERM_N * SLICE_PERM_N, 0, (state, visit) => {
    const ep = (state / SLICE_PERM_N) | 0;
    const sp = state % SLICE_PERM_N;
    for (let k = 0; k < 10; k++) {
      visit(epMove[ep * 10 + k] * SLICE_PERM_N + spMove[sp * 10 + k]);
    }
  });

  // Meet-in-the-middle table for phase 2 (see MEET_DEPTH). The search
  // uses the same move-order pruning as the solver; every shortest
  // sequence has an order-canonical form of the same length, so the
  // first sequence recorded for a state (depths are tried in increasing
  // order) is a shortest one.
  const phase2Meet = new Map<number, number>();
  const meetDfs = (
    depthLeft: number, cp: number, ep: number, sp: number,
    prevFace: number, prevPrevFace: number, pack: number, place: number,
  ): void => {
    const key = meetKey(cp, ep, sp);
    if (!phase2Meet.has(key)) phase2Meet.set(key, pack);
    if (depthLeft === 0) return;
    for (let k = 0; k < 10; k++) {
      const m = PHASE2_MOVES[k];
      const face = (m / 3) | 0;
      if (face === prevFace) continue;
      if (prevFace >= 0 && face === prevPrevFace && Math.abs(face - prevFace) === 3) continue;
      if (prevFace >= 0 && face - prevFace === -3) continue;
      meetDfs(
        depthLeft - 1,
        cpMove[cp * 10 + k], epMove[ep * 10 + k], spMove[sp * 10 + k],
        face, prevFace, pack + (k + 1) * place, place * 11,
      );
    }
  };
  for (let d = 0; d <= MEET_DEPTH; d++) meetDfs(d, 0, 0, 0, -1, -1, 0, 1);

  return {
    twistMove, flipMove, sliceMove, cpMove, epMove, spMove,
    pruneTwistSlice, pruneFlipSlice, pruneCpSp, pruneEpSp,
    phase2Meet,
  };
}
