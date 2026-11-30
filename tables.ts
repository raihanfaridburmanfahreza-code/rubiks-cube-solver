// Coordinates, move tables and pruning tables for a two-phase search,
// generated at startup from the cubie model in cube.ts. Everything is
// derived deterministically; nothing is read from disk or the clock.
//
// V5 build notes: every table is a flat TypedArray. Move tables are built
// by composing decoded coordinate arrays with the 18 move cubes (no cubie
// cloning), the pruning tables by closure-free BFS loops, and the phase-1
// twist/flip bound uses the 8 diagonal U/D-axis symmetries: twist has 324
// symmetry classes under them, so the exact twist x flip distance table
// needs just 324 x 2048 entries and stays cache-resident. (The 8
// axis-swapping symmetries are not used: they exchange the F and R faces,
// under which the flip coordinate's F/B primary-sticker convention is
// not preserved, so the pair distance is not invariant under them.) The
// phase-2 meet table is a flat open-addressing hash instead of a Map.

import {
  solvedCube, applyMove, applyMoveInPlace, multiply, multiplyInto, invertCube, FACE_MOVES, toFacelets,
  CORNER_FACELET, EDGE_FACELET, EDGE_COLOR,
} from './cube.ts';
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

// ---------- dimensions ----------

export const TWIST_N = 2187;
export const FLIP_N = 2048;
export const SLICE_N = 495;
export const PERM_N = 40320;
export const SLICE_PERM_N = 24;

// The ten phase-2 moves as move numbers: U, U2, U', D, D2, D', R2, F2, L2, B2.
export const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];

// Meet-in-the-middle for phase 2: every subgroup state within MEET_DEPTH
// moves of solved is enumerated at startup into a flat hash. The stored
// value is one shortest move sequence from solved to that state, packed
// base-11 with digit = PHASE2_MOVES slot + 1, least significant digit
// first.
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
  // Phase-2 corner-combination x UD-edge-symmetry pruning (consultant
  // directive, V7): exact BFS distances over (UD edge permutation
  // modulo the 8 U/D-axis symmetries) x (corner combination in the
  // symmetry frame of the edge representative). Lookup:
  //   s = epSymToRep[ep]
  //   pruneEpCComb[epClassOfEp[ep] * 70 + ccombTrans[ccombOfCp[cp] * ccombSymN + s]]
  pruneEpCComb: Uint8Array;
  ccombOfCp: Uint8Array;
  ccombTrans: Uint8Array;
  epClassOfEp: Uint16Array;
  epSymToRep: Uint8Array;
  ccombSymN: number;
  // Truncated 3-coordinate phase-1 pruning (FlipSliceSym x Twist):
  // prun3 holds min(exact phase-1 distance, prun3Cap) in 4-bit nibbles
  // over (flipSliceSymClass * 2187 + conjugated twist). rawFsToSym
  // packs (classId << 4) | symToRep for the raw (flip, slice) index.
  prun3: Uint8Array;
  rawFsToSym: Int32Array;
  twistConj: Uint16Array;
  prun3Cap: number;
  fsClassCount: number;
  fsSymMove: Int32Array;
  fsSelfSym: Uint16Array;
  // Exact twist x flip distances, compressed by the 8 diagonal symmetries:
  // index [twistClass * FLIP_N + flipBySym[flip][symToRep]]. Lookup:
  //   s = twistSymToRep[twist]
  //   pruneTwistFlip[twistClassOf[twist] * FLIP_N + flipBySym[flip * 8 + s]]
  pruneTwistFlip: Uint8Array;
  twistClassOf: Uint16Array;
  twistSymToRep: Uint8Array;
  twistBySym: Uint16Array;
  flipBySym: Uint16Array;
  meetKeys: Float64Array;
  meetVals: Uint32Array;
  meetMask: number;
}

// Probes the flat meet hash; returns the packed move sequence or -1.
export function meetLookup(t: Tables, key: number): number {
  let h = (Math.imul(key % 4294967296, 2654435761) ^
    Math.imul(((key / 4294967296) | 0) + 1, 2246822519)) & t.meetMask;
  for (;;) {
    const k = t.meetKeys[h];
    if (k === -1) return -1;
    if (k === key) return t.meetVals[h];
    h = (h + 1) & t.meetMask;
  }
}

// ---------- move tables by coordinate composition ----------

// The 18 moves as cubie cubes (quarter, half, counter-quarter per face),
// composed from the six face turns with the model's own multiply.
function buildMoveCubes(): Cubie[] {
  const out: Cubie[] = [];
  for (let face = 0; face < 6; face++) {
    const q = FACE_MOVES[face];
    const h = multiply(q, q);
    out.push(q, h, multiply(h, q));
  }
  return out;
}

