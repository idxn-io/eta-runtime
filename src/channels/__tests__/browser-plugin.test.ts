/**
 * src/channels/__tests__/browser-plugin.test.ts
 *
 * Tests for the browser channel plugin.
 *
 * Coverage matrix:
 *  ✓ Plugin starts and stops cleanly
 *  ✓ WebSocket connection accepted with valid token
 *  ✓ WebSocket connection rejected without token (empty token)
 *  ✓ WebSocket connection rejected with wrong token
 *  ✓ Client message → MessageReceivedEvent emitted on bus
 *  ✓ MessageSendEvent → forwarded to connected clients
 *  ✓ MessageSendEvent targeted at another channel → NOT forwarded
 *  ✓ Multiple clients receive same message
 *  ✓ Disconnected client doesn't break broadcast to others
 *  ✓ InferenceChunkEvent → chunk forwarded to clients
 *  ✓ Health endpoint returns connection count
 *  ✓ capabilities() returns expected values
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import { WebSocket } from 'ws';
import { EventBus } from '../../core/event-bus.js';
import {
  MessageReceivedEvent,
  MessageSendEvent,
  InferenceChunkEvent,
} from '../../core/event-types.js';
import { BrowserChannelPlugin } from '../browser/plugin.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const TEST_TOKEN = 'test-secret-token';
// Pick a high port to avoid conflicts
let testPort = 19870;

/** Allocate a unique port for each test to allow parallel-ish execution */
function nextPort(): number {
  return testPort++;
}

/** Wait for a WebSocket to reach OPEN state */
function wsOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
}

/** Collect the next N messages from a WebSocket as parsed JSON */
function collectMessages(ws: WebSocket, n: number): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const collected: unknown[] = [];
    const onMsg = (raw: Buffer | string) => {
      try {
        collected.push(JSON.parse(raw.toString()));
      } catch {
        // ignore non-JSON
      }
      if (collected.length >= n) {
        ws.off('message', onMsg);
        ws.off('error', onEr);
        resolve(collected);
      }
    };
    const onEr = (err: Error) => {
      ws.off('message', onMsg);
      reject(err);
    };
    ws.on('message', onMsg);
    ws.once('error', onEr);
  });
}

/** Send first auth message and wait for auth response */
async function authenticateWs(ws: WebSocket, token: string): Promise<unknown> {
  const msgPromise = collectMessages(ws, 1);
  ws.send(JSON.stringify({ type: 'message', content: '', token }));
  const [authResponse] = await msgPromise;
  return authResponse;
}

/** Connect a WS, authenticate, and return the socket */
async function connectAndAuth(port: number, token: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await wsOpen(ws);
  await authenticateWs(ws, token);
  return ws;
}

/** Perform an HTTP GET and return { status, body } */
function httpGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', (chunk: string) => (data += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    }).on('error', reject);
  });
}

// ─── Test Setup ───────────────────────────────────────────────────────────────

let plugin: BrowserChannelPlugin;
let bus: EventBus;
let port: number;

// Use a temporary static dir so we don't need the built files
const staticDir = '/tmp';

beforeEach(async () => {
  port = nextPort();
  bus = new EventBus();
  plugin = new BrowserChannelPlugin(
    { token: TEST_TOKEN, port },
    { staticDir },
  );
  await plugin.start(bus);
});

