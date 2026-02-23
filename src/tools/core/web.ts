/**
 * src/tools/core/web.ts
 *
 * Web tools: `web_search`, `web_fetch`, and `web_read`.
 *
 * web_search: Calls the Brave Search API. API key read from BRAVE_API_KEY env var.
 *             Returns structured results: [{ title, url, snippet }].
 *
 * web_fetch:  HTTP GET a URL, extract readable text content.
 *             Content is buffered — returns { fetchId, totalLength, title, url }.
 *             Use web_read to retrieve content in chunks.
 *
 * web_read:   Read buffered content from a web_fetch. Supports offset/limit
 *             for pagination, negative offsets for reading from end.
 */

import type { ToolDefinition, ToolResult } from '../types.js';

const BRAVE_API_URL = 'https://api.search.brave.com/res/v1/web/search';
const DEFAULT_MAX_CHARS = 50_000;
const DEFAULT_SEARCH_COUNT = 5;
const DEFAULT_READ_LIMIT = 4096;

// ─── Fetch buffer registry ────────────────────────────────────────────────────

export interface FetchBuffer {
  fetchId: string;
  url: string;
  title?: string;
  contentType: string;
  content: string;
  fetchedAt: number;
}

/** Module-level registry of buffered fetches. Keyed by fetchId. */
const fetchBuffers = new Map<string, FetchBuffer>();

/** Auto-incrementing counter for fetchId generation */
let fetchCounter = 0;

/** Clean up old buffers (older than 30 minutes) */
function cleanupOldBuffers(): void {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, buf] of fetchBuffers) {
    if (buf.fetchedAt < cutoff) {
      fetchBuffers.delete(id);
    }
  }
}

// ─── web_search tool ──────────────────────────────────────────────────────────

export const webSearchTool: ToolDefinition = {
  name: 'web_search',
  description:
    'Search the web using Brave Search. Returns an array of results with title, url, and snippet.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search query',
      },
      count: {
        type: 'number',
        description: `Number of results to return (default ${DEFAULT_SEARCH_COUNT}, max 20)`,
      },
    },
    required: ['query'],
  },

  async handler(params): Promise<ToolResult> {
    const query = params['query'] as string;
    const count = Math.min((params['count'] as number | undefined) ?? DEFAULT_SEARCH_COUNT, 20);

    const apiKey = process.env['BRAVE_API_KEY'];
    if (!apiKey) {
      return {
        status: 'error',
        error: 'BRAVE_API_KEY environment variable is not set',
      };
    }

    const url = `${BRAVE_API_URL}?q=${encodeURIComponent(query)}&count=${count}`;

    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'gzip',
          'X-Subscription-Token': apiKey,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: 'error', error: `Network error calling Brave Search: ${msg}` };
    }

    if (!response.ok) {
      return {
        status: 'error',
        error: `Brave Search API error: ${response.status} ${response.statusText}`,
      };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { status: 'error', error: 'Failed to parse Brave Search response as JSON' };
    }

    const results = extractBraveResults(body);
    return { status: 'success', data: { results } };
  },
};

/** Extract result objects from Brave Search response JSON */
function extractBraveResults(
  body: unknown,
): Array<{ title: string; url: string; snippet: string }> {
  if (
    typeof body !== 'object' ||
    body === null ||
    !('web' in body) ||
    typeof (body as Record<string, unknown>)['web'] !== 'object'
  ) {
    return [];
  }

  const web = (body as Record<string, unknown>)['web'] as Record<string, unknown>;
  const results = web['results'];
  if (!Array.isArray(results)) return [];

  return results
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
    .map((r) => ({
      title: String(r['title'] ?? ''),
      url: String(r['url'] ?? ''),
      snippet: String(r['description'] ?? ''),
    }));
}

// ─── web_fetch tool ───────────────────────────────────────────────────────────