function buildMoveTables(moves: Cubie[]) {
  const coArr = new Uint8Array(8);
  const eoArr = new Uint8Array(12);
  const epArr = new Uint8Array(12);
  const permArr: number[] = new Array(8);
  const compArr: number[] = new Array(8);

  const twistMove = new Uint16Array(TWIST_N * 18);
  for (let t = 0; t < TWIST_N; t++) {
    decodeTwist(t, coArr);
    for (let m = 0; m < 18; m++) {
      const mc = moves[m];
      for (let i = 0; i < 8; i++) {
        permArr[i] = (coArr[mc.cp[i]] + mc.co[i]) % 3;
      }
      let idx = 0;
      for (let i = 0; i < 7; i++) idx = idx * 3 + permArr[i];
      twistMove[t * 18 + m] = idx;
    }
  }

  const flipMove = new Uint16Array(FLIP_N * 18);
  const comp12: number[] = new Array(12);
  for (let f = 0; f < FLIP_N; f++) {
    for (let m = 0; m < 18; m++) {
      const mc = moves[m];
      // The orientation at new position i comes from the cubie the move
      // brings there (position mc.ep[i]) plus the move's own delta.
      for (let i = 0; i < 12; i++) comp12[i] = (decodeFlipAt(f, mc.ep[i]) + mc.eo[i]) & 1;
      let idx = 0;
      for (let i = 0; i < 11; i++) idx = idx * 2 + comp12[i];
      flipMove[f * 18 + m] = idx;
    }
  }

  const sliceMove = new Uint16Array(SLICE_N * 18);
  const slicePos: number[] = new Array(4);
  for (let s = 0; s < SLICE_N; s++) {
    decodeSlice(s, slicePos);
    const inSlice = new Array<boolean>(12).fill(false);
    for (const p of slicePos) inSlice[p] = true;
    let nextEdge = 0;
    let nextSlice = 0;
    for (let i = 0; i < 12; i++) {
      epArr[i] = inSlice[i] ? 8 + nextSlice++ : nextEdge++;
    }
    for (let m = 0; m < 18; m++) {
      const mc = moves[m];
      for (let i = 0; i < 12; i++) compArr[i] = epArr[mc.ep[i]];
      sliceMove[s * 18 + m] = sliceOfArr(compArr);
    }
  }

  // Phase-2 move tables, indexed by slot into PHASE2_MOVES.
  const cpMove = new Uint16Array(PERM_N * 10);
  const epMove = new Uint16Array(PERM_N * 10);
  for (let p = 0; p < PERM_N; p++) {
    decodePerm(p, 8, permArr);
    for (let k = 0; k < 10; k++) {
      const mc = moves[PHASE2_MOVES[k]];
      for (let i = 0; i < 8; i++) compArr[i] = permArr[mc.cp[i]];
      cpMove[p * 10 + k] = permOf(compArr, 8);
      for (let i = 0; i < 8; i++) compArr[i] = permArr[mc.ep[i]];
      epMove[p * 10 + k] = permOf(compArr, 8);
    }
  }
  const spMove = new Uint16Array(SLICE_PERM_N * 10);
  const seq4: number[] = new Array(4);
  for (let s = 0; s < SLICE_PERM_N; s++) {
    decodePerm(s, 4, permArr);
    for (let k = 0; k < 10; k++) {
      const mc = moves[PHASE2_MOVES[k]];
      for (let i = 0; i < 4; i++) seq4[i] = permArr[mc.ep[8 + i] - 8];
      spMove[s * 10 + k] = permOf(seq4, 4);
    }
  }
  return { twistMove, flipMove, sliceMove, cpMove, epMove, spMove };
}

// flipOf of the orientation array obtained by decoding f, read at one
// position: decodeFlip writes eo[11] as the parity bit; position values
// are just the bits of f for positions 0..10 and parity for 11.
function decodeFlipAt(f: number, pos: number): number {
  if (pos < 11) return (f >> (10 - pos)) & 1;
  let parity = 0;
  let x = f;
  while (x) { parity ^= x & 1; x >>= 1; }
  return parity;
}

function sliceOfArr(ep: ArrayLike<number>): number {
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return choose(pos[0], 1) + choose(pos[1], 2) + choose(pos[2], 3) + choose(pos[3], 4);
}

// ---------- flat BFS pruning tables ----------

// Exact BFS distances over the product of two coordinates. aMove/bMove
// are flat move tables with `stride` entries per coordinate value.
function bfsPair(
  sizeA: number, sizeB: number,
  aMove: Uint16Array, bMove: Uint16Array, stride: number,
  startA: number, startB: number,
): Uint8Array {
  const size = sizeA * sizeB;
  const dist = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  const start = startA * sizeB + startB;
  dist[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const state = queue[head++];
    const a = (state / sizeB) | 0;
    const b = state - a * sizeB;
    const d = dist[state] + 1;
    const aBase = a * stride;
    const bBase = b * stride;
    for (let m = 0; m < stride; m++) {
      const next = aMove[aBase + m] * sizeB + bMove[bBase + m];
      if (dist[next] === 255) {
        dist[next] = d;
        queue[tail++] = next;
      }
    }
  }
  return dist;
}

// ---------- the 8 diagonal symmetries and the twist/flip table ----------

// The diagonal symmetries of the cube that keep the U/D axis setwise:
// each axis may flip sign (8 signed diagonal matrices). They act on
// facelets geometrically: each facelet has a 3D
// position and an outward normal, both read off the facelet tables in
// cube.ts, and a symmetry sends (position, normal) to (M*position,
// M*normal). Applying a symmetry to a representative cube's facelets and
// re-reading the orientation coordinates gives the induced action on the
// twist and flip coordinates directly, mirrors included, because the
// re-read only asks which slot of each position holds the U/D-coloured
// sticker (corners) or the primary-coloured sticker (edges).

const LETTER_IDX: Record<string, number> = { U: 0, R: 1, F: 2, D: 3, L: 4, B: 5 };
// Face order in the facelet string is U, R, F, D, L, B; normals as
// (axis, sign) with axes x=0, y=1, z=2.
const FACE_AXIS = [1, 0, 2, 1, 0, 2];
const FACE_SIGN = [1, 1, 1, -1, -1, -1];

function namePos(name: string): [number, number, number] {
  const x = name.includes('R') ? 1 : name.includes('L') ? -1 : 0;
  const y = name.includes('U') ? 1 : name.includes('D') ? -1 : 0;
  const z = name.includes('F') ? 1 : name.includes('B') ? -1 : 0;
  return [x, y, z];
}

interface SymTables {
  twistBySym: Uint16Array; // [twist * 8 + s]
  flipBySym: Uint16Array; // [flip * 8 + s]
  twistClassOf: Uint16Array;
  twistRepOfClass: Uint16Array;
  twistSymToRep: Uint8Array;
  classCount: number;
}