afterEach(async () => {
  await plugin.stop();
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('BrowserChannelPlugin', () => {
  // ── Lifecycle ──────────────────────────────────────────────────────────────

  it('starts and stops cleanly', async () => {
    // If we got here without throwing, start() succeeded.
    // stop() is called in afterEach — just assert no error was thrown.
    expect(plugin.id).toBe('browser');
  });

  it('stop() is idempotent (double-stop does not throw)', async () => {
    await plugin.stop();    // first stop (also called by afterEach — that's fine)
    await plugin.stop();    // second stop — must not throw
  });

  // ── Capabilities ───────────────────────────────────────────────────────────

  it('returns expected capabilities', () => {
    const caps = plugin.capabilities();
    expect(caps.reactions).toBe(false);
    expect(caps.inlineButtons).toBe(false);
    expect(caps.streaming).toBe(true);
    expect(caps.mediaTypes).toEqual([]);
    expect(caps.formatting).toBe('markdown');
  });

  // ── Auth ───────────────────────────────────────────────────────────────────

  it('accepts a WebSocket connection with a valid token', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await wsOpen(ws);
    const response = await authenticateWs(ws, TEST_TOKEN);
    expect(response).toEqual({ type: 'auth', status: 'ok' });
    ws.close();
  });

  it('rejects a connection with no token (empty string)', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await wsOpen(ws);
    const response = await authenticateWs(ws, '');
    expect(response).toEqual({ type: 'auth', status: 'denied' });
    // Server closes the socket after denial
    await new Promise<void>((res) => ws.once('close', res));
    ws.close();
  });

  it('rejects a connection with a wrong token', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await wsOpen(ws);
    const response = await authenticateWs(ws, 'wrong-token');
    expect(response).toEqual({ type: 'auth', status: 'denied' });
    await new Promise<void>((res) => ws.once('close', res));
    ws.close();
  });

  // ── Inbound messages (client → bus) ────────────────────────────────────────

  it('emits MessageReceivedEvent on the bus when a client sends a message', async () => {
    const received = vi.fn();
    bus.subscribe(MessageReceivedEvent, received);

    const ws = await connectAndAuth(port, TEST_TOKEN);

    ws.send(JSON.stringify({ type: 'message', content: 'hello world' }));

    // Give the async emit a tick to propagate
    await new Promise((res) => setTimeout(res, 30));

    expect(received).toHaveBeenCalledOnce();
    const event: MessageReceivedEvent = received.mock.calls[0][0];
    expect(event.channel).toBe('browser');
    expect(event.content).toBe('hello world');

    ws.close();
  });

  it('does NOT emit MessageReceivedEvent for an auth-only message with empty content', async () => {
    const received = vi.fn();
    bus.subscribe(MessageReceivedEvent, received);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await wsOpen(ws);
    // Auth message with empty content should only trigger auth, not bus emit
    ws.send(JSON.stringify({ type: 'message', content: '', token: TEST_TOKEN }));

    await new Promise((res) => setTimeout(res, 30));

    expect(received).not.toHaveBeenCalled();
    ws.close();
  });

  // ── Outbound messages (bus → client) ───────────────────────────────────────

  it('forwards MessageSendEvent (channel=browser) to connected clients', async () => {
    const ws = await connectAndAuth(port, TEST_TOKEN);

    const msgPromise = collectMessages(ws, 1);

    await bus.emit(
      new MessageSendEvent('browser', 'browser-user', 'hello from agent', undefined, undefined, 'test'),
    );

    const [msg] = await msgPromise;
    expect(msg).toEqual({ type: 'message', content: 'hello from agent', final: true });

    ws.close();
  });

  it('does NOT forward MessageSendEvent targeted at another channel', async () => {
    const ws = await connectAndAuth(port, TEST_TOKEN);

    const received = vi.fn();
    ws.on('message', received);

    await bus.emit(
      new MessageSendEvent('telegram', 'some-user', 'not for browser', undefined, undefined, 'test'),
    );

    await new Promise((res) => setTimeout(res, 30));

    // No extra message beyond the initial auth response
    expect(received).not.toHaveBeenCalled();

    ws.close();
  });

  // ── Multiple clients ────────────────────────────────────────────────────────

  it('broadcasts to multiple connected clients', async () => {
    const ws1 = await connectAndAuth(port, TEST_TOKEN);
    const ws2 = await connectAndAuth(port, TEST_TOKEN);

    const p1 = collectMessages(ws1, 1);
    const p2 = collectMessages(ws2, 1);

    await bus.emit(
      new MessageSendEvent('browser', 'browser-user', 'broadcast!', undefined, undefined, 'test'),
    );

    const [[msg1], [msg2]] = await Promise.all([p1, p2]);

    expect(msg1).toEqual({ type: 'message', content: 'broadcast!', final: true });
    expect(msg2).toEqual({ type: 'message', content: 'broadcast!', final: true });

    ws1.close();
    ws2.close();
  });

  it('a disconnected client does not break broadcast to others', async () => {
    const ws1 = await connectAndAuth(port, TEST_TOKEN);
    const ws2 = await connectAndAuth(port, TEST_TOKEN);

    // Abruptly terminate ws1
    ws1.terminate();
    await new Promise((res) => setTimeout(res, 30));

    const p2 = collectMessages(ws2, 1);

    await bus.emit(
      new MessageSendEvent('browser', 'browser-user', 'still works', undefined, undefined, 'test'),
    );

    const [msg] = await p2;
    expect(msg).toEqual({ type: 'message', content: 'still works', final: true });

    ws2.close();
  });

  // ── Streaming ──────────────────────────────────────────────────────────────

  it('forwards InferenceChunkEvent as chunk messages to clients', async () => {
    const ws = await connectAndAuth(port, TEST_TOKEN);

    const p = collectMessages(ws, 2);

    await bus.emit(new InferenceChunkEvent('main:browser:test-user', 'Hello', 'test'));
    await bus.emit(new InferenceChunkEvent('main:browser:test-user', ' world', 'test'));

    const msgs = await p;
    expect(msgs[0]).toEqual({ type: 'chunk', delta: 'Hello' });
    expect(msgs[1]).toEqual({ type: 'chunk', delta: ' world' });

    ws.close();
  });

  // ── Health endpoint ────────────────────────────────────────────────────────

  it('GET /health returns status ok and connection count (0 when no clients)', async () => {
    const { status, body } = await httpGet(`http://127.0.0.1:${port}/health`);
    expect(status).toBe(200);
    const json = JSON.parse(body);
    expect(json.status).toBe('ok');
    expect(json.connections).toBe(0);
  });

  it('GET /health reports correct connection count after clients connect', async () => {
    const ws1 = await connectAndAuth(port, TEST_TOKEN);
    const ws2 = await connectAndAuth(port, TEST_TOKEN);

    const { body } = await httpGet(`http://127.0.0.1:${port}/health`);
    const json = JSON.parse(body);
    expect(json.connections).toBe(2);

    ws1.close();
    ws2.close();
  });
});
