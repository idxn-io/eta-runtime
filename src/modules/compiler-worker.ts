/**
 * src/modules/compiler-worker.ts
 *
 * Worker thread for esbuild compilation. Runs in a separate thread so the
 * main event loop stays responsive during module compilation.
 *
 * Protocol: receives { sourcePath, outFile } via workerData, posts back
 * { ok: true, outFile } or { ok: false, error: string } via parentPort.
 */

import { parentPort, workerData } from 'node:worker_threads';
import * as fs from 'node:fs';
import * as path from 'node:path';

interface WorkerInput {
  sourcePath: string;
  outFile: string;
}

async function compile(): Promise<void> {
  const { sourcePath, outFile } = workerData as WorkerInput;

  // Ensure output directory exists
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  const esbuild = await import('esbuild');

  const result = await esbuild.build({
    entryPoints: [sourcePath],
    outfile: outFile,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    bundle: false,
    sourcemap: true,
    logLevel: 'silent',
  });

  if (result.errors.length > 0) {
    const messages = result.errors.map((e) => {
      const loc = e.location ? ` (${e.location.file}:${e.location.line}:${e.location.column})` : '';
      return `${e.text}${loc}`;
    });
    throw new Error(`Compilation errors in '${sourcePath}':\n${messages.join('\n')}`);
  }
}

compile()
  .then(() => {
    parentPort?.postMessage({ ok: true, outFile: (workerData as WorkerInput).outFile });
  })
  .catch((err) => {
    parentPort?.postMessage({ ok: false, error: String(err) });
  });
