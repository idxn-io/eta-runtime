/**
 * src/memory/tools.ts
 *
 * Memory management tools for the Eta agent.
 *
 * Tools registered:
 *   memory_search — semantic + full-text search over indexed memory files
 *   memory_read   — read a memory file (or slice of it)
 *   memory_write  — write/append to a memory file, then re-index via service
 *   memory_list   — list all memory files with metadata
 *
 * All paths are workspace-relative (e.g. "MEMORY.md", "memory/2026-02-18.md").
 * Absolute paths are rejected to prevent directory traversal.
 *
 * Search and indexing are delegated to the out-of-process memory service
 * (memory-service.py on localhost:9321) via MemoryServiceClient.
 * This eliminates the ONNX memory leak that caused OOM kills.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolDefinition, ToolResult } from '../tools/types.js';
import type { MemoryServiceClient } from './memory-service-client.js';

// ─── Legacy imports for backward compatibility ────────────────────────────────
// These are only needed if createMemoryTools is called with the old signature
import type { EmbeddingProvider } from './embeddings.js';
import type { VectorStore } from './vector-store.js';
import type { MemoryIndexer } from './indexer.js';

// ─── Path helpers ─────────────────────────────────────────────────────────────

/**
 * Resolve a workspace-relative path and guard against traversal.
 * Returns null if the path escapes the workspace.
 */
function safePath(relPath: string, workspaceDir: string): string | null {
  // Reject absolute paths
  if (path.isAbsolute(relPath)) return null;
  const resolved = path.resolve(workspaceDir, relPath);
  // Ensure the resolved path stays inside workspaceDir
  if (!resolved.startsWith(workspaceDir + path.sep) && resolved !== workspaceDir) {
    return null;
  }
  return resolved;
}

// ─── Tool factories ───────────────────────────────────────────────────────────

/**
 * Create all four memory tools using the out-of-process memory service.
 *
 * New signature: pass a MemoryServiceClient instance.
 * The client handles search and re-indexing via HTTP to the memory service.
 */
export function createMemoryToolsWithService(
  client: MemoryServiceClient,
): ToolDefinition[] {
  return [
    makeMemorySearchToolService(client),
    makeMemoryReadTool(),
    makeMemoryWriteToolService(client),
    makeMemoryListTool(),
  ];
}

/**
 * Legacy: Create memory tools with in-process ONNX embeddings.
 * Kept for backward compatibility — boot.ts should use createMemoryToolsWithService.
 */
export function createMemoryTools(
  embeddings: EmbeddingProvider,
  store: VectorStore,
  indexer: MemoryIndexer,
): ToolDefinition[] {
  return [
    makeMemorySearchToolLegacy(embeddings, store),
    makeMemoryReadTool(),
    makeMemoryWriteToolLegacy(indexer),
    makeMemoryListTool(),
  ];
}

// ─── memory_search (service-backed) ───────────────────────────────────────────

function makeMemorySearchToolService(
  client: MemoryServiceClient,
): ToolDefinition {
  return {
    name: 'memory_search',
    description:
      'Semantic search over indexed memory files (MEMORY.md and files in memory/). ' +
      'Returns relevant chunks ranked by similarity to the query. ' +
      'Use this to find past context, decisions, or notes related to a topic.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The search query — describe what you are looking for',
        },
        maxResults: {
          type: 'number',
          description: 'Maximum number of results to return (default 10)',
        },
        minScore: {
          type: 'number',
          description: 'Minimum similarity score 0–1 (default 0.3)',
        },
      },
      required: ['query'],
    },

    async handler(params, _context): Promise<ToolResult> {
      const query = params['query'] as string;
      const maxResults = (params['maxResults'] as number | undefined) ?? 10;
      const minScore = (params['minScore'] as number | undefined) ?? 0.3;

      if (!query || query.trim().length === 0) {
        return { status: 'error', error: 'query must not be empty' };
      }

      try {
        const results = await client.search(query.trim(), { maxResults, minScore });
        return {
          status: 'success',
          data: { results },
        };
      } catch (err) {
        return {
          status: 'error',
          error: `Memory search failed: ${String(err)}`,
        };
      }
    },
  };
}

// ─── memory_read ──────────────────────────────────────────────────────────────

