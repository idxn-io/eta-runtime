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
 * Graceful shutdown on SIGINT (Ctrl+C) and SIGTERM (systemd stop, Docker stop).
 * The shutdown promise is void-cast since there's nothing to do after stop().
 */

import { boot } from './runtime/boot.js';

const configPath = process.argv[2] ?? './uorchestrator.json';

const { shutdown } = await boot(configPath);

process.on('SIGINT', () => void shutdown().then(() => process.exit(0)));
process.on('SIGTERM', () => void shutdown().then(() => process.exit(0)));
