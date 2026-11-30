// Entry point: solve every cube under the input directory and write one
// solution.txt per instance under the output directory. Locally the
// MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR environment variables override
// the sandbox paths /input and /output.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromFacelets, moveToken } from './cube.ts';
import { buildTables } from './tables.ts';
import { Solver } from './solver.ts';

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const solver = new Solver(buildTables());

for (const id of readdirSync(inputDir).sort()) {
  const facelets = readFileSync(join(inputDir, id, 'cube.txt'), 'utf8').trim();
  let text = '\n';
  try {
    const moves = solver.solve(fromFacelets(facelets));
    text = moves.map(moveToken).join(' ') + '\n';
  } catch {
    // A failed instance degrades to an empty (valid, scoreless) answer
    // instead of failing the whole run.
    text = '\n';
  }
  mkdirSync(join(outputDir, id), { recursive: true });
  writeFileSync(join(outputDir, id, 'solution.txt'), text);
}
