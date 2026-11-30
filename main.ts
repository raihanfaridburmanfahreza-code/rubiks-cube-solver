// Entry point: solve every cube under the input directory and write one
// solution.txt per instance under the output directory. Locally the
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR environment variables override
// the sandbox paths /input and /output.
//
// Solving runs in two passes over the instances (in sorted id order):
// the main sweeps first, then a finisher pass that spends a capped
// node allowance on the cubes that stayed long (see solver.ts).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromFacelets, moveToken } from './cube.ts';
import type { Cubie } from './cube.ts';
import { buildTables } from './tables.ts';
import { Solver } from './solver.ts';

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const solver = new Solver(buildTables());
const ids = readdirSync(inputDir).sort();
const cubes = new Map<string, Cubie>();
const answers = new Map<string, number[]>();

for (const id of ids) {
  const facelets = readFileSync(join(inputDir, id, 'cube.txt'), 'utf8').trim();
  const cube = fromFacelets(facelets);
  cubes.set(id, cube);
  let moves: number[] = [];
  try {
    moves = solver.solve(cube);
  } catch {
    // A failed instance degrades to an empty (valid, scoreless) answer
    // instead of failing the whole run.
    moves = [];
  }
  answers.set(id, moves);
}

for (const id of ids) {
  const current = answers.get(id)!;
  if (current.length === 0) continue;
  try {
    const better = solver.improve(cubes.get(id)!, current.length);
    if (better !== null) answers.set(id, better);
  } catch {
    // Keep the first-pass answer.
  }
}

for (const id of ids) {
  const moves = answers.get(id)!;
  const text = moves.length > 0 ? moves.map(moveToken).join(' ') + '\n' : '\n';
  mkdirSync(join(outputDir, id), { recursive: true });
  writeFileSync(join(outputDir, id, 'solution.txt'), text);
}