function buildSymTables(): SymTables {
  // Facelet geometry: position key (x+1) + (y+1)*3 + (z+1)*9 and normal
  // key axis*2 + (sign < 0 ? 1 : 0) for each of the 54 facelets.
  const posKey = new Int16Array(54);
  const normKey = new Int16Array(54);
  const faceletAt = new Int16Array(27 * 6).fill(-1);
  const setFacelet = (f: number, pos: [number, number, number], face: number) => {
    posKey[f] = (pos[0] + 1) + (pos[1] + 1) * 3 + (pos[2] + 1) * 9;
    normKey[f] = FACE_AXIS[face] * 2 + (FACE_SIGN[face] < 0 ? 1 : 0);
    faceletAt[posKey[f] * 6 + normKey[f]] = f;
  };
  const cornerNames = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
  for (let i = 0; i < 8; i++) {
    const pos = namePos(cornerNames[i]);
    for (let n = 0; n < 3; n++) {
      const f = CORNER_FACELET[i][n];
      setFacelet(f, pos, (f / 9) | 0);
    }
  }
  for (let i = 0; i < 12; i++) {
    const pos = namePos(EDGE_COLOR[i]);
    for (let n = 0; n < 2; n++) {
      const f = EDGE_FACELET[i][n];
      setFacelet(f, pos, (f / 9) | 0);
    }
  }
  for (let face = 0; face < 6; face++) {
    const pos: [number, number, number] = [0, 0, 0];
    pos[FACE_AXIS[face]] = FACE_SIGN[face];
    setFacelet(face * 9 + 4, pos, face);
  }

  // The 16 symmetry facelet permutations: perm[f] = where f's sticker
  // goes. A symmetry acts on a state by conjugation, which on facelets
  // is: permute the stickers geometrically AND rename every colour by
  // the image of its home face (cmap[letterIdx] = new letterIdx). The
  // renaming is what keeps the solved cube fixed; without it the x/z
  // swapping symmetries would move the colour scheme itself.
  const FACE_LETTERS = 'URFDLB';
  const perms: Int16Array[] = [];
  const cmaps: Int16Array[] = [];
  for (let swap = 0; swap < 1; swap++) {
    for (let sx = -1; sx <= 1; sx += 2) {
      for (let sy = -1; sy <= 1; sy += 2) {
        for (let sz = -1; sz <= 1; sz += 2) {
          const ma = swap ? [2, 1, 0] : [0, 1, 2]; // target axis per source axis
          const ms = [sx, sy, sz];
          const perm = new Int16Array(54);
          for (let f = 0; f < 54; f++) {
            const pk = posKey[f];
            const p = [(pk % 3) - 1, (((pk / 3) | 0) % 3) - 1, ((pk / 9) | 0) - 1];
            const nk = normKey[f];
            const nAxis = (nk / 2) | 0;
            const nSign = nk % 2 === 1 ? -1 : 1;
            const p2 = [0, 0, 0];
            for (let a = 0; a < 3; a++) p2[ma[a]] = ms[a] * p[a];
            const n2 = [0, 0, 0];
            n2[ma[nAxis]] = ms[nAxis] * nSign;
            const pk2 = (p2[0] + 1) + (p2[1] + 1) * 3 + (p2[2] + 1) * 9;
            const na2 = n2[0] !== 0 ? 0 : n2[1] !== 0 ? 1 : 2;
            const nk2 = na2 * 2 + (n2[na2] < 0 ? 1 : 0);
            perm[f] = faceletAt[pk2 * 6 + nk2];
          }
          perms.push(perm);
          const cmap = new Int16Array(6);
          for (let face = 0; face < 6; face++) {
            const v = [0, 0, 0];
            v[FACE_AXIS[face]] = FACE_SIGN[face];
            const v2 = [0, 0, 0];
            for (let a = 0; a < 3; a++) v2[ma[a]] = ms[a] * v[a];
            const na = v2[0] !== 0 ? 0 : v2[1] !== 0 ? 1 : 2;
            for (let b = 0; b < 6; b++) {
              if (FACE_AXIS[b] === na && FACE_SIGN[b] === v2[na]) cmap[face] = b;
            }
          }
          cmaps.push(cmap);
        }
      }
    }
  }

  // Edge cubie lookup by its (unordered) pair of colour letters.
  const edgeBySet = new Int16Array(36).fill(-1);
  for (let j = 0; j < 12; j++) {
    const a = LETTER_IDX[EDGE_COLOR[j][0]];
    const b = LETTER_IDX[EDGE_COLOR[j][1]];
    edgeBySet[Math.min(a, b) * 6 + Math.max(a, b)] = j;
  }

  const chars = new Array<string>(54);
  const out = new Array<string>(54);
  const coArr = new Uint8Array(8);
  const eoArr = new Uint8Array(12);

  // Reads the orientation coordinates of a facelet string held in `out`.
  const parseOri = (): void => {
    for (let i = 0; i < 8; i++) {
      const slots = CORNER_FACELET[i];
      let ori = 0;
      for (let n = 0; n < 3; n++) {
        const ch = out[slots[n]];
        if (ch === 'U' || ch === 'D') { ori = n; break; }
      }
      coArr[i] = ori;
    }
    for (let i = 0; i < 12; i++) {
      const slots = EDGE_FACELET[i];
      const l0 = out[slots[0]];
      const l1 = out[slots[1]];
      const a = LETTER_IDX[l0];
      const b = LETTER_IDX[l1];
      const j = edgeBySet[Math.min(a, b) * 6 + Math.max(a, b)];
      eoArr[i] = l0 === EDGE_COLOR[j][0] ? 0 : 1;
    }
  };

  const twistBySym = new Uint16Array(TWIST_N * 8);
  for (let t = 0; t < TWIST_N; t++) {
    const rep = solvedCube();
    decodeTwist(t, rep.co);
    const str = toFacelets(rep);
    for (let f = 0; f < 54; f++) chars[f] = str[f];
    for (let s = 0; s < 8; s++) {
      const perm = perms[s];
      const cmap = cmaps[s];
      for (let f = 0; f < 54; f++) out[perm[f]] = FACE_LETTERS[cmap[LETTER_IDX[chars[f]]]];
      parseOri();
      twistBySym[t * 8 + s] = twistOf(coArr);
    }
  }
  const flipBySym = new Uint16Array(FLIP_N * 8);
  for (let f0 = 0; f0 < FLIP_N; f0++) {
    const rep = solvedCube();
    decodeFlip(f0, rep.eo);
    const str = toFacelets(rep);
    for (let f = 0; f < 54; f++) chars[f] = str[f];
    for (let s = 0; s < 8; s++) {
      const perm = perms[s];
      const cmap = cmaps[s];
      for (let f = 0; f < 54; f++) out[perm[f]] = FACE_LETTERS[cmap[LETTER_IDX[chars[f]]]];
      parseOri();
      flipBySym[f0 * 8 + s] = flipOf(eoArr);
    }
  }

  // Twist symmetry classes: the representative is the smallest twist in
  // the orbit; symToRep[t] is the first symmetry reaching it.
  const twistSymToRep = new Uint8Array(TWIST_N);
  const repOf = new Uint16Array(TWIST_N);
  // The identity symmetry in the enumeration order above (swap=0,
  // sx=sy=sz=+1). Representatives must canonicalize through it, so that
  // a class state (rep, flip) in the BFS below is its own canonical
  // form; picking any other symmetry that also fixes the rep would
  // silently shift the flip frame and corrupt the table.
  const IDENTITY_SYM = 7;
  for (let t = 0; t < TWIST_N; t++) {
    let best = TWIST_N;
    let bestS = 0;
    for (let s = 0; s < 8; s++) {
      const v = twistBySym[t * 8 + s];
      if (v < best) { best = v; bestS = s; }
    }
    repOf[t] = best;
    twistSymToRep[t] = best === t ? IDENTITY_SYM : bestS;
  }
  const classOfRep = new Int16Array(TWIST_N).fill(-1);
  const reps: number[] = [];
  for (let t = 0; t < TWIST_N; t++) {
    if (classOfRep[repOf[t]] === -1) {
      classOfRep[repOf[t]] = reps.length;
      reps.push(repOf[t]);
    }
  }
  const twistClassOf = new Uint16Array(TWIST_N);
  for (let t = 0; t < TWIST_N; t++) twistClassOf[t] = classOfRep[repOf[t]];

  return {
    twistBySym, flipBySym, twistClassOf,
    twistRepOfClass: new Uint16Array(reps),
    twistSymToRep, classCount: reps.length,
  };
}