export const webFetchTool: ToolDefinition = {
  name: 'web_fetch',
  description:
    'Fetch a URL and return its readable text content. ' +
    'HTML is stripped to plain text. Binary content is rejected. ' +
    'Content is buffered — use web_read(fetchId) to retrieve in chunks.',
  parameters: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'HTTP/HTTPS URL to fetch',
      },
      maxChars: {
        type: 'number',
        description: `Maximum characters to buffer (default ${DEFAULT_MAX_CHARS})`,
      },
    },
    required: ['url'],
  },

  async handler(params): Promise<ToolResult> {
    const url = params['url'] as string;
    const maxChars = (params['maxChars'] as number | undefined) ?? DEFAULT_MAX_CHARS;

    // Clean up old buffers periodically
    cleanupOldBuffers();

    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; Eta/1.0)',
          Accept: 'text/html,application/xhtml+xml,text/plain,*/*',
        },
        redirect: 'follow',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: 'error', error: `Network error fetching '${url}': ${msg}` };
    }

    if (!response.ok) {
      return {
        status: 'error',
        error: `HTTP ${response.status} ${response.statusText} from '${url}'`,
      };
    }

    const contentType = response.headers.get('content-type') ?? '';

    // Reject binary content
    if (
      contentType.startsWith('image/') ||
      contentType.startsWith('video/') ||
      contentType.startsWith('audio/') ||
      contentType === 'application/octet-stream'
    ) {
      return {
        status: 'error',
        error: `Binary content-type '${contentType}' from '${url}' — not fetchable as text`,
      };
    }

    const rawText = await response.text();

    let title: string | undefined;
    let content: string;

    if (contentType.includes('html')) {
      const extracted = await extractHtmlContent(rawText);
      title = extracted.title;
      content = extracted.text;
    } else {
      content = rawText;
    }

    if (content.length > maxChars) {
      content = content.slice(0, maxChars) + '\n\n[truncated at ' + maxChars + ' chars]';
    }

    // Buffer the content
    const fetchId = `fetch-${++fetchCounter}`;
    const buffer: FetchBuffer = {
      fetchId,
      url,
      title,
      contentType,
      content,
      fetchedAt: Date.now(),
    };
    fetchBuffers.set(fetchId, buffer);

    return {
      status: 'success',
      data: {
        fetchId,
        url,
        title,
        contentType,
        totalLength: content.length,
        // Include a preview (first chunk) so the model has immediate context
        preview: content.slice(0, DEFAULT_READ_LIMIT),
        hasMore: content.length > DEFAULT_READ_LIMIT,
      },
    };
  },
};

// ─── web_read tool ────────────────────────────────────────────────────────────

export const webReadTool: ToolDefinition = {
  name: 'web_read',
  description:
    'Read buffered content from a previous web_fetch. Returns content from the given offset, ' +
    'plus the new offset for subsequent reads. Supports negative offsets to read from the end.',
  parameters: {
    type: 'object',
    properties: {
      fetchId: {
        type: 'string',
        description: 'Fetch ID returned by web_fetch',
      },
      offset: {
        type: 'number',
        description: 'Character offset to read from (default 0). Negative values read from the end (e.g. -1000 = last 1000 chars).',
      },
      limit: {
        type: 'number',
        description: `Maximum characters to return (default ${DEFAULT_READ_LIMIT})`,
      },
    },
    required: ['fetchId'],
  },

  async handler(params): Promise<ToolResult> {
    const fetchId = params['fetchId'] as string;
    const rawOffset = (params['offset'] as number | undefined) ?? 0;
    const limit = (params['limit'] as number | undefined) ?? DEFAULT_READ_LIMIT;

    const buffer = fetchBuffers.get(fetchId);
    if (!buffer) {
      return {
        status: 'error',
        error: `No buffered fetch '${fetchId}'. Buffers expire after 30 minutes. Use web_fetch to fetch again.`,
      };
    }

    // Negative offset = N characters from end
    const offset = rawOffset < 0
      ? Math.max(0, buffer.content.length + rawOffset)
      : rawOffset;

    const content = buffer.content.slice(offset, offset + limit);
    const newOffset = offset + content.length;
    const hasMore = newOffset < buffer.content.length;

    return {
      status: 'success',
      data: {
        fetchId,
        url: buffer.url,
        title: buffer.title,
        content,
        offset: newOffset,
        hasMore,
        totalLength: buffer.content.length,
      },
    };
  },
};

// ─── HTML Extraction (linkedom + simple readability) ──────────────────────────

/**
 * Extract readable text from HTML using linkedom.
 *
 * Strategy (simple readability):
 *   1. Parse with linkedom's parseHTML
 *   2. Remove script, style, nav, footer, aside elements
 *   3. Extract <title> text
 *   4. Get innerText of <main> or <article> if present, else <body>
 *   5. Collapse whitespace
 */
async function extractHtmlContent(html: string): Promise<{ title?: string; text: string }> {
  // Dynamic import — linkedom is an optional dependency (still required via npm install)
  let parseHTML: (html: string) => { document: Document };
  try {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const mod = await import('linkedom');
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment
    parseHTML = (mod as { parseHTML: typeof parseHTML }).parseHTML;
  } catch {
    // linkedom not available — fall back to plain text
    return { text: stripHtmlNaive(html) };
  }

  const { document } = parseHTML(html);

  // Extract title
  const titleEl = document.querySelector('title');
  const title = titleEl?.textContent?.trim() || undefined;

  // Remove noise elements
  const noiseSelectors = ['script', 'style', 'nav', 'footer', 'aside', 'header', 'noscript', 'iframe'];
  for (const sel of noiseSelectors) {
    for (const el of [...document.querySelectorAll(sel)]) {
      el.remove();
    }
  }

  // Prefer <main> or <article>, fall back to <body>
  const container =
    document.querySelector('main') ??
    document.querySelector('article') ??
    document.querySelector('body') ??
    document.documentElement;

  const rawText = container?.textContent ?? '';

  // Collapse whitespace: multiple spaces → one space, 3+ newlines → 2 newlines
  const collapsed = rawText
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, text: collapsed };
}

/**
 * Naive HTML tag stripper — fallback when linkedom is unavailable.
 * Not safe against all edge cases but good enough for plain text extraction.
 */
function stripHtmlNaive(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
