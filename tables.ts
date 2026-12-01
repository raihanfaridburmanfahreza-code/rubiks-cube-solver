import {
solvedCube, applyMove, applyMoveInPlace, multiply, multiplyInto, invertCube, FACE_MOVES, toFacelets,
CORNER_FACELET, EDGE_FACELET, EDGE_COLOR,
} from './cube.ts';
import type { Cubie } from './cube.ts';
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
export function sliceOf(ep: Uint8Array): number {
const pos: number[] = [];
for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
return choose(pos[0], 1) + choose(pos[1], 2) + choose(pos[2], 3) + choose(pos[3], 4);
}
export const SLICE_GOAL = 494;
export function decodeSlice(idx: number, out: number[]): void {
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
export function cornerPermOf(cp: Uint8Array): number {
return permOf(cp, 8);
}
export function udEdgePermOf(ep: Uint8Array): number {
return permOf(ep, 8);
}
export function slicePermOf(ep: Uint8Array): number {
const seq = [ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8];
return permOf(seq, 4);
}
export function sliceSeqOf(ep: Uint8Array): number {
const seq: number[] = [];
for (let i = 0; i < 12; i++) if (ep[i] >= 8) seq.push(ep[i] - 8);
return permOf(seq, 4);
}
export const TWIST_N = 2187;
export const FLIP_N = 2048;
export const SLICE_N = 495;
export const PERM_N = 40320;
export const SLICE_PERM_N = 24;
export const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];
export const MEET_DEPTH = 6;
export function meetKey(cp: number, ep: number, sp: number): number {
return (cp * PERM_N + ep) * SLICE_PERM_N + sp;
}
export interface Tables {
moveCpPerm: Int32Array;
moveEpPerm: Int32Array;
twistMove: Uint16Array;
flipMove: Uint16Array;
sliceMove: Uint16Array;
cpMove: Uint16Array;
epMove: Uint16Array;
spMove: Uint16Array;
cpMoveAll: Uint16Array;
ssMoveAll: Uint16Array;
pruneTwistSlice: Uint8Array;
pruneFlipSlice: Uint8Array;
pruneCpSp: Uint8Array;
pruneEpSp: Uint8Array;
pruneEpCComb: Uint8Array;
ccombOfCp: Uint8Array;
ccombTrans: Uint8Array;
epClassOfEp: Uint16Array;
epSymToRep: Uint8Array;
ccombSymN: number;
prun3: Uint8Array;
prun3Le4: Int32Array;
rawFsToSym: Int32Array;
twistConj: Uint16Array;
prun3Cap: number;
fsClassCount: number;
fsSymMove: Int32Array;
fsSelfSym: Uint16Array;
twist16ToSym: Uint16Array;
twist16ClassCount: number;
twist16SelfSym: Uint16Array;
twist16SymMove: Uint16Array;
cpConj: Uint16Array;
cornerPdb: Uint8Array;
pruneTwistFlip: Uint8Array;
twistClassOf: Uint16Array;
twistSymToRep: Uint8Array;
twistBySym: Uint16Array;
flipBySym: Uint16Array;
meetKeys: Float64Array;
meetVals: Uint32Array;
meetMask: number;
}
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
export function prun3Get(t: Tables, idx: number): number {
const v = (t.prun3[idx >>> 2] >>> ((idx & 3) << 1)) & 3;
if (v === 3) return t.prun3Cap;
if (v === 2) return t.prun3Cap - 1;
if (v === 1) return t.prun3Cap - 2;
const le = t.prun3Le4;
const mask = le.length - 1;
let slot = Math.imul(idx, 2654435761) & mask;
for (;;) {
const e = le[slot];
if (e === -1) return t.prun3Cap - 3;
if ((e >>> 3) === idx) return e & 7;
slot = (slot + 1) & mask;
}
}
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
const moveCpPerm = new Int32Array(18 * 8);
const moveEpPerm = new Int32Array(18 * 12);
for (let m = 0; m < 18; m++) {
for (let i = 0; i < 8; i++) moveCpPerm[m * 8 + i] = moves[m].cp[i];
for (let i = 0; i < 12; i++) moveEpPerm[m * 12 + i] = moves[m].ep[i];
}
return { twistMove, flipMove, sliceMove, cpMove, epMove, spMove, moveCpPerm, moveEpPerm };
}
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
function bfsPair(
sizeA: number, sizeB: number,
aMove: Uint16Array, bMove: Uint16Array, stride: number,
startA: number, startB: number,
): Uint8Array {
const size = sizeA * sizeB;
const dist = new Uint8Array(size).fill(255);
const aMoveB = new Int32Array(sizeA * stride);
for (let i = 0; i < sizeA * stride; i++) aMoveB[i] = aMove[i] * sizeB;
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
const next = aMoveB[aBase + m] + bMove[bBase + m];
if (dist[next] === 255) {
dist[next] = d;
queue[tail++] = next;
}
}
}
return dist;
}
const LETTER_IDX: Record<string, number> = { U: 0, R: 1, F: 2, D: 3, L: 4, B: 5 };
const FACE_AXIS = [1, 0, 2, 1, 0, 2];
const FACE_SIGN = [1, 1, 1, -1, -1, -1];
function namePos(name: string): [number, number, number] {
const x = name.includes('R') ? 1 : name.includes('L') ? -1 : 0;
const y = name.includes('U') ? 1 : name.includes('D') ? -1 : 0;
const z = name.includes('F') ? 1 : name.includes('B') ? -1 : 0;
return [x, y, z];
}
interface SymTables {
twistBySym: Uint16Array;
flipBySym: Uint16Array;
twistClassOf: Uint16Array;
twistRepOfClass: Uint16Array;
twistSymToRep: Uint8Array;
classCount: number;
}
function buildSymTables(): SymTables {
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
const FACE_LETTERS = 'URFDLB';
const perms: Int16Array[] = [];
const cmaps: Int16Array[] = [];
for (let swap = 0; swap < 1; swap++) {
for (let sx = -1; sx <= 1; sx += 2) {
for (let sy = -1; sy <= 1; sy += 2) {
for (let sz = -1; sz <= 1; sz += 2) {
const ma = swap ? [2, 1, 0] : [0, 1, 2];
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
const twistSymToRep = new Uint8Array(TWIST_N);
const repOf = new Uint16Array(TWIST_N);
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
if (k === key) return;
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
function buildCCombPrune(epMove: Uint16Array): {
pruneEpCComb: Uint8Array; ccombOfCp: Uint8Array; ccombTrans: Uint8Array;
epClassOfEp: Uint16Array; epSymToRep: Uint8Array;
} {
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
symsE.push(s);
for (let g = 0; g < 2; g++) {
const comp = s.map((_, i) => gensE[g][s[i]]);
const k = comp.join(',');
if (!seen.has(k)) { seen.add(k); queue.push(comp); }
}
}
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
const cube: Cubie = {
cp: new Uint8Array(base.cp), co: new Uint8Array(8),
ep: new Uint8Array(base.ep), eo: new Uint8Array(12),
};
const after = applyMove(cube, PHASE2_MOVES[k]);
ccombMove[c * 10 + k] = ccombOfArr(after.cp);
}
}
const distFull = new Uint8Array(70 * PERM_N).fill(255);
const ccombMoveB = new Int32Array(70 * 10);
for (let i = 0; i < 70 * 10; i++) ccombMoveB[i] = ccombMove[i] * PERM_N;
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
const nxt = ccombMoveB[ccRow + k] + epMove[epRow + k];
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
cornerMap: Uint8Array;
edgeMap: Uint8Array;
cornerSlotImg: Uint8Array;
edgeSlotImg: Uint8Array;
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
prun3Le4: Int32Array;
le4Count: number;
rawFsToSym: Int32Array;
twistConj: Uint16Array;
fsSymMove: Int32Array;
fsSelfSym: Uint16Array;
classCount: number;
twist16ToSym: Uint16Array;
twist16ClassCount: number;
twist16SelfSym: Uint16Array;
twist16SymMove: Uint16Array;
cpConj: Uint16Array;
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
const tmpEp = new Uint8Array(12);
const tmpEo = new Uint8Array(12);
const imgEp = new Uint8Array(12);
const imgEo = new Uint8Array(12);
const conjPair = (srcEo: Uint8Array, srcEp: Uint8Array, s: number): void => {
const sym = syms[s];
const eMap = sym.edgeMap, eSlot = sym.edgeSlotImg;
for (let p = 0; p < 12; p++) {
const img = eMap[p];
tmpEp[img] = srcEp[p];
tmpEo[img] = eSlot[p * 2 + srcEo[p]];
}
const rEp = symInv[s].ep, rEo = symInv[s].eo;
for (let i = 0; i < 12; i++) {
const from = tmpEp[i];
imgEp[i] = rEp[from];
imgEo[i] = (rEo[from] + tmpEo[i]) & 1;
}
};
const twistConj = new Uint16Array(TWIST_N * NS);
for (let tw = 0; tw < TWIST_N; tw++) {
decodeTwist(tw, coArr);
probe.co.set(coArr);
for (let s = 0; s < NS; s++) {
twistConj[tw * NS + s] = twistOf(conj(probe, s).co);
}
}
probe.co.fill(0);
const FS_N = FLIP_N * SLICE_N;
const rawFsToSym = new Int32Array(FS_N).fill(-1);
const repRawFs: number[] = [];
const fsSelfSymArr: number[] = [];
{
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
multiplyInto(t2, symInv[b], t1);
symApplyCubie(t2, syms[a], t1);
multiplyInto(t2, symInv[a], t1);
const idx = single.get(fingerprint(t2));
if (idx === undefined) throw new Error('symmetry composition not closed');
actComp[a * NS + b] = idx;
if (idx === 0) actInv[b] = a;
}
}
}
const repEo = new Uint8Array(12);
const repEp = new Uint8Array(12);
const inSlicePos = new Array<boolean>(12).fill(false);
const imgPair = new Int32Array(NS);
for (let raw = 0; raw < FS_N; raw++) {
if (rawFsToSym[raw] !== -1) continue;
const f = (raw / SLICE_N) | 0;
const sl = raw - f * SLICE_N;
decodeFlip(f, repEo);
decodeSlice(sl, posArr);
for (let i = 0; i < 12; i++) inSlicePos[i] = false;
posArr.forEach((pos, k) => { repEp[pos] = 8 + k; inSlicePos[pos] = true; });
let rest = 0;
for (let i = 0; i < 12; i++) if (!inSlicePos[i]) { repEp[i] = rest; rest++; }
let best = Infinity;
let bestS = 0;
for (let s = 0; s < NS; s++) {
conjPair(repEo, repEp, s);
const cand = flipOf(imgEo) * SLICE_N + sliceOf(imgEp);
imgPair[s] = cand;
if (cand < best) { best = cand; bestS = s; }
}
const cls = repRawFs.length;
repRawFs.push(best);
for (let s = 0; s < NS; s++) {
const reducer = actComp[bestS * NS + actInv[s]];
rawFsToSym[imgPair[s]] = (cls << 4) | reducer;
}
let mask = 0;
for (let s = 0; s < NS; s++) {
if (imgPair[s] === raw) {
const conjS = actComp[actComp[bestS * NS + s] * NS + actInv[bestS]];
mask |= 1 << conjS;
}
}
fsSelfSymArr.push(mask);
}
const twist16ToSym = new Uint16Array(TWIST_N).fill(0xffff);
const repTw16: number[] = [];
const tw16SelfSymArr: number[] = [];
const imgTw = new Int32Array(NS);
for (let tw = 0; tw < TWIST_N; tw++) {
if (twist16ToSym[tw] !== 0xffff) continue;
let best = 99999;
let bestS = 0;
for (let s = 0; s < NS; s++) {
const cand = twistConj[tw * NS + s];
imgTw[s] = cand;
if (cand < best) { best = cand; bestS = s; }
}
const cls = repTw16.length;
repTw16.push(best);
for (let s = 0; s < NS; s++) {
const reducer = actComp[bestS * NS + actInv[s]];
twist16ToSym[imgTw[s]] = (cls << 4) | reducer;
}
let mask = 0;
for (let s = 0; s < NS; s++) {
if (imgTw[s] === tw) {
const conjS = actComp[actComp[bestS * NS + s] * NS + actInv[bestS]];
mask |= 1 << conjS;
}
}
tw16SelfSymArr.push(mask);
}
const twist16ClassCount = repTw16.length;
const twist16SelfSym = Uint16Array.from(tw16SelfSymArr);
const twist16SymMove = new Uint16Array(twist16ClassCount * 18);
for (let c = 0; c < twist16ClassCount; c++) {
const rep = repTw16[c];
for (let m = 0; m < 18; m++) {
twist16SymMove[c * 18 + m] = twist16ToSym[twistMove[rep * 18 + m]];
}
}
const cpConj = new Uint16Array(PERM_N * NS);
{
const srcP: number[] = new Array(8);
const dstP: number[] = new Array(8);
for (let cp = 0; cp < PERM_N; cp++) {
decodePerm(cp, 8, srcP);
const base = cp * NS;
for (let s = 0; s < NS; s++) {
const cMap = syms[s].cornerMap;
const invCp = symInv[s].cp;
for (let p = 0; p < 8; p++) dstP[cMap[p]] = invCp[srcP[p]];
cpConj[base + s] = permOf(dstP, 8);
}
}
}
const classCount = repRawFs.length;
const fsSelfSym = Uint16Array.from(fsSelfSymArr);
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
// 2-bit prun3, prun3Le4, and 8-bit cornerPdb are built directly inside WebAssembly.Memory by wasmEngine.ts
void hCap;
return {
prun3: new Uint8Array(0),
prun3Le4: new Int32Array(0),
le4Count: 0,
rawFsToSym, twistConj, fsSymMove, fsSelfSym, classCount,
twist16ToSym, twist16ClassCount, twist16SelfSym, twist16SymMove, cpConj,
buildMs: Date.now() - t0,
};
}
}
export function buildCpSsMoves(moveCpPerm: Int32Array, moveEpPerm: Int32Array): {
cpMoveAll: Uint16Array; ssMoveAll: Uint16Array;
} {
const cpPerms = new Uint8Array(PERM_N * 8);
const tmp: number[] = new Array(8);
for (let cp = 0; cp < PERM_N; cp++) {
decodePerm(cp, 8, tmp);
for (let i = 0; i < 8; i++) cpPerms[cp * 8 + i] = tmp[i];
}
const cpMoveAll = new Uint16Array(PERM_N * 18);
const comp: number[] = new Array(8);
for (let cp = 0; cp < PERM_N; cp++) {
const base = cp * 8;
for (let m = 0; m < 18; m++) {
const mb = m * 8;
for (let i = 0; i < 8; i++) comp[i] = cpPerms[base + moveCpPerm[mb + i]];
cpMoveAll[cp * 18 + m] = permOf(comp, 8);
}
}
const invEp = new Int32Array(18 * 12);
for (let m = 0; m < 18; m++) {
for (let np = 0; np < 12; np++) invEp[m * 12 + moveEpPerm[m * 12 + np]] = np;
}
const slicePos = new Uint8Array(SLICE_N * 4);
for (let a = 0; a < 12; a++) {
for (let b = a + 1; b < 12; b++) {
for (let c = b + 1; c < 12; c++) {
for (let d = c + 1; d < 12; d++) {
const s = choose(a, 1) + choose(b, 2) + choose(c, 3) + choose(d, 4);
slicePos[s * 4] = a; slicePos[s * 4 + 1] = b;
slicePos[s * 4 + 2] = c; slicePos[s * 4 + 3] = d;
}
}
}
}
const spSeqs: number[][] = [];
for (let sp = 0; sp < SLICE_PERM_N; sp++) {
const arr: number[] = new Array(4);
decodePerm(sp, 4, arr);
spSeqs.push(arr);
}
const ssMoveAll = new Uint16Array(SLICE_N * SLICE_PERM_N * 18);
const q2: number[] = [0, 0, 0, 0];
const e2: number[] = [0, 0, 0, 0];
for (let slice = 0; slice < SLICE_N; slice++) {
const qb = slice * 4;
for (let sp = 0; sp < SLICE_PERM_N; sp++) {
const seq = spSeqs[sp];
for (let m = 0; m < 18; m++) {
for (let k = 0; k < 4; k++) {
q2[k] = invEp[m * 12 + slicePos[qb + k]];
e2[k] = seq[k];
}
for (let i = 1; i < 4; i++) {
const qv = q2[i], ev = e2[i];
let j = i - 1;
while (j >= 0 && q2[j] > qv) { q2[j + 1] = q2[j]; e2[j + 1] = e2[j]; j--; }
q2[j + 1] = qv; e2[j + 1] = ev;
}
const nslice = choose(q2[0], 1) + choose(q2[1], 2) + choose(q2[2], 3) + choose(q2[3], 4);
ssMoveAll[(slice * SLICE_PERM_N + sp) * 18 + m] = nslice * SLICE_PERM_N + permOf(e2, 4);
}
}
}
return { cpMoveAll, ssMoveAll };
}
export function buildTables(prun3Cap = 9): Tables {
const moves = buildMoveCubes();
const { twistMove, flipMove, sliceMove, cpMove, epMove, spMove, moveCpPerm, moveEpPerm } = buildMoveTables(moves);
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
const { cpMoveAll, ssMoveAll } = buildCpSsMoves(moveCpPerm, moveEpPerm);
return {
moveCpPerm, moveEpPerm,
twistMove, flipMove, sliceMove, cpMove, epMove, spMove, cpMoveAll, ssMoveAll,
pruneTwistSlice, pruneFlipSlice, pruneCpSp, pruneEpSp,
pruneEpCComb: ccomb.pruneEpCComb, ccombOfCp: ccomb.ccombOfCp,
ccombTrans: ccomb.ccombTrans,
epClassOfEp: ccomb.epClassOfEp, epSymToRep: ccomb.epSymToRep,
ccombSymN: 8,
prun3: p3.prun3,
prun3Le4: p3.prun3Le4,
rawFsToSym: p3.rawFsToSym,
twistConj: p3.twistConj,
prun3Cap,
fsClassCount: p3.classCount,
fsSymMove: p3.fsSymMove,
fsSelfSym: p3.fsSelfSym,
twist16ToSym: p3.twist16ToSym,
twist16ClassCount: p3.twist16ClassCount,
twist16SelfSym: p3.twist16SelfSym,
twist16SymMove: p3.twist16SymMove,
cpConj: p3.cpConj,
cornerPdb: new Uint8Array(0),
pruneTwistFlip,
twistClassOf: sym.twistClassOf,
twistSymToRep: sym.twistSymToRep,
twistBySym: sym.twistBySym,
flipBySym: sym.flipBySym,
meetKeys: meet.keys, meetVals: meet.vals, meetMask: meet.mask,
};
}