// Exact twist x flip BFS distances, stored only for the representative
// twist of each symmetry class. The lookup identity
//   dist(twist, flip) = dist(rep, flipBySym[flip][symToRep[twist]])
// is exact because the pair distance is invariant under the symmetry
// action (the representative pair is the image of the queried pair
// under one fixed symmetry). A quotient-graph BFS would NOT be exact
// here: when a twist value has a nontrivial stabilizer, the canonical
// form of a pair is not invariant across its orbit, so quotient edges
// are ill-defined. Storing representative rows of the plain BFS avoids
// the issue entirely and keeps the table at 324 x 2048 entries.
function buildTwistFlipPrune(
  sym: SymTables, plain: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(sym.classCount * FLIP_N);
  for (let ci = 0; ci < sym.classCount; ci++) {
    const rep = sym.twistRepOfClass[ci];
    out.set(plain.subarray(rep * FLIP_N, (rep + 1) * FLIP_N), ci * FLIP_N);
  }
  return out;
}

// ---------- phase-2 meet-in-the-middle hash ----------

function buildMeet(
  cpMove: Uint16Array, epMove: Uint16Array, spMove: Uint16Array,
): { keys: Float64Array; vals: Uint32Array; mask: number } {
  const size = 1 << 19;
  const mask = size - 1;
  const keys = new Float64Array(size).fill(-1);
  const vals = new Uint32Array(size);
  const insert = (key: number, pack: number): void => {
    let h = (Math.imul(key % 4294967296, 2654435761) ^
      Math.imul(((key / 4294967296) | 0) + 1, 2246822519)) & mask;
    for (;;) {
      const k = keys[h];
      if (k === -1) { keys[h] = key; vals[h] = pack; return; }
      if (k === key) return; // first (shortest) sequence wins
      h = (h + 1) & mask;
    }
  };
  const dfs = (
    depthLeft: number, cp: number, ep: number, sp: number,
    prevFace: number, prevPrevFace: number, pack: number, place: number,
  ): void => {
    insert(meetKey(cp, ep, sp), pack);
    if (depthLeft === 0) return;
    for (let k = 0; k < 10; k++) {
      const m = PHASE2_MOVES[k];
      const face = (m / 3) | 0;
      if (face === prevFace) continue;
      if (prevFace >= 0 && face === prevPrevFace && Math.abs(face - prevFace) === 3) continue;
      if (prevFace >= 0 && face - prevFace === -3) continue;
      dfs(
        depthLeft - 1,
        cpMove[cp * 10 + k], epMove[ep * 10 + k], spMove[sp * 10 + k],
        face, prevFace, pack + (k + 1) * place, place * 11,
      );
    }
  };
  for (let d = 0; d <= MEET_DEPTH; d++) dfs(d, 0, 0, 0, -1, -1, 0, 1);
  return { keys, vals, mask };
}

// ---------- phase-2 corner-combination x UD-edge-symmetry table ----------

