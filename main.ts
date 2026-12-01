// Entry point: solve every cube under the input directory and write one
// solution.txt per instance under the output directory. Locally the
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR environment variables override
// the sandbox paths /input and /output.
//
// Solving runs in two passes over the instances (in sorted id order):
// the main interleaved pass first, then a round-robin finisher pass
// that spends a capped node budget on the cubes that stayed long (see
// solver.ts).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromFacelets, moveToken } from './cube.ts';
import type { Cubie } from './cube.ts';
import { buildTables } from './tables.ts';
import { Solver } from './solver.ts';

// Total phase-1 node budget for the round-robin finisher across all
// instances (deterministic, like every other budget in the entry).
const FINISHER_TOTAL_NODES = 12_000_000;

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
    // A failed instance degrades to an empty (valid, scoreless) answer
    // instead of failing the whole run.
    moves = [];
  }
  items.push({ cube, moves });
}

try {
  solver.polish(items, FINISHER_TOTAL_NODES);
} catch {
  // Keep the first-pass answers.
}

for (let i = 0; i < ids.length; i++) {
  const moves = items[i].moves;
  const text = moves.length > 0 ? moves.map(moveToken).join(' ') + '\n' : '\n';
  mkdirSync(join(outputDir, ids[i]), { recursive: true });
  writeFileSync(join(outputDir, ids[i], 'solution.txt'), text);
}
