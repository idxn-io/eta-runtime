#!/usr/bin/env node
/**
 * src/main.ts
 *
 * µOrchestrator CLI entry point.
 *
 * Usage:
 *   node dist/main.js [config-path]
 *
 * config-path defaults to './uorchestrator.json' if not supplied.
 *
 * Stability:
 * - Graceful shutdown on SIGINT (Ctrl+C) and SIGTERM (systemd stop)
 * - uncaughtException and unhandledRejection handlers prevent silent death
 * - Double SIGINT forces immediate exit (for stuck shutdowns)
 */

import { boot } from './runtime/boot.js';

const configPath = process.argv[2] ?? './uorchestrator.json';

// ─── Global error handlers — the process must not die silently ─────────────

process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught exception — process will continue but this should be investigated:', err);
  // Don't exit — log and survive. The event bus isolates component failures.
  // Only truly fatal errors (OOM, stack overflow) should kill the process,
  // and those bypass this handler anyway.
});

process.on('unhandledRejection', (reason) => {
  console.error('[WARN] Unhandled promise rejection:', reason);
  // Don't exit — same rationale as above. Log for debugging.
});

// ─── Boot ──────────────────────────────────────────────────────────────────

const { shutdown } = await boot(configPath);

// ─── Graceful shutdown ─────────────────────────────────────────────────────

let shutdownRequested = false;

function handleShutdown(signal: string): void {
  if (shutdownRequested) {
    console.log(`[main] forced exit (second ${signal})`);
    process.exit(1);
  }
  shutdownRequested = true;
  console.log(`[main] ${signal} received — shutting down gracefully...`);
  void shutdown().then(() => process.exit(0)).catch((err) => {
    console.error('[main] error during shutdown:', err);
    process.exit(1);
  });
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