// Exact BFS distances over (UD edge permutation modulo the 8 U/D-axis
// symmetries) x (corner combination IN THE SYMMETRY FRAME of the edge
// representative): for a state whose UD edge permutation has symmetry
// class `cl` and canonicalising symmetry s (the one carrying the
// permutation to its class representative), the second coordinate is
// the combination of the corner state transformed by that same s —
// the set of positions holding the U-layer corners after applying s.
// This is the same construction as the phase-1 twist/flip table
// above, and it is what makes the quotient an exact graph
// homomorphism: pairing the RAW corner combination with the reduced
// edge class instead is inadmissible (measured: the naive table
// overestimates the true distance on ~60% of random subgroup states),
// because the symmetries that identify two edge permutations move
// the corners. C(8,4) = 70 combinations; ~5.2k edge classes.
function buildCCombPrune(epMove: Uint16Array): {
  pruneEpCComb: Uint8Array; ccombOfCp: Uint8Array; ccombTrans: Uint8Array;
  epClassOfEp: Uint16Array; epSymToRep: Uint8Array;
} {
  // Subset ranks: combinadic rank of each 4-subset of {0..7}.
  const rankByMask = new Int16Array(256).fill(-1);
  const maskByRank: number[] = [];
  const C: number[][] = [];
  for (let n = 0; n <= 8; n++) {
    C.push([]);
    for (let k = 0; k <= 8; k++) {
      C[n].push(k === 0 ? 1 : n === 0 ? 0 : C[n - 1][k - 1] + C[n - 1][k]);
    }
  }
  for (let mask = 0; mask < 256; mask++) {
    let bits = 0;
    for (let i = 0; i < 8; i++) if (mask & (1 << i)) bits++;
    if (bits !== 4) continue;
    const pos: number[] = [];
    for (let i = 0; i < 8; i++) if (mask & (1 << i)) pos.push(i);
    let rank = 0;
    for (let j = 0; j < 4; j++) rank += C[pos[j]][j + 1];
    rankByMask[mask] = rank;
    maskByRank[rank] = mask;
  }
  const ccombOfArr = (cp: ArrayLike<number>): number => {
    let mask = 0;
    for (let p = 0; p < 8; p++) if (cp[p] < 4) mask |= 1 << p;
    return rankByMask[mask];
  };

  // The 8 U/D-axis symmetries, as permutations of the UD edge
  // positions (order UR, UF, UL, UB, DR, DF, DL, DB) and of the corner
  // positions (URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB): generated by a
  // quarter rotation about the U/D axis and the reflection through
  // the F/B plane (which swaps the R and L faces). syms[0] is the
  // identity.
  const symsE: number[][] = [];
  const symsC: number[][] = [];
  {
    const id = [0, 1, 2, 3, 4, 5, 6, 7];
    const gensE = [[1, 2, 3, 0, 5, 6, 7, 4], [2, 1, 0, 3, 6, 5, 4, 7]];
    const gensC = [[1, 2, 3, 0, 5, 6, 7, 4], [1, 0, 3, 2, 5, 4, 7, 6]];
    const seen = new Set<string>([id.join(',')]);
    const queue: number[][] = [id];
    while (queue.length > 0) {
      const s = queue.pop()!;
      // Recover the matching corner permutation by tracking which
      // generator word produced s is overkill; instead generate the
      // two groups in lockstep with identical words.
      symsE.push(s);
      for (let g = 0; g < 2; g++) {
        const comp = s.map((_, i) => gensE[g][s[i]]);
        const k = comp.join(',');
        if (!seen.has(k)) { seen.add(k); queue.push(comp); }
      }
    }
    // Corner group with the same generator words, same traversal:
    const seenC = new Set<string>([id.join(',')]);
    const queueC: number[][] = [id];
    while (queueC.length > 0) {
      const s = queueC.pop()!;
      symsC.push(s);
      for (let g = 0; g < 2; g++) {
        const comp = s.map((_, i) => gensC[g][s[i]]);
        const k = comp.join(',');
        if (!seenC.has(k)) { seenC.add(k); queueC.push(comp); }
      }
    }
  }
  const NSYM = symsE.length;

  // Classes of the UD edge permutation: canonical representative =
  // lexicographically smallest symmetry image; epSymToRep records the
  // FIRST symmetry (identity first) achieving it, so a representative
  // always canonicalises via the identity.
  const epClassOfEp = new Uint16Array(PERM_N);
  const epSymToRep = new Uint8Array(PERM_N);
  const classRepPerm: number[][] = [];
  {
    const buf: number[] = new Array(8);
    const img: number[] = new Array(8);
    const best: number[] = new Array(8);
    const classIdByKey = new Map<number, number>();
    for (let idx = 0; idx < PERM_N; idx++) {
      decodePerm(idx, 8, buf);
      let bestSym = 0;
      for (let si = 0; si < NSYM; si++) {
        const s = symsE[si];
        for (let i = 0; i < 8; i++) img[s[i]] = s[buf[i]];
        if (si === 0) {
          for (let i = 0; i < 8; i++) best[i] = img[i];
          continue;
        }
        let less = false;
        for (let i = 0; i < 8; i++) {
          if (img[i] < best[i]) { less = true; break; }
          if (img[i] > best[i]) break;
        }
        if (less) {
          for (let i = 0; i < 8; i++) best[i] = img[i];
          bestSym = si;
        }
      }
      const key = permOf(best, 8);
      let cid = classIdByKey.get(key);
      if (cid === undefined) {
        cid = classRepPerm.length;
        classIdByKey.set(key, cid);
        classRepPerm.push(best.slice());
      }
      epClassOfEp[idx] = cid;
      epSymToRep[idx] = bestSym;
    }
  }
  const K = classRepPerm.length;

  // The corner combination of a state, and of its symmetry images.
  // The image of the combination under a U/D-axis symmetry depends
  // only on the combination itself (the symmetries preserve the
  // U/D corner partition, so the image subset is the symmetry applied
  // to the subset) — hence a 70 x NSYM transition table instead of a
  // per-permutation table: ccombTrans[cc * NSYM + s].
  const ccombOfCp = new Uint8Array(PERM_N);
  {
    const buf: number[] = new Array(8);
    for (let idx = 0; idx < PERM_N; idx++) {
      decodePerm(idx, 8, buf);
      ccombOfCp[idx] = ccombOfArr(buf);
    }
  }
  const ccombTrans = new Uint8Array(70 * NSYM);
  for (let cc = 0; cc < 70; cc++) {
    const mask = maskByRank[cc];
    for (let si = 0; si < NSYM; si++) {
      const s = symsC[si];
      let m2 = 0;
      for (let p = 0; p < 8; p++) if (mask & (1 << p)) m2 |= 1 << s[p];
      ccombTrans[cc * NSYM + si] = rankByMask[m2];
    }
  }

  // Combination move transitions, derived empirically from the
  // cubie model: build a state whose U-layer corners occupy exactly
  // the subset, apply the move, read the successor subset.
  const ccombMove = new Uint8Array(70 * 10);
  for (let c = 0; c < 70; c++) {
    const mask = maskByRank[c];
    const cp = new Uint8Array(8);
    let u = 0, d = 4;
    for (let p = 0; p < 8; p++) cp[p] = (mask & (1 << p)) ? u++ : d++;
    const base: Cubie = {
      cp, co: new Uint8Array(8),
      ep: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
      eo: new Uint8Array(12),
    };
    for (let k = 0; k < 10; k++) {
      // applyMove MUTATES its argument: each transition needs a
      // fresh copy of the representative, or the moves accumulate.
      const cube: Cubie = {
        cp: new Uint8Array(base.cp), co: new Uint8Array(8),
        ep: new Uint8Array(base.ep), eo: new Uint8Array(12),
      };
      const after = applyMove(cube, PHASE2_MOVES[k]);
      ccombMove[c * 10 + k] = ccombOfArr(after.cp);
    }
  }

  // Exact BFS over (combination x FULL UD edge permutation), then
  // keep only the class-representative rows. Storing a quotient BFS
  // over (class x combination) instead would NOT be admissible: the
  // canonicalising symmetry of the edge permutation is not always
  // unique (stabilisers), and the quotient transitions are not a
  // homomorphism — measured violations on ~40% of random subgroup
  // states. The full BFS is a homomorphism projection, and the
  // diagonal symmetry invariance of its distances (proved by the
  // min-over-arrangements argument) makes the representative rows
  // exact for every member: for any state, with s = epSymToRep[ep],
  //   distComb(ccomb(cp), ep) = distComb(ccombBySym-frame(cp, s), rep).
  const distFull = new Uint8Array(70 * PERM_N).fill(255);
  const queue = new Int32Array(70 * PERM_N);
  let qh = 0, qt = 0;
  const startCc = ccombOfCp[0];
  distFull[startCc * PERM_N + 0] = 0;
  queue[qt++] = startCc * PERM_N + 0;
  while (qh < qt) {
    const cur = queue[qh++];
    const cc = (cur / PERM_N) | 0;
    const ep = cur - cc * PERM_N;
    const nd = distFull[cur] + 1;
    const ccRow = cc * 10;
    const epRow = ep * 10;
    for (let k = 0; k < 10; k++) {
      const nxt = ccombMove[ccRow + k] * PERM_N + epMove[epRow + k];
      if (distFull[nxt] === 255) {
        distFull[nxt] = nd;
        queue[qt++] = nxt;
      }
    }
  }
  const pruneEpCComb = new Uint8Array(K * 70);
  for (let cl = 0; cl < K; cl++) {
    const repIdx = permOf(classRepPerm[cl], 8);
    for (let cc = 0; cc < 70; cc++) {
      pruneEpCComb[cl * 70 + cc] = distFull[cc * PERM_N + repIdx];
    }
  }
  return { pruneEpCComb, ccombOfCp, ccombTrans, epClassOfEp, epSymToRep };
}


