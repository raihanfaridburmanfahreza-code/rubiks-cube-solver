import { cloneCube, fromFacelets, invertCube, invertMove, toFacelets } from './cube.ts';
import type { Cubie } from './cube.ts';
const FACE_LETTERS = 'URFDLB';
const PERM_X: number[] = [18, 19, 20, 21, 22, 23, 24, 25, 26, 15, 12, 9, 16, 13, 10, 17, 14, 11, 27, 28, 29, 30, 31, 32, 33, 34, 35, 53, 52, 51, 50, 49, 48, 47, 46, 45, 38, 41, 44, 37, 40, 43, 36, 39, 42, 8, 7, 6, 5, 4, 3, 2, 1, 0];
const PERM_Z: number[] = [11, 14, 17, 10, 13, 16, 9, 12, 15, 29, 32, 35, 28, 31, 34, 27, 30, 33, 20, 23, 26, 19, 22, 25, 18, 21, 24, 38, 41, 44, 37, 40, 43, 36, 39, 42, 2, 5, 8, 1, 4, 7, 0, 3, 6, 51, 48, 45, 52, 49, 46, 53, 50, 47];
const RELABEL_X = 'BRUFLD';
const RELABEL_Z = 'LUFRDB';
const PHI_X: number[] = [15, 16, 17, 3, 4, 5, 0, 1, 2, 6, 7, 8, 12, 13, 14, 9, 10, 11];
const PHI_Z: number[] = [12, 13, 14, 0, 1, 2, 6, 7, 8, 3, 4, 5, 9, 10, 11, 15, 16, 17];
function invertMap(phi: number[]): number[] {
const out = new Array<number>(18);
for (let m = 0; m < 18; m++) out[phi[m]] = m;
return out;
}
const BACK_X = invertMap(PHI_X);
const BACK_Z = invertMap(PHI_Z);
function rotateCube(c: Cubie, perm: number[], relabel: string): Cubie {
const facelets = toFacelets(c);
const out = new Array<string>(54);
for (let i = 0; i < 54; i++) {
out[i] = relabel[FACE_LETTERS.indexOf(facelets[perm[i]])];
}
return fromFacelets(out.join(''));
}
function mapMoves(moves: number[], map: number[]): number[] {
return moves.map((m) => map[m]);
}
function invertSequence(moves: number[]): number[] {
const out: number[] = new Array(moves.length);
for (let i = 0; i < moves.length; i++) out[i] = invertMove(moves[moves.length - 1 - i]);
return out;
}
export interface Frame {
fwd: (c: Cubie) => Cubie;
back: (moves: number[]) => number[];
}
const identity: Frame = {
fwd: (c) => cloneCube(c),
back: (moves) => moves.slice(),
};
const rotX: Frame = {
fwd: (c) => rotateCube(c, PERM_X, RELABEL_X),
back: (moves) => mapMoves(moves, BACK_X),
};
const rotZ: Frame = {
fwd: (c) => rotateCube(c, PERM_Z, RELABEL_Z),
back: (moves) => mapMoves(moves, BACK_Z),
};
const inverse: Frame = {
fwd: (c) => invertCube(c),
back: (moves) => invertSequence(moves),
};
const rotXInverse: Frame = {
fwd: (c) => invertCube(rotateCube(c, PERM_X, RELABEL_X)),
back: (moves) => mapMoves(invertSequence(moves), BACK_X),
};
const rotZInverse: Frame = {
fwd: (c) => invertCube(rotateCube(c, PERM_Z, RELABEL_Z)),
back: (moves) => mapMoves(invertSequence(moves), BACK_Z),
};
export const FRAMES: Frame[] = [identity, rotX, rotZ, inverse, rotXInverse, rotZInverse];
export const FRAMES_DEEP: Frame[] = [identity, rotX, inverse];
export const FRAMES_C: Frame[] = [rotX];
