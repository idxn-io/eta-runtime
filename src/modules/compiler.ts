/**
 * src/modules/compiler.ts
 *
 * TypeScript → ESM compilation using esbuild, off the main thread.
 *
 * The actual esbuild work runs in a Worker thread (compiler-worker.ts)
 * so the main event loop stays responsive — no blocked I/O, no stalled
 * Telegram sends, no missed heartbeats during module compilation.
 *
 * Design:
 * - Worker receives { sourcePath, outFile } via workerData
 * - Worker posts back { ok, outFile } or { ok: false, error }
 * - 10-second timeout terminates the worker on stuck compilation
 * - Output: .mjs (explicit ESM) to force Node.js into ESM mode
 */

import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const COMPILE_TIMEOUT_MS = 10_000;

// Resolve the worker script path relative to this file's location.
// In production (dist/), both compiler.js and compiler-worker.js are siblings.
// Under vitest, import.meta.url points to src/ — look for dist/ instead.
import * as fs from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveWorkerPath(): string {
  // First: sibling .js file (production — both in dist/)
  const sibling = path.join(__dirname, 'compiler-worker.js');
  if (fs.existsSync(sibling)) return sibling;

  // Fallback: from src/, look in dist/
  const fromDist = path.resolve(__dirname, '../../dist/modules/compiler-worker.js');
  if (fs.existsSync(fromDist)) return fromDist;

  // Last resort: assume sibling (will fail with a clear error)
  return sibling;
}

const WORKER_PATH = resolveWorkerPath();

// ─── compileModule ─────────────────────────────────────────────────────────────

/**
 * Compile a TypeScript source file to an ESM .mjs file using esbuild
 * in a worker thread.
 *
 * @param sourcePath  Absolute path to the .ts source file
 * @param outputDir   Directory to write the compiled .mjs into
 * @returns           Absolute path to the compiled .mjs output file
 * @throws            If compilation fails or times out
 */
export async function compileModule(
  sourcePath: string,
  outputDir: string,
): Promise<string> {
  // Derive output filename: replace .ts extension with .mjs
  const baseName = path.basename(sourcePath, path.extname(sourcePath));
  const outFile = path.join(outputDir, `${baseName}.mjs`);

  return new Promise<string>((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, {
      workerData: { sourcePath, outFile },
    });

    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error(`[compiler] Compilation timed out after ${COMPILE_TIMEOUT_MS}ms: ${sourcePath}`));
    }, COMPILE_TIMEOUT_MS);
    timer.unref();

    worker.on('message', (msg: { ok: boolean; outFile?: string; error?: string }) => {
      clearTimeout(timer);
      if (msg.ok) {
        resolve(msg.outFile!);
      } else {
        reject(new Error(`[compiler] ${msg.error}`));
      }
    });

    worker.on('error', (err: Error) => {
      clearTimeout(timer);
      reject(new Error(`[compiler] Worker error compiling '${sourcePath}': ${err.message}`));
    });

    worker.on('exit', (code) => {
      if (code !== 0) {
        clearTimeout(timer);
        reject(new Error(`[compiler] Worker exited with code ${code} compiling '${sourcePath}'`));
      }
    });
  });
}