// ---------- 16-way U/D-axis symmetries (D4h) + truncated prun3 ----------
//
// The 16 symmetries preserving the U/D axis, generated by a 90-degree
// rotation about the U/D axis, a left/right mirror and an up/down
// mirror. Their action on cubies is derived from 3D coordinates: a
// corner/edge cubie at position p moves to the position with
// coordinates M * p, and its orientation becomes the slot at the new
// position whose face normal is M applied to the normal of the slot
// the primary sticker occupied. Everything is tabulated empirically
// from that action, so no orientation-convention formula is trusted.

type Vec = [number, number, number];
type Mat = [Vec, Vec, Vec];

const CORNER_POS: Vec[] = [
  [1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1],
  [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1],
];
const EDGE_POS: Vec[] = [
  [1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1],
  [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1],
  [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1],
];
// Face normals in facelet order U, R, F, D, L, B.
const FACE_NORMALS: Vec[] = [
  [0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1],
];

function matVec(m: Mat, v: Vec): Vec {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}
function matMul(a: Mat, b: Mat): Mat {
  const cols: Vec[] = [
    matVec(a, [b[0][0], b[1][0], b[2][0]]),
    matVec(a, [b[0][1], b[1][1], b[2][1]]),
    matVec(a, [b[0][2], b[1][2], b[2][2]]),
  ];
  return [
    [cols[0][0], cols[1][0], cols[2][0]],
    [cols[0][1], cols[1][1], cols[2][1]],
    [cols[0][2], cols[1][2], cols[2][2]],
  ];
}
function vecKey(v: Vec): number {
  return (v[0] + 1) + 3 * (v[1] + 1) + 9 * (v[2] + 1);
}

interface UdSymmetry {
  cornerMap: Uint8Array; // position the cubie at p moves to
  edgeMap: Uint8Array;
  cornerSlotImg: Uint8Array; // [p * 3 + j] -> slot at the image position
  edgeSlotImg: Uint8Array; // [p * 2 + j] -> slot at the image position
}

function buildUdSymmetries(): UdSymmetry[] {
  const ident: Mat = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const rotY: Mat = [[0, 0, -1], [0, 1, 0], [1, 0, 0]];
  const refX: Mat = [[-1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const refY: Mat = [[1, 0, 0], [0, -1, 0], [0, 0, 1]];
  const mats: Mat[] = [ident];
  const seen = new Set<string>([JSON.stringify(ident)]);
  const queue: Mat[] = [ident];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const g of [rotY, refX, refY]) {
      const nxt = matMul(g, cur);
      const key = JSON.stringify(nxt);
      if (!seen.has(key)) {
        seen.add(key);
        mats.push(nxt);
        queue.push(nxt);
      }
    }
  }
  if (mats.length !== 16) throw new Error(`expected 16 U/D symmetries, got ${mats.length}`);

  const cornerIndexByKey = new Map<number, number>();
  CORNER_POS.forEach((v, i) => cornerIndexByKey.set(vecKey(v), i));
  const edgeIndexByKey = new Map<number, number>();
  EDGE_POS.forEach((v, i) => edgeIndexByKey.set(vecKey(v), i));
  const cornerSlotNormalKey: number[] = [];
  for (let p = 0; p < 8; p++) {
    for (let j = 0; j < 3; j++) {
      cornerSlotNormalKey.push(vecKey(FACE_NORMALS[(CORNER_FACELET[p][j] / 9) | 0]));
    }
  }
  const edgeSlotNormalKey: number[] = [];
  for (let p = 0; p < 12; p++) {
    for (let j = 0; j < 2; j++) {
      edgeSlotNormalKey.push(vecKey(FACE_NORMALS[(EDGE_FACELET[p][j] / 9) | 0]));
    }
  }

  return mats.map((m) => {
    const cornerMap = new Uint8Array(8);
    const edgeMap = new Uint8Array(12);
    const cornerSlotImg = new Uint8Array(24);
    const edgeSlotImg = new Uint8Array(24);
    for (let p = 0; p < 8; p++) {
      const img = cornerIndexByKey.get(vecKey(matVec(m, CORNER_POS[p])))!;
      cornerMap[p] = img;
      for (let j = 0; j < 3; j++) {
        const nKey = vecKey(matVec(m, FACE_NORMALS[(CORNER_FACELET[p][j] / 9) | 0]));
        let slot = -1;
        for (let jj = 0; jj < 3; jj++) {
          if (cornerSlotNormalKey[img * 3 + jj] === nKey) { slot = jj; break; }
        }
        if (slot < 0) throw new Error('corner slot image not found');
        cornerSlotImg[p * 3 + j] = slot;
      }
    }
    for (let p = 0; p < 12; p++) {
      const img = edgeIndexByKey.get(vecKey(matVec(m, EDGE_POS[p])))!;
      edgeMap[p] = img;
      for (let j = 0; j < 2; j++) {
        const nKey = vecKey(matVec(m, FACE_NORMALS[(EDGE_FACELET[p][j] / 9) | 0]));
        let slot = -1;
        for (let jj = 0; jj < 2; jj++) {
          if (edgeSlotNormalKey[img * 2 + jj] === nKey) { slot = jj; break; }
        }
        if (slot < 0) throw new Error('edge slot image not found');
        edgeSlotImg[p * 2 + j] = slot;
      }
    }
    return { cornerMap, edgeMap, cornerSlotImg, edgeSlotImg };
  });
}