function makeMemoryReadTool(): ToolDefinition {
  return {
    name: 'memory_read',
    description:
      'Read a memory file (workspace-relative path). ' +
      'Use from/lines to read a specific section — useful after a memory_search. ' +
      'Examples: "MEMORY.md", "memory/2026-02-18.md"',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Workspace-relative path to the memory file',
        },
        from: {
          type: 'number',
          description: 'Start line (1-indexed, optional)',
        },
        lines: {
          type: 'number',
          description: 'Number of lines to read from "from" (optional, default all)',
        },
      },
      required: ['path'],
    },

    async handler(params, context): Promise<ToolResult> {
      const relPath = params['path'] as string;
      const from = (params['from'] as number | undefined) ?? 1;
      const linesParam = params['lines'] as number | undefined;

      const absPath = safePath(relPath, context.workspaceDir);
      if (absPath === null) {
        return { status: 'error', error: `Invalid path: '${relPath}'` };
      }

      if (!fs.existsSync(absPath)) {
        return { status: 'error', error: `File not found: '${relPath}'` };
      }

      const raw = fs.readFileSync(absPath, 'utf-8');
      const allLines = raw.split('\n');
      const totalLines = allLines.length;

      const startIdx = Math.max(0, from - 1); // convert 1-indexed to 0-indexed
      const endIdx = linesParam !== undefined
        ? Math.min(startIdx + linesParam, totalLines)
        : totalLines;

      const selected = allLines.slice(startIdx, endIdx).join('\n');

      return {
        status: 'success',
        data: {
          content: selected,
          path: relPath,
          totalLines,
        },
      };
    },
  };
}

// ─── memory_write (service-backed) ────────────────────────────────────────────

function makeMemoryWriteToolService(client: MemoryServiceClient): ToolDefinition {
  return {
    name: 'memory_write',
    description:
      'Write or append to a memory file. Creates the file and parent directories ' +
      'if they do not exist. Automatically re-indexes the file after writing so ' +
      'memory_search reflects the updated content. ' +
      'Default mode is "append" — always appends to the end of the file.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Workspace-relative path (e.g. "memory/2026-02-18.md")',
        },
        content: {
          type: 'string',
          description: 'Content to write or append',
        },
        mode: {
          type: 'string',
          enum: ['overwrite', 'append'],
          description: 'Write mode: "overwrite" replaces the file, "append" adds to it (default)',
        },
      },
      required: ['path', 'content'],
    },

    async handler(params, context): Promise<ToolResult> {
      const relPath = params['path'] as string;
      const content = (params['content'] as string) ?? '';
      const mode = (params['mode'] as 'overwrite' | 'append' | undefined) ?? 'append';

      const absPath = safePath(relPath, context.workspaceDir);
      if (absPath === null) {
        return { status: 'error', error: `Invalid path: '${relPath}'` };
      }

      // Ensure the parent directory exists
      const dir = path.dirname(absPath);
      fs.mkdirSync(dir, { recursive: true });

      if (mode === 'overwrite') {
        fs.writeFileSync(absPath, content, 'utf-8');
      } else {
        // Append mode: add newline separator if file exists and is non-empty
        if (fs.existsSync(absPath)) {
          const existing = fs.readFileSync(absPath, 'utf-8');
          const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
          fs.appendFileSync(absPath, separator + content, 'utf-8');
        } else {
          fs.writeFileSync(absPath, content, 'utf-8');
        }
      }

      const bytes = Buffer.byteLength(content, 'utf-8');

      // Re-index via the out-of-process memory service.
      // Read the full file content (after write) and send to the service.
      // Fire-and-forget: indexing failure doesn't block the write response.
      try {
        const fullContent = fs.readFileSync(absPath, 'utf-8');
        // Don't await — let it happen in the background
        client.reindex(relPath, fullContent).catch((err) => {
          console.warn(`[memory] reindex failed for '${relPath}':`, String(err));
        });
      } catch (err) {
        console.warn(`[memory] failed to read file for reindex: ${String(err)}`);
      }

      return {
        status: 'success',
        data: {
          written: true,
          path: relPath,
          bytes,
        },
      };
    },
  };
}

// ─── memory_list ─────────────────────────────────────────────────────────────

function makeMemoryListTool(): ToolDefinition {
  return {
    name: 'memory_list',
    description:
      'List all memory files: MEMORY.md (if it exists) and all files in memory/. ' +
      'Returns file path, size, and last-modified timestamp for each.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },

    async handler(_params, context): Promise<ToolResult> {
      const files: Array<{ path: string; sizeBytes: number; modified: string }> = [];

      // Check MEMORY.md
      const memoryMd = path.resolve(context.workspaceDir, 'MEMORY.md');
      if (fs.existsSync(memoryMd)) {
        const stat = fs.statSync(memoryMd);
        files.push({
          path: 'MEMORY.md',
          sizeBytes: stat.size,
          modified: stat.mtime.toISOString(),
        });
      }

      // Collect memory/ directory files (including subdirectories)
      const memoryDir = path.resolve(context.workspaceDir, 'memory');
      if (fs.existsSync(memoryDir) && fs.statSync(memoryDir).isDirectory()) {
        collectFiles(memoryDir, 'memory', files);
      }

      return {
        status: 'success',
        data: { files },
      };
    },
  };
}

