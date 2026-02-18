/**
 * src/modules/tools.ts
 *
 * Module management tools — registered with ToolRegistry so the agent can manage
 * its own dynamically-loaded modules via natural language.
 *
 * Tools:
 *   module_create   — Write TypeScript source and compile to .mjs
 *   module_load     — Load a compiled module into the runtime
 *   module_unload   — Unload a running module
 *   module_list     — List all modules (all states from manifest + loaded)
 *   module_source   — Read the source of a module
 *
 * Design:
 * - Never throw — return { status: 'error', error: '...' } on failure
 * - module_create does NOT auto-load (safety: explicit load is a separate step)
 * - All paths relative to modulesDir for isolation
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolDefinition, ToolResult } from '../tools/types.js';
import { readManifest } from '../watchdog/manifest.js';
import { compileModule } from './compiler.js';
import type { ModuleLoader } from './loader.js';

// ─── createModuleTools ────────────────────────────────────────────────────────

/**
 * Create all module tool definitions, bound to the provided loader and modulesDir.
 *
 * @param loader      The ModuleLoader instance managing the runtime's modules
 * @param modulesDir  Base directory for module source/dist (e.g. <sessionsDir>/modules/)
 * @param manifestPath Path to the manifest file for module_list
 */
export function createModuleTools(
  loader: ModuleLoader,
  modulesDir: string,
  manifestPath: string,
): ToolDefinition[] {
  return [
    moduleCreateTool(modulesDir),
    moduleLoadTool(loader, modulesDir),
    moduleUnloadTool(loader),
    moduleListTool(loader, manifestPath),
    moduleSourceTool(modulesDir),
  ];
}

// ─── module_create ────────────────────────────────────────────────────────────

function moduleCreateTool(modulesDir: string): ToolDefinition {
  return {
    name: 'module_create',
    description:
      'Write a TypeScript module source file and compile it to ESM. ' +
      'Does NOT automatically load the module — use module_load after creation. ' +
      'The module must export a default RuntimeModule object with id, init(), and dispose().',
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Module identifier (kebab-case, e.g. "my-feature"). Used as filename.',
        },
        source: {
          type: 'string',
          description: 'TypeScript source code. Must default-export a RuntimeModule object.',
        },
        description: {
          type: 'string',
          description: 'Optional human-readable description of what the module does.',
        },
      },
      required: ['id', 'source'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const moduleId = params['id'] as string;
        const source = params['source'] as string;

        // Validate id format (kebab-case, no path traversal)
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(moduleId)) {
          return {
            status: 'error',
            error: `Invalid module id '${moduleId}'. Must be kebab-case (e.g. "my-feature").`,
          };
        }

        // Write source file
        const srcDir = path.join(modulesDir, 'src');
        fs.mkdirSync(srcDir, { recursive: true });
        const sourcePath = path.join(srcDir, `${moduleId}.ts`);
        fs.writeFileSync(sourcePath, source, 'utf-8');

        // Compile to .mjs
        const distDir = path.join(modulesDir, 'dist');
        const compiledPath = await compileModule(sourcePath, distDir);

        return {
          status: 'success',
          data: {
            compiled: compiledPath,
            sourcePath,
            id: moduleId,
          },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── module_load ──────────────────────────────────────────────────────────────

function moduleLoadTool(loader: ModuleLoader, modulesDir: string): ToolDefinition {
  return {
    name: 'module_load',
    description:
      'Load a compiled module into the running runtime. ' +
      'The module must have been created with module_create first. ' +
      'Calls the module\'s init() function with access to the event bus, tool registry, and sessions.',
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Module identifier to load.',
        },
      },
      required: ['id'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const moduleId = params['id'] as string;
        const compiledPath = path.join(modulesDir, 'dist', `${moduleId}.mjs`);

        if (!fs.existsSync(compiledPath)) {
          return {
            status: 'error',
            error: `Compiled module not found at '${compiledPath}'. Run module_create first.`,
          };
        }

        await loader.load(moduleId, compiledPath);

        return {
          status: 'success',
          data: { loaded: true, id: moduleId },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── module_unload ────────────────────────────────────────────────────────────

function moduleUnloadTool(loader: ModuleLoader): ToolDefinition {
  return {
    name: 'module_unload',
    description:
      'Unload a running module from the runtime. ' +
      'Calls the module\'s dispose() function to clean up event handlers and tools.',
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Module identifier to unload.',
        },
        reason: {
          type: 'string',
          description: 'Optional reason for unloading (for audit log).',
        },
      },
      required: ['id'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const moduleId = params['id'] as string;
        const reason = (params['reason'] as string | undefined) ?? 'manual unload';

        await loader.unload(moduleId, reason);

        return {
          status: 'success',
          data: { unloaded: true, id: moduleId },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── module_list ─────────────────────────────────────────────────────────────

function moduleListTool(loader: ModuleLoader, manifestPath: string): ToolDefinition {
  return {
    name: 'module_list',
    description:
      'List all modules — active (loaded), quarantined, and disabled. ' +
      'Combines manifest state with live runtime state.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    async handler(): Promise<ToolResult> {
      try {
        // Get currently loaded modules from the live loader
        const loadedModules = loader.list();
        const loadedIds = new Set(loadedModules.map((m) => m.id));

        // Get all modules from the manifest (includes quarantined, disabled)
        const manifest = readManifest(manifestPath);
        const manifestEntries = Object.values(manifest.modules);

        // Merge: manifest entries take precedence for state, but we augment with
        // live runtime info (loadedAt from the current run)
        const modules = manifestEntries.map((entry) => {
          const liveRecord = loadedModules.find((m) => m.id === entry.id);
          return {
            id: entry.id,
            state: entry.state,
            description: liveRecord?.description,
            loadedAt: liveRecord?.loadedAt
              ? new Date(liveRecord.loadedAt).toISOString()
              : entry.loadedAt
                ? new Date(entry.loadedAt).toISOString()
                : null,
            quarantineReason: entry.quarantineReason ?? null,
          };
        });

        // Add any loaded modules that aren't in the manifest yet (shouldn't happen, but defensive)
        for (const live of loadedModules) {
          if (!loadedIds.has(live.id) || !manifestEntries.find((e) => e.id === live.id)) {
            modules.push({
              id: live.id,
              state: 'active' as const,
              description: live.description,
              loadedAt: new Date(live.loadedAt).toISOString(),
              quarantineReason: null,
            });
          }
        }

        return {
          status: 'success',
          data: { modules, count: modules.length },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── module_source ────────────────────────────────────────────────────────────

function moduleSourceTool(modulesDir: string): ToolDefinition {
  return {
    name: 'module_source',
    description: 'Read the TypeScript source of a module for review or editing.',
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Module identifier to read source for.',
        },
      },
      required: ['id'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const moduleId = params['id'] as string;
        const sourcePath = path.join(modulesDir, 'src', `${moduleId}.ts`);

        if (!fs.existsSync(sourcePath)) {
          return {
            status: 'error',
            error: `Source file not found: '${sourcePath}'. Module may not exist.`,
          };
        }

        const source = fs.readFileSync(sourcePath, 'utf-8');

        return {
          status: 'success',
          data: { source, path: sourcePath },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}