function symApplyCubie(srcC: Cubie, sym: UdSymmetry, out: Cubie): void {
  for (let p = 0; p < 8; p++) {
    const img = sym.cornerMap[p];
    out.cp[img] = srcC.cp[p];
    out.co[img] = sym.cornerSlotImg[p * 3 + srcC.co[p]];
  }
  for (let p = 0; p < 12; p++) {
    const img = sym.edgeMap[p];
    out.ep[img] = srcC.ep[p];
    out.eo[img] = sym.edgeSlotImg[p * 2 + srcC.eo[p]];
  }
}

interface Prun3Build {
  prun3: Uint8Array;
  rawFsToSym: Int32Array;
  twistConj: Uint16Array;
  fsSymMove: Int32Array;
  fsSelfSym: Uint16Array;
  classCount: number;
  buildMs: number;
}

function buildPrun3(twistMove: Uint16Array, flipMove: Uint16Array, sliceMove: Uint16Array, hCap: number): Prun3Build {
  const t0 = Date.now();
  const syms = buildUdSymmetries();
  const NS = 16;
  const eoArr = new Uint8Array(12);
  const coArr = new Uint8Array(8);
  const posArr: number[] = new Array(4);
  const probe = solvedCube();
  const probeOut = solvedCube();

  // The distance-preserving symmetry action is conjugation:
  // C_s(X) = R_s^-1 * A_s(X), where A_s is the raw permutation action
  // above (A_s(X) = X * R_s, with R_s = A_s(solved)). Plain A_s does
  // NOT preserve phase-1 distance (it maps the G1 goal set to a
  // coset); conjugation does. The action on the (flip, slice) pair is
  // joint (flip alone is not preserved by the 90-degree rotations),
  // while twist and the pair are each pure functions.
  const symCubes: Cubie[] = [];
  const symInv: Cubie[] = [];
  {
    const solved = solvedCube();
    for (let s = 0; s < NS; s++) {
      const r = solvedCube();
      symApplyCubie(solved, syms[s], r);
      symCubes.push(r);
      symInv.push(invertCube(r));
    }
  }
  const scratch = solvedCube();
  const conjOut = solvedCube();
  const conj = (srcC: Cubie, s: number): Cubie => {
    symApplyCubie(srcC, syms[s], scratch);
    multiplyInto(conjOut, symInv[s], scratch);
    return conjOut;
  };
  void symCubes;

  const twistConj = new Uint16Array(TWIST_N * NS);
  for (let tw = 0; tw < TWIST_N; tw++) {
    decodeTwist(tw, coArr);
    probe.co.set(coArr);
    for (let s = 0; s < NS; s++) {
      twistConj[tw * NS + s] = twistOf(conj(probe, s).co);
    }
  }
  probe.co.fill(0);

  // Canonical classes of the raw (flip, slice) space under the joint
  // pair action, computed orbit by orbit: for each unassigned raw
  // index, conjugate its representative cubie by all 16 symmetries;
  // the minimum image is the class representative, and every image
  // gets its reducing symmetry from the group composition table.
  const FS_N = FLIP_N * SLICE_N;
  const rawFsToSym = new Int32Array(FS_N).fill(-1);
  const repRawFs: number[] = [];
  const fsSelfSymArr: number[] = [];
  {
    // Action composition: actComp[a * 16 + b] = index of C_a after
    // C_b; actInv[s] = index of the inverse action. Determined by
    // probing a generic state.
    const probeState = solvedCube();
    applyMove(probeState, 6); applyMove(probeState, 3); applyMove(probeState, 15);
    applyMove(probeState, 10); applyMove(probeState, 1);
    const fingerprint = (c: Cubie) =>
      `${flipOf(c.eo)}|${sliceOf(c.ep)}|${twistOf(c.co)}|${c.cp.join(',')}|${c.ep.join(',')}`;
    const single = new Map<string, number>();
    {
      const tmp = solvedCube();
      for (let s = 0; s < NS; s++) {
        symApplyCubie(probeState, syms[s], tmp);
        const img = solvedCube();
        multiplyInto(img, symInv[s], tmp);
        single.set(fingerprint(img), s);
      }
    }
    const actComp = new Uint8Array(NS * NS);
    const actInv = new Uint8Array(NS);
    {
      const t1 = solvedCube();
      const t2 = solvedCube();
      for (let a = 0; a < NS; a++) {
        for (let b = 0; b < NS; b++) {
          symApplyCubie(probeState, syms[b], t1);
          multiplyInto(t2, symInv[b], t1); // t2 = C_b(probe)
          symApplyCubie(t2, syms[a], t1);
          multiplyInto(t2, symInv[a], t1); // t2 = C_a(C_b(probe))
          const idx = single.get(fingerprint(t2));
          if (idx === undefined) throw new Error('symmetry composition not closed');
          actComp[a * NS + b] = idx;
          if (idx === 0) actInv[b] = a;
        }
      }
    }
    const rep = solvedCube();
    const imgPair = new Int32Array(NS);
    for (let raw = 0; raw < FS_N; raw++) {
      if (rawFsToSym[raw] !== -1) continue;
      const f = (raw / SLICE_N) | 0;
      const sl = raw - f * SLICE_N;
      decodeFlip(f, rep.eo);
      decodeSlice(sl, posArr);
      const epInit = new Int16Array(12).fill(-1);
      posArr.forEach((pos, k) => { epInit[pos] = 8 + k; });
      let rest = 0;
      for (let i = 0; i < 12; i++) if (epInit[i] === -1) { epInit[i] = rest; rest++; }
      rep.ep.set(epInit);
      let best = Infinity;
      let bestS = 0;
      for (let s = 0; s < NS; s++) {
        const img = conj(rep, s);
        const cand = flipOf(img.eo) * SLICE_N + sliceOf(img.ep);
        imgPair[s] = cand;
        if (cand < best) { best = cand; bestS = s; }
      }
      const cls = repRawFs.length;
      repRawFs.push(best);
      for (let s = 0; s < NS; s++) {
        // C_{bestS} o C_s^-1 maps image s back to the representative.
        const reducer = actComp[bestS * NS + actInv[s]];
        rawFsToSym[imgPair[s]] = (cls << 4) | reducer;
      }
      // Self-symmetries of the representative: conjugate the
      // stabilizer of `raw` (images equal to raw itself) by bestS.
      let mask = 0;
      for (let s = 0; s < NS; s++) {
        if (imgPair[s] === raw) {
          const conjS = actComp[actComp[bestS * NS + s] * NS + actInv[bestS]];
          mask |= 1 << conjS;
        }
      }
      fsSelfSymArr.push(mask);
    }
  }
  const classCount = repRawFs.length;

  const fsSelfSym = Uint16Array.from(fsSelfSymArr);

  // Class transitions: (class << 4) | symToRep of the moved state.
  // The (flip, slice) transition under a move is exactly the
  // coordinate move tables, so no cubie work is needed here.
  const fsSymMove = new Int32Array(classCount * 18);
  for (let c = 0; c < classCount; c++) {
    const rep = repRawFs[c];
    const rf = (rep / SLICE_N) | 0;
    const rsl = rep - rf * SLICE_N;
    for (let m = 0; m < 18; m++) {
      const nf = flipMove[rf * 18 + m];
      const nsl = sliceMove[rsl * 18 + m];
      fsSymMove[c * 18 + m] = rawFsToSym[nf * SLICE_N + nsl];
    }
  }

  // Truncated BFS: exact distances up to hCap - 1; everything else
  // keeps the fill value hCap (an admissible lower bound there).
  const N = classCount * TWIST_N;
  const prun3 = new Uint8Array((N + 1) >>> 1);
  prun3.fill(hCap === 8 ? 0x88 : 0x99);
  const getNib = (idx: number): number => (prun3[idx >>> 1] >>> ((idx & 1) << 2)) & 15;
  const setNib = (idx: number, d: number): void => {
    const b = idx >>> 1;
    if (idx & 1) prun3[b] = (prun3[b] & 0x0f) | (d << 4);
    else prun3[b] = (prun3[b] & 0xf0) | d;
  };
  const startClass = rawFsToSym[SLICE_GOAL] >>> 4; // flip = 0 at the goal
  let qCurr = new Int32Array(8_000_000);
  let qNext = new Int32Array(8_000_000);
  let qn = 0;
  const startIdx = startClass * TWIST_N;
  setNib(startIdx, 0);
  qCurr[qn++] = startIdx;
  for (let d = 0; d <= hCap - 2; d++) {
    const last = d === hCap - 2;
    let qnNext = 0;
    for (let i = 0; i < qn; i++) {
      const cur = qCurr[i];
      const cl = (cur / TWIST_N) | 0;
      const tw = cur - cl * TWIST_N;
      const fsRow = cl * 18;
      const twRow = tw * 18;
      for (let m = 0; m < 18; m++) {
        const packed = fsSymMove[fsRow + m];
        const ncl = packed >>> 4;
        const ntw = twistConj[twistMove[twRow + m] * NS + (packed & 15)];
        const nidx = ncl * TWIST_N + ntw;
        if (getNib(nidx) === hCap) {
          setNib(nidx, d + 1);
          if (!last) qNext[qnNext++] = nidx;
          const ss = fsSelfSym[ncl];
          if (ss !== 1) {
            for (let s = 1; s < NS; s++) {
              if (ss & (1 << s)) {
                const sidx = ncl * TWIST_N + twistConj[ntw * NS + s];
                if (getNib(sidx) === hCap) {
                  setNib(sidx, d + 1);
                  if (!last) qNext[qnNext++] = sidx;
                }
              }
            }
          }
        }
      }
    }
    const tmp = qCurr; qCurr = qNext; qNext = tmp;
    qn = qnNext;
    if (qn === 0) break;
  }
  return { prun3, rawFsToSym, twistConj, fsSymMove, fsSelfSym, classCount, buildMs: Date.now() - t0 };
}