/**
 * Recursively collect files from a directory.
 */
function collectFiles(
  absDir: string,
  relDir: string,
  out: Array<{ path: string; sizeBytes: number; modified: string }>,
): void {
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const absEntry = path.resolve(absDir, entry.name);
    const relEntry = `${relDir}/${entry.name}`;
    if (entry.isFile()) {
      const stat = fs.statSync(absEntry);
      out.push({
        path: relEntry,
        sizeBytes: stat.size,
        modified: stat.mtime.toISOString(),
      });
    } else if (entry.isDirectory()) {
      collectFiles(absEntry, relEntry, out);
    }
  }
}

// ─── Legacy tool factories (in-process ONNX — kept for backward compat) ──────

function makeMemorySearchToolLegacy(
  embeddings: EmbeddingProvider,
  store: VectorStore,
): ToolDefinition {
  return {
    name: 'memory_search',
    description:
      'Semantic search over indexed memory files (MEMORY.md and files in memory/). ' +
      'Returns relevant chunks ranked by similarity to the query. ' +
      'Use this to find past context, decisions, or notes related to a topic.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The search query — describe what you are looking for',
        },
        maxResults: {
          type: 'number',
          description: 'Maximum number of results to return (default 10)',
        },
        minScore: {
          type: 'number',
          description: 'Minimum similarity score 0–1 (default 0.3)',
        },
      },
      required: ['query'],
    },

    async handler(params, _context): Promise<ToolResult> {
      const query = params['query'] as string;
      const maxResults = (params['maxResults'] as number | undefined) ?? 10;
      const minScore = (params['minScore'] as number | undefined) ?? 0.3;

      if (!query || query.trim().length === 0) {
        return { status: 'error', error: 'query must not be empty' };
      }

      let queryEmbedding: number[];
      try {
        queryEmbedding = await embeddings.embed(query.trim());
      } catch (err) {
        return {
          status: 'error',
          error: `Failed to embed query: ${String(err)}`,
        };
      }

      const results = store.search(queryEmbedding, { maxResults, minScore });

      return {
        status: 'success',
        data: { results },
      };
    },
  };
}

function makeMemoryWriteToolLegacy(indexer: MemoryIndexer): ToolDefinition {
  return {
    name: 'memory_write',
    description:
      'Write or append to a memory file. Creates the file and parent directories ' +
      'if they do not exist. Automatically re-indexes the file after writing so ' +
      'memory_search reflects the updated content. ' +
      'Default mode is "append" — always appends to the end of the file.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Workspace-relative path (e.g. "memory/2026-02-18.md")',
        },
        content: {
          type: 'string',
          description: 'Content to write or append',
        },
        mode: {
          type: 'string',
          enum: ['overwrite', 'append'],
          description: 'Write mode: "overwrite" replaces the file, "append" adds to it (default)',
        },
      },
      required: ['path', 'content'],
    },

    async handler(params, context): Promise<ToolResult> {
      const relPath = params['path'] as string;
      const content = (params['content'] as string) ?? '';
      const mode = (params['mode'] as 'overwrite' | 'append' | undefined) ?? 'append';

      const absPath = safePath(relPath, context.workspaceDir);
      if (absPath === null) {
        return { status: 'error', error: `Invalid path: '${relPath}'` };
      }

      const dir = path.dirname(absPath);
      fs.mkdirSync(dir, { recursive: true });

      if (mode === 'overwrite') {
        fs.writeFileSync(absPath, content, 'utf-8');
      } else {
        if (fs.existsSync(absPath)) {
          const existing = fs.readFileSync(absPath, 'utf-8');
          const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
          fs.appendFileSync(absPath, separator + content, 'utf-8');
        } else {
          fs.writeFileSync(absPath, content, 'utf-8');
        }
      }

      const bytes = Buffer.byteLength(content, 'utf-8');

      // DISABLED: ONNX embedding worker leaks ~680MB per reindex call
      // indexer.reindex(relPath).catch((err) => {
      //   console.warn(`[memory] reindex failed for '${relPath}':`, String(err));
      // });

      return {
        status: 'success',
        data: {
          written: true,
          path: relPath,
          bytes,
        },
      };
    },
  };
}
