/**
 * src/tools/core/files.ts
 *
 * File I/O tools: `read`, `write`, `edit`.
 *
 * read:  Read text files with optional offset/limit (line-based).
 *        Images returned as base64 with MIME type.
 *
 * write: Write content to a path, creating parent directories automatically.
 *        FIX from OpenClaw: empty string content is valid — write empty files.
 *
 * edit:  Find-and-replace within a file. Requires exact match of oldText
 *        (including whitespace). Fails explicitly when the text is not found.
 *
 * Relative paths are resolved against context.workspaceDir.
 */

import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from 'fs';
import { resolve, dirname, extname } from 'path';
import type { ToolDefinition, ToolResult } from '../types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg']);
const MAX_DEFAULT_LINES = 2000;
const MAX_DEFAULT_BYTES = 50 * 1024; // 50KB

function resolvePath(p: string, workspaceDir: string): string {
  return resolve(workspaceDir, p);
}

// ─── read tool ────────────────────────────────────────────────────────────────

export const readTool: ToolDefinition = {
  name: 'read',
  description:
    'Read a file and return its contents. Text files are returned as a string, ' +
    'optionally sliced by offset (1-indexed line) and limit (number of lines). ' +
    'Image files (.jpg, .png, .gif, .webp) are returned as base64 with MIME type.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File path (relative to workspace or absolute)',
      },
      offset: {
        type: 'number',
        description: 'Line number to start reading from (1-indexed)',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of lines to return',
      },
    },
    required: ['path'],
  },

  async handler(params, context): Promise<ToolResult> {
    const rawPath = params['path'] as string;
    const offset = (params['offset'] as number | undefined) ?? 1;
    const limit = (params['limit'] as number | undefined) ?? MAX_DEFAULT_LINES;

    const filePath = resolvePath(rawPath, context.workspaceDir);

    if (!existsSync(filePath)) {
      return { status: 'error', error: `File not found: ${filePath}` };
    }

    const ext = extname(filePath).toLowerCase();

    if (IMAGE_EXTS.has(ext)) {
      // Return image as base64
      const buffer = readFileSync(filePath);
      const mimeMap: Record<string, string> = {
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.bmp': 'image/bmp',
        '.svg': 'image/svg+xml',
      };
      const mimeType = mimeMap[ext] ?? 'application/octet-stream';
      return {
        status: 'success',
        data: {
          type: 'image',
          mimeType,
          base64: buffer.toString('base64'),
          path: filePath,
        },
      };
    }

    // Text file
    const raw = readFileSync(filePath, 'utf8');
    const lines = raw.split('\n');
    const totalLines = lines.length;

    // Apply byte limit as a safety check — slice at byte boundary, then re-line
    const byteSlice = raw.slice(0, MAX_DEFAULT_BYTES);
    const byteSliceLines = byteSlice.split('\n');

    // Use the more restrictive of byte limit and line limit
    const startIdx = Math.max(0, offset - 1); // offset is 1-indexed
    const endIdx = Math.min(
      startIdx + limit,
      startIdx + byteSliceLines.length,
      totalLines,
    );

    const selected = lines.slice(startIdx, endIdx).join('\n');

    return {
      status: 'success',
      data: {
        content: selected,
        totalLines,
        returnedLines: endIdx - startIdx,
        truncated: endIdx < totalLines,
        path: filePath,
      },
    };
  },
};

// ─── write tool ───────────────────────────────────────────────────────────────

export const writeTool: ToolDefinition = {
  name: 'write',
  description:
    'Write content to a file. Creates the file and all parent directories if needed. ' +
    'Overwrites existing content. Empty content is valid — writes an empty file.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File path (relative to workspace or absolute)',
      },
      content: {
        type: 'string',
        description: 'Content to write (may be empty string)',
      },
    },
    required: ['path', 'content'],
  },

  async handler(params, context): Promise<ToolResult> {
    const rawPath = params['path'] as string;
    // IMPORTANT: Use nullish coalescing to allow empty string — OpenClaw bug fix.
    // `params['content'] || ''` would fail on empty string; `?? ''` is correct.
    const content = (params['content'] as string) ?? '';

    const filePath = resolvePath(rawPath, context.workspaceDir);
    const dir = dirname(filePath);

    mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, content, 'utf8');

    return {
      status: 'success',
      data: {
        path: filePath,
        bytesWritten: Buffer.byteLength(content, 'utf8'),
      },
    };
  },
};

// ─── edit tool ────────────────────────────────────────────────────────────────

export const editTool: ToolDefinition = {
  name: 'edit',
  description:
    'Find and replace exact text in a file. oldText must match exactly (including ' +
    'all whitespace and newlines). Returns an error if the text is not found. ' +
    'Use read first to confirm exact content before editing.',
  parameters: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File path (relative to workspace or absolute)',
      },
      oldText: {
        type: 'string',
        description: 'Exact text to find (must match including whitespace)',
      },
      newText: {
        type: 'string',
        description: 'Replacement text',
      },
    },
    required: ['path', 'oldText', 'newText'],
  },

  async handler(params, context): Promise<ToolResult> {
    const rawPath = params['path'] as string;
    const oldText = params['oldText'] as string;
    const newText = (params['newText'] as string) ?? '';

    const filePath = resolvePath(rawPath, context.workspaceDir);

    if (!existsSync(filePath)) {
      return { status: 'error', error: `File not found: ${filePath}` };
    }

    const content = readFileSync(filePath, 'utf8');

    if (!content.includes(oldText)) {
      return {
        status: 'error',
        error: `Text not found in '${filePath}': the oldText must match exactly (including whitespace)`,
      };
    }

    // Replace first occurrence only — matches OpenClaw's edit tool semantics
    const updated = content.replace(oldText, newText);
    writeFileSync(filePath, updated, 'utf8');

    return { status: 'success', data: { path: filePath } };
  },
};
