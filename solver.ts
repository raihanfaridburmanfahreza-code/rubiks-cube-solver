import {
cloneCube, applyMoves, isSolved, simplifyMoves, invertMove, solvedCube, applyMove, multiply,
} from './cube.ts';
import type { Cubie } from './cube.ts';
import {
SLICE_N, FLIP_N, TWIST_N, SLICE_PERM_N, SLICE_GOAL, PHASE2_MOVES, MEET_DEPTH, meetKey, meetLookup, prun3Get,
twistOf, flipOf, sliceOf, cornerPermOf, udEdgePermOf, slicePermOf, sliceSeqOf,
} from './tables.ts';
import type { Tables } from './tables.ts';
import { FRAMES } from './frames.ts';
import type { Frame } from './frames.ts';
import { createWasmFinisher } from './wasmEngine.ts';
import type { WasmFinisher } from './wasmEngine.ts';
const MAX_DEPTH1 = 12;
const EARLY_EXIT = 14;
const MAIN_STOP = 16;
const MAIN_BUDGET1_LOW = 500_000;
const MAIN_BUDGET1_DEEP = 1_200_000;
const MAIN_BUDGET1_CUBE = 4_800_000;
const TIER17_NODE_CAP = 1_000_000;
const MAIN_BUDGET2 = 1_500_000;
const MAIN_LEAF_BUDGET2 = 12_000;
const FINISHER_DEPTH = 13;
const STAGE1_T17_CAP = 4_000_000;
const D14_DEPTH = 14;
const D14_CAP_T20 = 6_000_000;
const D14_CAP_T19 = 5_500_000;
const D14_CAP_T18 = 4_200_000;
const SW_SERVE_CAP = 500_000;
const NON_G1_MOVES = [3, 5, 6, 8, 12, 14, 15, 17];
const NON_G1_CUBES: Cubie[] = NON_G1_MOVES.map((m) => applyMove(solvedCube(), m));
const REC_ORDER_PLY = 2;
const FINISHER_QUANTUM = 1_000_000;
const FINISHER_PHASE2_NODES = 2_000_000;
const POLISH_FROM = 17;
const FRAME_ORDER = [1, 2, 3, 4, 5, 0];
const POLISH_TARGET = 16;
const G1: boolean[] = new Array<boolean>(18).fill(false);
for (const m of PHASE2_MOVES) G1[m] = true;
function moveAllowed(face: number, prevFace: number, prevPrevFace: number): boolean {
if (face === prevFace) return false;
if (prevFace >= 0 && face === prevPrevFace && Math.abs(face - prevFace) === 3) return false;
if (prevFace >= 0 && face - prevFace === -3) return false;
return true;
}
function unpackMeetInto(pack: number, buf: Int32Array): number {
let n = 0;
while (pack > 0) {
const digit = pack % 11;
buf[n++] = PHASE2_MOVES[digit - 1];
pack = (pack - digit) / 11;
}
return n;
}
function prun3Cheap(t: Tables, idx: number, rem: number): number {
if (rem < 6) return prun3Get(t, idx);
const v = (t.prun3[idx >>> 2] >>> ((idx & 3) << 1)) & 3;
if (v === 3) return t.prun3Cap;
if (v === 2) return t.prun3Cap - 1;
if (v === 1) return t.prun3Cap - 2;
return t.prun3Cap - 3;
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
private leafBudget2 = Number.MAX_SAFE_INTEGER;
private leafStart2 = 0;
private leafAbort = false;
statsNodes1 = 0;
statsNodes2 = 0;
private wasm: WasmFinisher;
private activeFrameCube!: Cubie;
private activeGoal = 0;
constructor(tables: Tables) {
this.tables = tables;
this.wasm = createWasmFinisher(tables, (at, cp, sp) => this.onWasmLeaf(at, cp, sp));
}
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
if (depth === 1 && G1[m]) continue;
const nf = t.flipMove[fBase + m];
const ns = t.sliceMove[sBase + m];
if (t.pruneFlipSlice[nf * SLICE_N + ns] > depth - 1) continue;
const nt = t.twistMove[tBase + m];
if (t.pruneTwistSlice[nt * SLICE_N + ns] > depth - 1) continue;
if (depth - 1 < t.prun3Cap) {
const packed = t.rawFsToSym[nf * SLICE_N + ns];
const idx3 = (packed >>> 4) * TWIST_N + t.twistConj[nt * 16 + (packed & 15)];
if (prun3Cheap(t, idx3, depth - 1) > depth - 1) continue;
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
private kidMove: Int32Array = new Int32Array(32 * 18);
private kidH: Int32Array = new Int32Array(32 * 18);
private kidIdx: Int32Array = new Int32Array(32 * 18);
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
const h3 = prun3Cheap(t, idx3, depth - 1);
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
private meetBuf: Int32Array = new Int32Array(8);
private meetLen = 0;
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
if (h <= MEET_DEPTH) {
const pack = meetLookup(t, meetKey(cp, ep, sp));
if (pack >= 0) {
const len = unpackMeetInto(pack, this.meetBuf);
if (len <= depth) {
this.meetLen = len;
return at;
}
return -1;
}
}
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
private assemble(path: Int8Array, len1: number, used: number): number[] {
const out: number[] = [];
for (let i = 0; i < len1; i++) out.push(path[i]);
for (let i = 0; i < used; i++) out.push(this.path2[i]);
for (let i = this.meetLen - 1; i >= 0; i--) out.push(invertMove(this.meetBuf[i]));
return out;
}
private finishStage(len1: number, maxDepth2: number, path: Int8Array,
cp: number, ep: number, sp: number): number[] | null {
const t = this.tables;
if (this.aborted || this.leafAbort) return null;
if (maxDepth2 <= MEET_DEPTH) {
const pack = meetLookup(t, meetKey(cp, ep, sp));
if (pack < 0) return null;
const len = unpackMeetInto(pack, this.meetBuf);
if (len > maxDepth2) return null;
this.meetLen = len;
return this.assemble(path, len1, 0);
}
if (maxDepth2 === MEET_DEPTH + 1) {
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
private complete(cube: Cubie, len1: number, maxDepth2: number): number[] | null {
return this.completeWithPath(cube, this.path1, len1, maxDepth2, 'main');
}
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
const t = this.tables;
const sCp = this.stageCp, sEp = this.stageEp;
const wCp = this.stageCpW, wEp = this.stageEpW;
for (let i = 0; i < 12; i++) sEp[i] = cube.ep[i];
for (let j = 0; j < len1; j++) {
const eb = path[j] * 12;
for (let i = 0; i < 12; i++) wEp[i] = sEp[t.moveEpPerm[eb + i]];
for (let i = 0; i < 12; i++) sEp[i] = wEp[i];
}
const ep = udEdgePermOf(sEp);
const sp = slicePermOf(sEp);
let out: number[] | null = null;
if (t.pruneEpSp[ep * SLICE_PERM_N + sp] <= maxDepth2) {
for (let i = 0; i < 8; i++) sCp[i] = cube.cp[i];
for (let j = 0; j < len1; j++) {
const cb = path[j] * 8;
for (let i = 0; i < 8; i++) wCp[i] = sCp[t.moveCpPerm[cb + i]];
for (let i = 0; i < 8; i++) sCp[i] = wCp[i];
}
const cp = cornerPermOf(sCp);
if (t.pruneCpSp[cp * SLICE_PERM_N + sp] <= maxDepth2) {
out = this.finishStage(len1, maxDepth2, path, cp, ep, sp);
}
}
if (mode === 'finisher') {
this.statsNodes2 += this.nodes2;
const wasAborted = this.aborted;
this.aborted = false;
return wasAborted ? null : out;
}
return out;
}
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
const order = ctxs.slice().sort((a, b) => a.h1 - b.h1);
let cubeNodes1 = 0;
outer:
for (let d1 = minH1; d1 <= MAX_DEPTH1 && d1 < best.length; d1++) {
for (const ctx of order) {
if (best.length <= MAIN_STOP) break outer;
if (ctx.h1 > d1) continue;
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
polishServeNodes = new Map<string, number>();
polish(items: { cube: Cubie; moves: number[] }[], totalNodes: number): number {
interface PState {
idx: number;
cube: Cubie;
best: number[];
goalObj: { goal: number };
searches: (RecSearch | null)[];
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
const getSearch = (p: PState, fi: number): RecSearch => {
if (p.searches[fi] === null) {
p.searches[fi] = new RecSearch(this, fi, FRAMES[fi].fwd(p.cube), p.goalObj);
}
return p.searches[fi]!;
};
const applyFound = (p: PState, fi: number, search: RecSearch): void => {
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
};
// Strict 4-tier priority: >=20 (0) > 19 (1) > 18 (2) > 17 (3) > <=16 (4)
const tierOf = (len: number): number => (len >= 20 ? 0 : len === 19 ? 1 : len === 18 ? 2 : len === 17 ? 3 : 4);
let spent = 0;
const runStage1 = (maxTier: number, capLimit: number): void => {
while (spent < capLimit) {
let progressed = false;
for (let tier = 0; tier <= maxTier; tier++) {
for (const fi of FRAME_ORDER) {
for (const p of states) {
if (spent >= capLimit) break;
if (p.done || p.best.length <= POLISH_TARGET) continue;
if (tierOf(p.best.length) !== tier) continue;
const search = getSearch(p, fi);
if (search.exhausted) continue;
search.serveCap = capLimit - spent;
const used = search.run(FINISHER_QUANTUM);
if (used <= 0) continue;
spent += used;
progressed = true;
const key = `${p.idx}:${fi}`;
this.polishServeNodes.set(key, (this.polishServeNodes.get(key) ?? 0) + used);
applyFound(p, fi, search);
}
if (spent >= capLimit) break;
}
if (spent >= capLimit) break;
}
if (!progressed) break;
}
};
// Stage 1A: Full d1 <= 13 sweep on Tier 0 (>=20), Tier 1 (19), and Tier 2 (18)
runStage1(2, totalNodes);
// Stage 1B: Quick capped d1 <= 13 pass on Tier 3 (17) to grab fast 17->15/16 drops without starving d1=14
if (spent < totalNodes) {
runStage1(3, Math.min(totalNodes, spent + STAGE1_T17_CAP));
}
// Stage 1C + Stage 2 + Stage 3: E3a G1-Sandwich (d1<=12) -> WASM d1=14 -> Tier19 Sandwich d1=13 -> Leftover Tier17
if (spent < totalNodes) {
const d14TriedGoal = states.map(() => new Uint8Array(6).fill(99));
const applyDirect = (p: PState, fi: number, found: number[]): void => {
const mapped = simplifyMoves(FRAMES[fi].back(found));
if (mapped.length < p.best.length &&
isSolved(applyMoves(cloneCube(p.cube), mapped))) {
p.best = mapped;
items[p.idx].moves = mapped;
p.goalObj.goal = Math.min(p.goalObj.goal, mapped.length);
if (p.best.length <= POLISH_TARGET) p.done = true;
}
};
const runSandwichTier = (targetTier: number, minD1: number, maxD1: number, perServeCap: number): void => {
for (let d1 = minD1; d1 <= maxD1; d1++) {
for (const fi of FRAME_ORDER) {
for (let si = 0; si < states.length; si++) {
if (spent >= totalNodes) return;
const p = states[si];
if (p.done || p.best.length <= POLISH_TARGET) continue;
if (tierOf(p.best.length) !== targetTier) continue;
const fc = FRAMES[fi].fwd(p.cube);
for (let pi = 0; pi < NON_G1_MOVES.length; pi++) {
if (spent >= totalNodes) return;
if (p.done || tierOf(p.best.length) !== targetTier) break;
const goal = p.best.length;
const cap = Math.min(perServeCap, totalNodes - spent);
if (cap <= 0) return;
const fcPrime = multiply(NON_G1_CUBES[pi], fc);
const used = this.recServe(fcPrime, d1, goal - 1, cap);
spent += used;
if (this.recFound !== null) {
const found = this.recFound;
this.recFound = null;
applyDirect(p, fi, [...found, NON_G1_MOVES[pi]]);
}
}
}
}
}
};
const runD14Tier = (targetTier: number, frameCap: number): void => {
for (let fiIdx = 0; fiIdx < FRAME_ORDER.length; fiIdx++) {
const fi = FRAME_ORDER[fiIdx];
for (let si = 0; si < states.length; si++) {
if (spent >= totalNodes) return;
const p = states[si];
if (p.done || p.best.length <= POLISH_TARGET) continue;
if (tierOf(p.best.length) !== targetTier) continue;
const goal = p.best.length;
if (d14TriedGoal[si][fi] <= goal) continue;
// Dynamic fair-share: prevent earlier frames/cubes from starving later frames (fi=4,5,0)
let remSlots = 0;
for (let fj = fiIdx; fj < FRAME_ORDER.length; fj++) {
const f2 = FRAME_ORDER[fj];
const startS = fj === fiIdx ? si : 0;
for (let sj = startS; sj < states.length; sj++) {
const ps = states[sj];
if (!ps.done && ps.best.length > POLISH_TARGET &&
tierOf(ps.best.length) === targetTier && d14TriedGoal[sj][f2] > ps.best.length) {
remSlots++;
}
}
}
const remBudget = totalNodes - spent;
const fairCap = remSlots > 1 ? Math.max(1_000_000, Math.floor(remBudget / remSlots)) : remBudget;
const cap = Math.min(frameCap, fairCap, remBudget);
if (cap <= 0) return;
d14TriedGoal[si][fi] = goal;
const fc = FRAMES[fi].fwd(p.cube);
const used = this.recServe(fc, D14_DEPTH, goal, cap);
spent += used;
if (this.recFound !== null) {
const found = this.recFound;
this.recFound = null;
applyDirect(p, fi, found);
}
}
}
};
// Strict worst-tier priority: complete Tier 0 (>=20) & Tier 1 (19) before spending on Tier 2 (18)
runSandwichTier(0, 10, 12, SW_SERVE_CAP);
runD14Tier(0, D14_CAP_T20);
if (spent < totalNodes) runSandwichTier(0, 13, 13, SW_SERVE_CAP);
runSandwichTier(1, 10, 12, SW_SERVE_CAP);
runD14Tier(1, D14_CAP_T19);
if (spent < totalNodes) runSandwichTier(1, 13, 13, SW_SERVE_CAP);
// Tier 2 (18): cheap G1-Sandwich (d1<=12) first, then dynamic fair-share d1=14 across all 6 frames
runSandwichTier(2, 10, 12, SW_SERVE_CAP);
runD14Tier(2, D14_CAP_T18);
// Stage 3: Leftover budget finishes remaining d1 <= 13 and G1-Sandwich (d1<=12) on Tier 3 (17)
if (spent < totalNodes) runStage1(3, totalNodes);
if (spent < totalNodes) runSandwichTier(3, 10, 12, 300_000);
}
return spent;
}
get searchTables(): Tables { return this.tables; }
boundPublic(flip: number, twist: number, slice: number): number {
return this.bound1(flip, twist, slice);
}
recUsed = 0;
recAborted = false;
recFound: number[] | null = null;
private recCap = 0;
private recPath = new Int8Array(16);
private recCpStack = new Int32Array(16);
private recCp0 = 0;
private recSs0 = 0;
private recSsStack = new Int32Array(16);
recServe(frameCube: Cubie, d1: number, goal: number, cap: number): number {
this.recUsed = 0;
this.recCap = cap;
this.recAborted = false;
this.recFound = null;
this.recCpStack[0] = cornerPermOf(frameCube.cp);
this.recSsStack[0] = sliceOf(frameCube.ep) * SLICE_PERM_N + sliceSeqOf(frameCube.ep);
this.recCp0 = this.recCpStack[0];
this.recSs0 = this.recSsStack[0];
this.activeFrameCube = frameCube;
this.activeGoal = goal;
this.enumRec(
d1, flipOf(frameCube.eo), twistOf(frameCube.co), sliceOf(frameCube.ep),
-1, -1, 0, frameCube, goal,
);
return this.recUsed;
}
private onWasmLeaf(at: number, cp: number, sp: number): number {
const t = this.tables;
const maxDepth2 = this.activeGoal - at;
const frameCube = this.activeFrameCube;
const path = this.wasm.recPath;
this.nodes2 = 0;
this.aborted = false;
this.budget2 = FINISHER_PHASE2_NODES;
this.leafBudget2 = Number.MAX_SAFE_INTEGER;
this.leafStart2 = 0;
this.leafAbort = false;
const sEp = this.stageEp, wEp = this.stageEpW;
for (let i = 0; i < 12; i++) sEp[i] = frameCube.ep[i];
for (let j = 0; j < at; j++) {
const eb = path[j] * 12;
for (let i = 0; i < 12; i++) wEp[i] = sEp[t.moveEpPerm[eb + i]];
for (let i = 0; i < 12; i++) sEp[i] = wEp[i];
}
const ep = udEdgePermOf(sEp);
let out: number[] | null = null;
if (t.pruneEpSp[ep * SLICE_PERM_N + sp] <= maxDepth2) {
out = this.finishStage(at, maxDepth2, path, cp, ep, sp);
}
this.statsNodes2 += this.nodes2;
const wasAborted = this.aborted;
this.aborted = false;
const cand = wasAborted ? null : out;
if (cand !== null) {
const clean = simplifyMoves(cand);
if (clean.length < this.activeGoal) {
this.recFound = clean;
return 1;
}
}
return 0;
}
private completeLeafFast(frameCube: Cubie, at: number, maxDepth2: number): number[] | null {
const t = this.tables;
this.nodes2 = 0;
this.aborted = false;
this.budget2 = FINISHER_PHASE2_NODES;
this.leafBudget2 = Number.MAX_SAFE_INTEGER;
this.leafStart2 = 0;
this.leafAbort = false;
let cp = this.recCp0;
let ss = this.recSs0;
for (let j = 0; j < at; j++) {
const m = this.recPath[j];
cp = t.cpMoveAll[cp * 18 + m];
ss = t.ssMoveAll[ss * 18 + m];
}
const sp = ss % SLICE_PERM_N;
let out: number[] | null = null;
if (t.pruneCpSp[cp * SLICE_PERM_N + sp] <= maxDepth2) {
const sEp = this.stageEp, wEp = this.stageEpW;
for (let i = 0; i < 12; i++) sEp[i] = frameCube.ep[i];
for (let j = 0; j < at; j++) {
const eb = this.recPath[j] * 12;
for (let i = 0; i < 12; i++) wEp[i] = sEp[t.moveEpPerm[eb + i]];
for (let i = 0; i < 12; i++) sEp[i] = wEp[i];
}
const ep = udEdgePermOf(sEp);
if (t.pruneEpSp[ep * SLICE_PERM_N + sp] <= maxDepth2) {
out = this.finishStage(at, maxDepth2, this.recPath, cp, ep, sp);
}
}
this.statsNodes2 += this.nodes2;
const wasAborted = this.aborted;
this.aborted = false;
return wasAborted ? null : out;
}
private enumRec(
depth: number, flip: number, twist: number, slice: number,
prevFace: number, prevPrevFace: number, at: number,
frameCube: Cubie, goal: number,
): boolean {
if (this.recAborted) return false;
if (++this.recUsed > this.recCap) {
this.recAborted = true;
return false;
}
if (depth === 0) {
if (flip === 0 && twist === 0 && slice === SLICE_GOAL) {
const cand = this.completeLeafFast(frameCube, at, goal - at);
if (cand !== null) {
const clean = simplifyMoves(cand);
if (clean.length < goal) {
this.recFound = clean;
return false;
}
}
}
return true;
}
if (depth === 1) {
const t1 = this.tables;
for (let face = 0; face < 6; face++) {
if (!moveAllowed(face, prevFace, prevPrevFace)) continue;
for (let power = 0; power < 3; power++) {
const m = face * 3 + power;
if (G1[m]) continue;
if (t1.sliceMove[slice * 18 + m] !== SLICE_GOAL) continue;
if (t1.flipMove[flip * 18 + m] !== 0) continue;
if (t1.twistMove[twist * 18 + m] !== 0) continue;
if (++this.recUsed > this.recCap) { this.recAborted = true; return false; }
this.recPath[at] = m;
const cand = this.completeLeafFast(frameCube, at + 1, goal - at - 1);
if (cand !== null) {
const clean = simplifyMoves(cand);
if (clean.length < goal) { this.recFound = clean; return false; }
}
}
}
return true;
}
const t = this.tables;
if (at >= REC_ORDER_PLY) {
const w = this.wasm;
let cpAt = this.recCp0;
for (let j = 0; j < at; j++) {
const m = this.recPath[j];
w.recPath[j] = m;
cpAt = t.cpMoveAll[cpAt * 18 + m];
}
w.setState(this.recUsed - 1, this.recCap, 0, this.recCp0, this.recSs0);
const keep = w.enumRec(depth, flip, twist, slice, cpAt, prevFace, prevPrevFace, at, goal);
this.recUsed = w.getUsed();
if (w.getAborted() !== 0) this.recAborted = true;
return keep !== 0;
}
const base = at * 18;
let n = 0;
for (let face = 0; face < 6; face++) {
if (!moveAllowed(face, prevFace, prevPrevFace)) continue;
for (let power = 0; power < 3; power++) {
const m = face * 3 + power;
if (depth === 1 && G1[m]) continue;
const nf = t.flipMove[flip * 18 + m];
const ns = t.sliceMove[slice * 18 + m];
const hF = t.pruneFlipSlice[nf * SLICE_N + ns];
if (hF > depth - 1) continue;
const nt = t.twistMove[twist * 18 + m];
const hT = t.pruneTwistSlice[nt * SLICE_N + ns];
let h = Math.max(hF, hT);
if (h > depth - 1) continue;
if (depth - 1 < t.prun3Cap) {
const packed = t.rawFsToSym[nf * SLICE_N + ns];
const idx3 = (packed >>> 4) * TWIST_N + t.twistConj[nt * 16 + (packed & 15)];
const h3 = prun3Cheap(t, idx3, depth - 1);
if (h3 > h) h = h3;
} else {
const s = t.twistSymToRep[nt];
const hTF = t.pruneTwistFlip[t.twistClassOf[nt] * FLIP_N + t.flipBySym[nf * 8 + s]];
if (hTF > h) h = hTF;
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
this.recPath[at] = m;
const keep = this.enumRec(
depth - 1,
t.flipMove[flip * 18 + m],
t.twistMove[twist * 18 + m],
t.sliceMove[slice * 18 + m],
(m / 3) | 0, prevFace, at + 1, frameCube, goal,
);
if (!keep) return false;
}
return true;
}
}
export class RecSearch {
readonly frameIdx: number;
exhausted = false;
bestFound: number[] | null = null;
serveCap = Number.MAX_SAFE_INTEGER;
private solver: Solver;
private goalObj: { goal: number };
private frameCube: Cubie;
private nextD1: number;
constructor(solver: Solver, frameIdx: number, frameCube: Cubie, goalObj: { goal: number }) {
this.solver = solver;
this.frameIdx = frameIdx;
this.frameCube = frameCube;
this.goalObj = goalObj;
this.nextD1 = solver.boundPublic(
flipOf(frameCube.eo), twistOf(frameCube.co), sliceOf(frameCube.ep));
}
run(_quantum: number): number {
if (this.exhausted) return 0;
if (this.nextD1 > FINISHER_DEPTH || this.nextD1 >= this.goalObj.goal) {
this.exhausted = true;
return 0;
}
const used = this.solver.recServe(
this.frameCube, this.nextD1, this.goalObj.goal, this.serveCap);
if (this.solver.recFound !== null) {
this.bestFound = this.solver.recFound;
this.solver.recFound = null;
}
if (this.solver.recAborted) {
this.exhausted = true;
} else {
this.nextD1++;
if (this.nextD1 > FINISHER_DEPTH || this.nextD1 >= this.goalObj.goal) {
this.exhausted = true;
}
}
return used;
}
}
