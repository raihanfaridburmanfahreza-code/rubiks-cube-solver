export interface Cubie {
cp: Uint8Array;
co: Uint8Array;
ep: Uint8Array;
eo: Uint8Array;
}
export function solvedCube(): Cubie {
return {
cp: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]),
co: new Uint8Array(8),
ep: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
eo: new Uint8Array(12),
};
}
export function cloneCube(c: Cubie): Cubie {
return {
cp: new Uint8Array(c.cp),
co: new Uint8Array(c.co),
ep: new Uint8Array(c.ep),
eo: new Uint8Array(c.eo),
};
}
function cubieFrom(cp: number[], co: number[], ep: number[], eo: number[]): Cubie {
return {
cp: new Uint8Array(cp),
co: new Uint8Array(co),
ep: new Uint8Array(ep),
eo: new Uint8Array(eo),
};
}
export const FACE_MOVES: Cubie[] = [
cubieFrom(
[3, 0, 1, 2, 4, 5, 6, 7], [0, 0, 0, 0, 0, 0, 0, 0],
[3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
),
cubieFrom(
[4, 1, 2, 0, 7, 5, 6, 3], [2, 0, 0, 1, 1, 0, 0, 2],
[8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
),
cubieFrom(
[1, 5, 2, 3, 0, 4, 6, 7], [1, 2, 0, 0, 2, 1, 0, 0],
[0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
),
cubieFrom(
[0, 1, 2, 3, 5, 6, 7, 4], [0, 0, 0, 0, 0, 0, 0, 0],
[0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
),
cubieFrom(
[0, 2, 6, 3, 4, 1, 5, 7], [0, 1, 2, 0, 0, 2, 1, 0],
[0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
),
cubieFrom(
[0, 1, 3, 7, 4, 5, 2, 6], [0, 0, 1, 2, 0, 0, 2, 1],
[0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
),
];
export function multiply(a: Cubie, b: Cubie): Cubie {
const cp = new Uint8Array(8);
const co = new Uint8Array(8);
const ep = new Uint8Array(12);
const eo = new Uint8Array(12);
for (let i = 0; i < 8; i++) {
const from = b.cp[i];
cp[i] = a.cp[from];
co[i] = (a.co[from] + b.co[i]) % 3;
}
for (let i = 0; i < 12; i++) {
const from = b.ep[i];
ep[i] = a.ep[from];
eo[i] = (a.eo[from] + b.eo[i]) & 1;
}
return { cp, co, ep, eo };
}
export function applyMove(c: Cubie, m: number): Cubie {
const face = FACE_MOVES[(m / 3) | 0];
const times = (m % 3) + 1;
for (let k = 0; k < times; k++) {
const next = multiply(c, face);
c.cp = next.cp;
c.co = next.co;
c.ep = next.ep;
c.eo = next.eo;
}
return c;
}
export function applyMoves(c: Cubie, moves: ArrayLike<number>): Cubie {
for (let i = 0; i < moves.length; i++) applyMove(c, moves[i]);
return c;
}
export function copyCube(dst: Cubie, src: Cubie): void {
dst.cp.set(src.cp);
dst.co.set(src.co);
dst.ep.set(src.ep);
dst.eo.set(src.eo);
}
export function multiplyInto(out: Cubie, a: Cubie, b: Cubie): void {
for (let i = 0; i < 8; i++) {
const from = b.cp[i];
out.cp[i] = a.cp[from];
out.co[i] = (a.co[from] + b.co[i]) % 3;
}
for (let i = 0; i < 12; i++) {
const from = b.ep[i];
out.ep[i] = a.ep[from];
out.eo[i] = (a.eo[from] + b.eo[i]) & 1;
}
}
export function applyMoveInPlace(c: Cubie, scratch: Cubie, m: number): void {
const face = FACE_MOVES[(m / 3) | 0];
const times = (m % 3) + 1;
for (let k = 0; k < times; k++) {
multiplyInto(scratch, c, face);
copyCube(c, scratch);
}
}
export function isSolved(c: Cubie): boolean {
for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
return true;
}
const CORNER_FACELET: number[][] = [
[8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
[29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET: number[][] = [
[5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
[30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR: string[] = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR: string[] = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
export function fromFacelets(s: string): Cubie {
const c = solvedCube();
for (let i = 0; i < 8; i++) {
const slots = CORNER_FACELET[i];
const letters = [s[slots[0]], s[slots[1]], s[slots[2]]];
let ori = 0;
for (let n = 0; n < 3; n++) {
if (letters[n] === 'U' || letters[n] === 'D') { ori = n; break; }
}
const key = letters[ori] + letters[(ori + 1) % 3] + letters[(ori + 2) % 3];
c.cp[i] = CORNER_COLOR.indexOf(key);
c.co[i] = ori;
}
for (let i = 0; i < 12; i++) {
const slots = EDGE_FACELET[i];
const letters = [s[slots[0]], s[slots[1]]];
let j = 0;
for (; j < 12; j++) {
const col = EDGE_COLOR[j];
if ((col[0] === letters[0] && col[1] === letters[1]) ||
(col[0] === letters[1] && col[1] === letters[0])) break;
}
c.ep[i] = j;
c.eo[i] = letters[0] === EDGE_COLOR[j][0] ? 0 : 1;
}
return c;
}
export function toFacelets(c: Cubie): string {
const out = new Array<string>(54).fill('');
for (let i = 0; i < 6; i++) out[9 * i + 4] = FACE_LETTERS[i];
for (let i = 0; i < 8; i++) {
const slots = CORNER_FACELET[i];
const cubie = CORNER_COLOR[c.cp[i]];
for (let n = 0; n < 3; n++) out[slots[(n + c.co[i]) % 3]] = cubie[n];
}
for (let i = 0; i < 12; i++) {
const slots = EDGE_FACELET[i];
const cubie = EDGE_COLOR[c.ep[i]];
for (let n = 0; n < 2; n++) out[slots[(n + c.eo[i]) % 2]] = cubie[n];
}
return out.join('');
}
export function invertCube(c: Cubie): Cubie {
const inv = solvedCube();
for (let i = 0; i < 8; i++) {
inv.cp[c.cp[i]] = i;
inv.co[c.cp[i]] = (3 - c.co[i]) % 3;
}
for (let i = 0; i < 12; i++) {
inv.ep[c.ep[i]] = i;
inv.eo[c.ep[i]] = c.eo[i];
}
return inv;
}
export function invertMove(m: number): number {
const face = (m / 3) | 0;
const power = m % 3;
return face * 3 + (power === 1 ? 1 : power === 0 ? 2 : 0);
}
const FACE_LETTERS = 'URFDLB';
export function moveToken(m: number): string {
const face = FACE_LETTERS[(m / 3) | 0];
const power = m % 3;
return power === 0 ? face : power === 1 ? face + '2' : face + "'";
}
export { CORNER_FACELET, EDGE_FACELET, CORNER_COLOR, EDGE_COLOR };
export function simplifyMoves(moves: ArrayLike<number>): number[] {
const stack: { face: number; turns: number }[] = [];
for (let i = 0; i < moves.length; i++) {
const face = (moves[i] / 3) | 0;
const turns = (moves[i] % 3) + 1;
const top = stack[stack.length - 1];
if (top && top.face === face) {
top.turns = (top.turns + turns) % 4;
if (top.turns === 0) stack.pop();
} else {
stack.push({ face, turns });
}
}
return stack.map(({ face, turns }) => face * 3 + (turns - 1));
}
