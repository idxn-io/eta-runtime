/**
 * src/tools/__tests__/image.test.ts
 *
 * Tests for the image analysis tool.
 *
 * Coverage:
 *  ✓ Returns error when neither path nor url is provided
 *  ✓ Returns error when local file is not found
 *  ✓ Returns error when image is too large (> 10MB)
 *  ✓ Reads local image and returns model analysis
 *  ✓ Fetches remote image URL and returns model analysis
 *  ✓ Returns error on HTTP failure for URL
 *  ✓ Returns error on network failure for URL
 *  ✓ Infers correct MIME type from file extension
 *  ✓ Uses custom prompt if provided
 *  ✓ Falls back to default prompt if none provided
 *  ✓ Returns error when model inference fails
 *  ✓ Resolves relative file path against workspaceDir
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createImageTool } from '../core/image.js';
import { ModelRouter } from '../../providers/model-router.js';
import { EventBus } from '../../core/event-bus.js';
import type { ToolContext } from '../types.js';

// ─── Test Helpers ─────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eta-image-test-'));
}

function makeMockRouter(response = 'This is a test image.'): ModelRouter {
  const router = new ModelRouter();
  vi.spyOn(router, 'route').mockResolvedValue({
    content: response,
    model: 'test-model',
    toolCalls: undefined,
    usage: { inputTokens: 100, outputTokens: 50 },
    stopReason: 'end',
  });
  return router;
}

function makeContext(workspaceDir: string): ToolContext {
  return {
    sessionKey: 'test:session:1',
    workspaceDir,
    bus: new EventBus(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('createImageTool', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // ── Validation ─────────────────────────────────────────────────────────────

  it('returns error when neither path nor url is provided', async () => {
    const router = makeMockRouter();
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    const result = await tool.handler({}, context);

    expect(result.status).toBe('error');
    expect(result.error).toContain('requires either "path"');
  });

  // ── Local File ─────────────────────────────────────────────────────────────

  it('returns error when local file is not found', async () => {
    const router = makeMockRouter();
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    const result = await tool.handler({ path: '/nonexistent/image.jpg' }, context);

    expect(result.status).toBe('error');
    expect(result.error).toContain('not found');
  });

  it('reads local image file and returns model analysis', async () => {
    // Create a small fake image file (not real JPEG, but good enough for test)
    const imagePath = path.join(tmpDir, 'test.jpg');
    const fakeImageData = Buffer.from('fake-image-data');
    fs.writeFileSync(imagePath, fakeImageData);

    const router = makeMockRouter('A test image with no real content.');
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    const result = await tool.handler({ path: imagePath }, context);

    expect(result.status).toBe('success');
    expect(result.data).toBe('A test image with no real content.');

    // Verify router.route was called with image content parts
    expect(router.route).toHaveBeenCalledOnce();
    const callArgs = (router.route as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(callArgs.messages).toHaveLength(1);
    expect(callArgs.messages[0].role).toBe('user');
    const parts = callArgs.messages[0].content;
    expect(Array.isArray(parts)).toBe(true);
    expect(parts).toHaveLength(2);
    expect(parts[0].type).toBe('text');
    expect(parts[1].type).toBe('image');
    expect(parts[1].mimeType).toBe('image/jpeg');
    expect(parts[1].imageBase64).toBe(fakeImageData.toString('base64'));
  });

  it('uses custom prompt when provided', async () => {
    const imagePath = path.join(tmpDir, 'test.png');
    fs.writeFileSync(imagePath, Buffer.from('fake-png'));

    const router = makeMockRouter('It is a chart.');
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    await tool.handler({ path: imagePath, prompt: 'What kind of chart is this?' }, context);

    const callArgs = (router.route as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const parts = callArgs.messages[0].content;
    expect(parts[0].text).toBe('What kind of chart is this?');
  });

  it('uses default prompt when none is provided', async () => {
    const imagePath = path.join(tmpDir, 'test.png');
    fs.writeFileSync(imagePath, Buffer.from('fake-png'));

    const router = makeMockRouter('A placeholder image.');
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    await tool.handler({ path: imagePath }, context);

    const callArgs = (router.route as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const parts = callArgs.messages[0].content;
    expect(parts[0].text).toContain('Describe this image');
  });

  it('resolves relative path against workspaceDir', async () => {
    const imagePath = path.join(tmpDir, 'relative.jpg');
    fs.writeFileSync(imagePath, Buffer.from('fake-jpg'));

    const router = makeMockRouter('Found it.');
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    // Pass only the filename (relative to workspaceDir)
    const result = await tool.handler({ path: 'relative.jpg' }, context);

    expect(result.status).toBe('success');
  });

  it('returns error for image exceeding 10MB', async () => {
    const imagePath = path.join(tmpDir, 'huge.jpg');
    // Write > 10MB of data
    const bigBuffer = Buffer.alloc(11 * 1024 * 1024, 0);
    fs.writeFileSync(imagePath, bigBuffer);

    const router = makeMockRouter();
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    const result = await tool.handler({ path: imagePath }, context);

    expect(result.status).toBe('error');
    expect(result.error).toContain('too large');
  });

  it('infers PNG MIME type from .png extension', async () => {
    const imagePath = path.join(tmpDir, 'test.png');
    fs.writeFileSync(imagePath, Buffer.from('fake-png-data'));

    const router = makeMockRouter();
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    await tool.handler({ path: imagePath }, context);

    const callArgs = (router.route as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const parts = callArgs.messages[0].content;
    expect(parts[1].mimeType).toBe('image/png');
  });

  it('infers WebP MIME type from .webp extension', async () => {
    const imagePath = path.join(tmpDir, 'test.webp');
    fs.writeFileSync(imagePath, Buffer.from('fake-webp-data'));

    const router = makeMockRouter();
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    await tool.handler({ path: imagePath }, context);

    const callArgs = (router.route as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const parts = callArgs.messages[0].content;
    expect(parts[1].mimeType).toBe('image/webp');
  });

  // ── Remote URL ─────────────────────────────────────────────────────────────

  it('fetches remote URL and returns model analysis', async () => {
    const fakeImageData = Buffer.from('fake-remote-image');

    // Mock global fetch
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: () => Promise.resolve(fakeImageData.buffer.slice(
        fakeImageData.byteOffset,
        fakeImageData.byteOffset + fakeImageData.byteLength,
      )),
    });
    vi.stubGlobal('fetch', mockFetch);

    const router = makeMockRouter('A remote image.');
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    const result = await tool.handler({ url: 'https://example.com/image.jpg' }, context);

    expect(result.status).toBe('success');
    expect(result.data).toBe('A remote image.');
    expect(mockFetch).toHaveBeenCalledWith('https://example.com/image.jpg');
  });

  it('returns error on HTTP failure for URL', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      headers: { get: () => null },
    });
    vi.stubGlobal('fetch', mockFetch);

    const router = makeMockRouter();
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    const result = await tool.handler({ url: 'https://example.com/missing.jpg' }, context);

    expect(result.status).toBe('error');
    expect(result.error).toContain('HTTP 404');
  });

  it('returns error on network failure for URL', async () => {
    const mockFetch = vi.fn().mockRejectedValue(new Error('Network unreachable'));
    vi.stubGlobal('fetch', mockFetch);

    const router = makeMockRouter();
    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    const result = await tool.handler({ url: 'https://example.com/image.jpg' }, context);

    expect(result.status).toBe('error');
    expect(result.error).toContain('Failed to fetch');
  });

  // ── Model Inference Failures ───────────────────────────────────────────────

  it('returns error when model inference fails', async () => {
    const imagePath = path.join(tmpDir, 'test.jpg');
    fs.writeFileSync(imagePath, Buffer.from('fake-image'));

    const router = new ModelRouter();
    vi.spyOn(router, 'route').mockRejectedValue(new Error('Model unavailable'));

    const tool = createImageTool(router, 'test-model');
    const context = makeContext(tmpDir);

    const result = await tool.handler({ path: imagePath }, context);

    expect(result.status).toBe('error');
    expect(result.error).toContain('Image analysis failed');
  });
});
