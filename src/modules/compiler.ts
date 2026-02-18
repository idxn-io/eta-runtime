/**
 * src/modules/compiler.ts
 *
 * TypeScript → ESM compilation using esbuild.
 *
 * Design:
 * - esbuild is used for its speed (10–100x faster than tsc for single-file builds)
 * - bundle: false — modules import from the runtime via bare specifiers, not bundled in
 * - All node: imports and heavy dependencies are externalized (not bundled)
 * - Source maps emitted for debuggability
 * - Compilation timeout: 10 seconds (esbuild is fast, but defense against TS type loops)
 * - Output: .mjs (explicit ESM) to force Node.js into ESM mode regardless of package.json
 *
 * External packages marked:
 * - All node:* builtins
 * - @anthropic-ai/* (provider SDK)
 * - grammy (telegram SDK)
 * - openai, ws, linkedom (other runtime deps)
 *
 * The timeout is implemented via Promise.race — esbuild doesn't have a native
 * timeout option, but it is synchronous under the hood so it will always resolve.
 * The race is defensive against stuck TS type resolution.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';

const COMPILE_TIMEOUT_MS = 10_000;

// esbuild packages to mark external — don't bundle them into module output
// External packages list — only used when bundle=true.
// With bundle: false (our default), imports are left as-is, so no externals needed.
// This array is kept for documentation purposes and for any future bundle-mode use.
const _EXTERNAL_PACKAGES = [
  'node:*',
  '@anthropic-ai/*',
  'grammy',
  'openai',
  'ws',
  'linkedom',
];

// ─── compileModule ─────────────────────────────────────────────────────────────

/**
 * Compile a TypeScript source file to an ESM .mjs file using esbuild.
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

  // Ensure output directory exists
  fs.mkdirSync(outputDir, { recursive: true });

  // Dynamic import of esbuild — allows us to test without bundling it into test fixtures
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  const esbuild = await import('esbuild');

  const compilePromise = esbuild.build({
    entryPoints: [sourcePath],
    outfile: outFile,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    // bundle: false → transform-only mode. All imports are left as-is (no resolution).
    // 'external' option cannot be used without bundling — not needed here because
    // nothing is bundled anyway. Imports remain as bare specifiers in the output.
    bundle: false,
    sourcemap: true,   // Source maps for debugging
    // 'silent' to avoid duplicate stderr logging (errors are in the rejected promise)
    logLevel: 'silent',
  });

  const timeoutPromise = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`[compiler] Compilation timed out after ${COMPILE_TIMEOUT_MS}ms: ${sourcePath}`));
    }, COMPILE_TIMEOUT_MS);
    // Don't hold the event loop open during compilation
    timer.unref();
  });

  try {
    const result = await Promise.race([compilePromise, timeoutPromise]);

    // esbuild emits errors as an array in result.errors; if we get here with
    // errors, the build still "succeeded" from esbuild's perspective (partial output).
    // Treat any error as a compilation failure.
    if (result.errors.length > 0) {
      const messages = result.errors.map((e) => {
        const loc = e.location ? ` (${e.location.file}:${e.location.line}:${e.location.column})` : '';
        return `${e.text}${loc}`;
      });
      throw new Error(`[compiler] Compilation errors in '${sourcePath}':\n${messages.join('\n')}`);
    }

    return outFile;
  } catch (err) {
    // Re-throw with context if not already wrapped
    if (err instanceof Error && err.message.startsWith('[compiler]')) {
      throw err;
    }
    throw new Error(`[compiler] Failed to compile '${sourcePath}': ${String(err)}`);
  }
}
