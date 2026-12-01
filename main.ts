import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromFacelets, moveToken } from './cube.ts';
import type { Cubie } from './cube.ts';
import { buildTables } from './tables.ts';
import { Solver } from './solver.ts';
const FINISHER_TOTAL_NODES = 20_000_000;
const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const solver = new Solver(buildTables());
const ids = readdirSync(inputDir).sort();
const items: { cube: Cubie; moves: number[] }[] = [];
for (const id of ids) {
const facelets = readFileSync(join(inputDir, id, 'cube.txt'), 'utf8').trim();
const cube = fromFacelets(facelets);
let moves: number[] = [];
try {
moves = solver.solve(cube);
} catch {
moves = [];
}
items.push({ cube, moves });
}
try {
solver.polish(items, FINISHER_TOTAL_NODES);
} catch {
}
for (let i = 0; i < ids.length; i++) {
const moves = items[i].moves;
const text = moves.length > 0 ? moves.map(moveToken).join(' ') + '\n' : '\n';
mkdirSync(join(outputDir, ids[i]), { recursive: true });
writeFileSync(join(outputDir, ids[i], 'solution.txt'), text);
}
