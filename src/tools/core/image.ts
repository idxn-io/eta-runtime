/**
 * src/tools/core/image.ts
 *
 * image tool — analyze images from local file paths or URLs.
 *
 * The agent calls this tool when it wants to inspect an image that wasn't
 * delivered as a media attachment (e.g. a file on disk, or an image URL
 * found during a task). For images delivered in the current message,
 * they are already threaded through the inference pipeline automatically
 * by AgentRuntime.buildUserContent().
 *
 * Architecture:
 *   The tool receives a ModelRouter reference at registration time via
 *   createImageTool(). At call time it builds a one-shot inference request
 *   with the image as a ContentPart and returns the model's text response.
 *   This keeps tools/ independent of channels/ and matches the closure
 *   pattern used by createMessageTool().
 *
 * Constraints (from M13 spec):
 *   - No new dependencies (uses native fetch + Node.js fs)
 *   - Maximum image size: 10MB
 *   - Image data stays as base64 in memory — no temp files written
 *   - Requires either `path` or `url` param (not both required)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolDefinition, ToolResult, ToolContext } from '../types.js';
import type { ModelRouter } from '../../providers/index.js';
import type { ContentPart } from '../../core/index.js';

/** 10 MB hard limit on image data */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create the image tool with a bound ModelRouter.
 *
 * @param router  ModelRouter used for the one-shot vision inference call.
 * @param model   Default model to use for image analysis.
 *                Should be a vision-capable model (e.g. claude-3-5-sonnet).
 *                Falls back to whatever the router resolves if not specified.
 */
export function createImageTool(router: ModelRouter, model: string): ToolDefinition {
  return {
    name: 'image',
    description:
      'Analyze an image from a local file path or URL. ' +
      'Returns the model\'s description or analysis of the image. ' +
      'Provide either a file `path` (relative to workspace or absolute) ' +
      'or an image `url` (HTTP/HTTPS). ' +
      'Optionally include a `prompt` to ask a specific question about the image.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Local file path to an image (relative to workspace or absolute)',
        },
        url: {
          type: 'string',
          description: 'HTTP/HTTPS URL of an image to analyze',
        },
        prompt: {
          type: 'string',
          description: 'What to analyze about the image (default: "Describe this image")',
        },
      },
      required: [],
    },

    async handler(params, context: ToolContext): Promise<ToolResult> {
      const filePath = params['path'] as string | undefined;
      const imageUrl = params['url'] as string | undefined;
      const prompt = (params['prompt'] as string | undefined) ?? 'Describe this image in detail.';

      // Require at least one of path or url
      if (!filePath && !imageUrl) {
        return {
          status: 'error',
          error: 'image tool requires either "path" (local file) or "url" (HTTP/HTTPS URL)',
        };
      }

      // ── Load image data ────────────────────────────────────────────────────

      let imageBase64: string;
      let mimeType: string;

      if (filePath) {
        // Local file: resolve relative to workspace, read sync
        const absPath = path.isAbsolute(filePath)
          ? filePath
          : path.resolve(context.workspaceDir, filePath);

        let buffer: Buffer;
        try {
          buffer = fs.readFileSync(absPath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            return { status: 'error', error: `Image file not found: ${absPath}` };
          }
          return { status: 'error', error: `Failed to read image file: ${String(err)}` };
        }

        if (buffer.length > MAX_IMAGE_BYTES) {
          return {
            status: 'error',
            error: `Image too large: ${buffer.length} bytes (max ${MAX_IMAGE_BYTES} bytes / 10 MB)`,
          };
        }

        imageBase64 = buffer.toString('base64');
        mimeType = inferMimeType(absPath);
      } else {
        // Remote URL: fetch and convert to base64
        let response: Response;
        try {
          response = await fetch(imageUrl!);
        } catch (err) {
          return { status: 'error', error: `Failed to fetch image URL: ${String(err)}` };
        }

        if (!response.ok) {
          return {
            status: 'error',
            error: `Failed to fetch image: HTTP ${response.status} ${response.statusText}`,
          };
        }

        const contentType = response.headers.get('content-type') ?? 'image/jpeg';
        mimeType = contentType.split(';')[0].trim();

        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        if (buffer.length > MAX_IMAGE_BYTES) {
          return {
            status: 'error',
            error: `Image too large: ${buffer.length} bytes (max ${MAX_IMAGE_BYTES} bytes / 10 MB)`,
          };
        }

        imageBase64 = buffer.toString('base64');
      }

      // ── Build one-shot inference request with image ───────────────────────

      const parts: ContentPart[] = [
        { type: 'text', text: prompt },
        { type: 'image', imageBase64, mimeType },
      ];

      try {
        const result = await router.route({
          model,
          messages: [{ role: 'user', content: parts }],
        });

        return {
          status: 'success',
          data: result.content,
        };
      } catch (err) {
        return {
          status: 'error',
          error: `Image analysis failed: ${String(err)}`,
        };
      }
    },
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Infer MIME type from file extension.
 * Falls back to 'image/jpeg' for unknown extensions.
 */
function inferMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
    '.tiff': 'image/tiff',
    '.tif': 'image/tiff',
  };
  return mimeMap[ext] ?? 'image/jpeg';
}