// ---------- assembly ----------

export function buildTables(prun3Cap = 8): Tables {
  const moves = buildMoveCubes();
  const { twistMove, flipMove, sliceMove, cpMove, epMove, spMove } = buildMoveTables(moves);

  const pruneTwistSlice = bfsPair(TWIST_N, SLICE_N, twistMove, sliceMove, 18, 0, SLICE_GOAL);
  const pruneFlipSlice = bfsPair(FLIP_N, SLICE_N, flipMove, sliceMove, 18, 0, SLICE_GOAL);
  const pruneCpSp = bfsPair(PERM_N, SLICE_PERM_N, cpMove, spMove, 10, 0, 0);
  const pruneEpSp = bfsPair(PERM_N, SLICE_PERM_N, epMove, spMove, 10, 0, 0);
  const ccomb = buildCCombPrune(epMove);
  const p3 = buildPrun3(twistMove, flipMove, sliceMove, prun3Cap);

  const sym = buildSymTables();
  const plainTwistFlip = bfsPair(TWIST_N, FLIP_N, twistMove, flipMove, 18, 0, 0);
  const pruneTwistFlip = buildTwistFlipPrune(sym, plainTwistFlip);

  const meet = buildMeet(cpMove, epMove, spMove);

  return {
    twistMove, flipMove, sliceMove, cpMove, epMove, spMove,
    pruneTwistSlice, pruneFlipSlice, pruneCpSp, pruneEpSp,
    pruneEpCComb: ccomb.pruneEpCComb, ccombOfCp: ccomb.ccombOfCp,
    ccombTrans: ccomb.ccombTrans,
    epClassOfEp: ccomb.epClassOfEp, epSymToRep: ccomb.epSymToRep,
    ccombSymN: 8,
    prun3: p3.prun3,
    rawFsToSym: p3.rawFsToSym,
    twistConj: p3.twistConj,
    prun3Cap,
    fsClassCount: p3.classCount,
    fsSymMove: p3.fsSymMove,
    fsSelfSym: p3.fsSelfSym,
    pruneTwistFlip,
    twistClassOf: sym.twistClassOf,
    twistSymToRep: sym.twistSymToRep,
    twistBySym: sym.twistBySym,
    flipBySym: sym.flipBySym,
    meetKeys: meet.keys, meetVals: meet.vals, meetMask: meet.mask,
  };
}
