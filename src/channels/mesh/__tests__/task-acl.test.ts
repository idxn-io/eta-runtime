/**
 * Per-peer task permissions (acceptTasksFrom / sendTasksTo).
 *
 * Unit tests for the policy helper, plus integration tests with a real hub
 * and two spokes on localhost covering allow, deny, and field-absent
 * (legacy) behavior at both the hub and the spoke.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventBus } from '../../../core/event-bus.js';
import { MeshHubPlugin } from '../hub.js';
import { MeshSpokePlugin } from '../spoke.js';
import { generateKeyPair } from '../crypto.js';
import { checkTaskRoute, listAllows, isTaskMessage } from '../acl.js';
import type { MeshHubConfig, MeshSpokeConfig, TrustedPeer } from '../types.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ─── Unit: policy helper ──────────────────────────────────────────────────────

describe('task ACL policy', () => {
  it('absent list allows everyone (legacy)', () => {
    expect(listAllows(undefined, 'anyone')).toBe(true);
  });

  it('empty list denies everyone', () => {
    expect(listAllows([], 'spiral')).toBe(false);
  });

  it('list allows only named peers, * allows all', () => {
    expect(listAllows(['helix'], 'helix')).toBe(true);
    expect(listAllows(['helix'], 'anna-agent')).toBe(false);
    expect(listAllows(['*'], 'anna-agent')).toBe(true);
  });

  it('malformed (non-array) list fails closed', () => {
    expect(listAllows('helix' as unknown as string[], 'helix')).toBe(false);
  });

  it('checkTaskRoute enforces both sender and target sides', () => {
    expect(checkTaskRoute('a', 'b', undefined, undefined).allowed).toBe(true);
    expect(checkTaskRoute('a', 'b', { sendTasksTo: [] }, undefined).allowed).toBe(false);
    expect(checkTaskRoute('a', 'b', undefined, { acceptTasksFrom: ['c'] }).allowed).toBe(false);
    expect(checkTaskRoute('a', 'b', { sendTasksTo: ['b'] }, { acceptTasksFrom: ['a'] }).allowed).toBe(true);
  });

  it('only work-causing messages are gated', () => {
    expect(isTaskMessage('task.request')).toBe(true);
    expect(isTaskMessage('inference.request')).toBe(true);
    expect(isTaskMessage('chat.relay')).toBe(false);
    expect(isTaskMessage('status')).toBe(false);
    expect(isTaskMessage('task.complete')).toBe(false);
  });
});

// ─── Integration: hub + spokes ────────────────────────────────────────────────

describe('mesh task ACL (hub + spokes)', () => {
  let tmpDir: string;
  let port: number;
  let hub: MeshHubPlugin | undefined;
  const spokes: MeshSpokePlugin[] = [];
  const keys = { a: generateKeyPair(), b: generateKeyPair() };

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'eta-mesh-acl-'));
    port = 21000 + Math.floor(Math.random() * 2000);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    for (const s of spokes.splice(0)) await s.stop().catch(() => {});
    if (hub) await hub.stop().catch(() => {});
    hub = undefined;
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function hubConfig(
    peers: { a?: Partial<TrustedPeer>; b?: Partial<TrustedPeer> },
    acceptTasksFrom?: string[],
  ): MeshHubConfig {
    return {
      type: 'mesh-hub',
      port,
      bindAddress: '127.0.0.1',
      keyPath: join(tmpDir, 'hub.key'),
      peerId: 'hub',
      trustedPeers: {
        'peer-a': { publicKey: keys.a.publicKeyBase64, ...peers.a },
        'peer-b': { publicKey: keys.b.publicKeyBase64, ...peers.b },
      },
      allowRegistration: false,
      acceptTasksFrom,
    };
  }

  async function startSpoke(
    name: 'a' | 'b',
    extra: Partial<MeshSpokeConfig> = {},
  ): Promise<{ spoke: MeshSpokePlugin; bus: EventBus; calls: string[] }> {
    const keyPath = join(tmpDir, `spoke-${name}.key`);
    writeFileSync(keyPath, keys[name].privateKeyPem, { mode: 0o600 });
    writeFileSync(keyPath + '.pub', keys[name].publicKeyPem);
    const spoke = new MeshSpokePlugin({
      type: 'mesh-spoke',
      hubUrl: `ws://127.0.0.1:${port}`,
      peerId: `peer-${name}`,
      keyPath,
      capabilities: [],
      reconnectIntervalMs: 500,
      ...extra,
    });
    const calls: string[] = [];
    spoke.setTaskHandler(async (taskType) => {
      calls.push(taskType);
      return { result: { ok: true, by: `peer-${name}` }, durationMs: 1 };
    });
    const bus = new EventBus();
    spokes.push(spoke);
    await spoke.start(bus);
    return { spoke, bus, calls };
  }

  const task = (to: string, taskId = `t-${Math.random().toString(36).slice(2, 8)}`) => ({
    to,
    type: 'task.request' as const,
    payload: { taskId, taskType: 'echo', description: 'acl test', params: {} },
  });

  // ── field absent: legacy behavior ──

  it('field absent: spoke→spoke and hub→spoke tasks still work', async () => {
    hub = new MeshHubPlugin(hubConfig({}));
    await hub.start(new EventBus());
    const a = await startSpoke('a');
    const b = await startSpoke('b');
    await sleep(300);

    const r1 = await a.spoke.request(task('peer-b'), 3000);
    expect(r1.type).toBe('task.complete');
    expect(b.calls).toEqual(['echo']);

    const r2 = await hub.request(task('peer-a'), 3000);
    expect(r2.type).toBe('task.complete');
    expect(a.calls).toEqual(['echo']);
  });

  // ── hub relay: allow / deny via target's acceptTasksFrom ──

  it('hub relays task when target acceptTasksFrom lists the sender', async () => {
    hub = new MeshHubPlugin(hubConfig({ b: { acceptTasksFrom: ['peer-a'] } }));
    await hub.start(new EventBus());
    const a = await startSpoke('a');
    const b = await startSpoke('b');
    await sleep(300);

    const r = await a.spoke.request(task('peer-b'), 3000);
    expect(r.type).toBe('task.complete');
    expect(b.calls).toEqual(['echo']);
  });

  it('hub rejects task when target acceptTasksFrom omits the sender, with task.failed reply', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    hub = new MeshHubPlugin(hubConfig({ b: { acceptTasksFrom: [] } }));
    await hub.start(new EventBus());
    const a = await startSpoke('a');
    const b = await startSpoke('b');
    await sleep(300);

    const r = await a.spoke.request(task('peer-b', 'deny-1'), 3000);
    expect(r.type).toBe('task.failed');
    expect(r.payload).toMatchObject({ taskId: 'deny-1', rejected: true });
    expect(String(r.payload.error)).toContain('does not accept tasks');
    expect(b.calls).toEqual([]);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('REJECTED task.request peer-a → peer-b'))).toBe(true);
  });

  it('hub still relays chat/status to a peer that accepts no tasks', async () => {
    hub = new MeshHubPlugin(hubConfig({ b: { acceptTasksFrom: [], sendTasksTo: [] } }));
    await hub.start(new EventBus());
    const a = await startSpoke('a');
    const b = await startSpoke('b');
    await sleep(300);

    const received: string[] = [];
    b.bus.subscribe((await import('../events.js')).MeshMessageEvent, (e) => { received.push(e.meshType); });
    await a.spoke.send({ to: 'peer-b', type: 'chat.relay', payload: { content: 'hi', sessionKey: 'x' } });
    const status = await a.spoke.request({ to: 'peer-b', type: 'status', payload: {} }, 3000);
    await sleep(100);
    expect(received).toContain('chat.relay');
    expect(status.type).toBe('status');
  });

  it('sendTasksTo: [] stops a peer from giving work to anyone', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hub = new MeshHubPlugin(hubConfig({ a: { sendTasksTo: [] } }));
    await hub.start(new EventBus());
    const a = await startSpoke('a');
    const b = await startSpoke('b');
    await sleep(300);

    const r = await a.spoke.request(task('peer-b'), 3000);
    expect(r.type).toBe('task.failed');
    expect(String(r.payload.error)).toContain('sendTasksTo');
    expect(b.calls).toEqual([]);
  });

  it('a spoke cannot spoof `from` to get past acceptTasksFrom', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hub = new MeshHubPlugin(hubConfig({ b: { acceptTasksFrom: ['peer-a'] } }));
    await hub.start(new EventBus());
    await startSpoke('a');
    const b = await startSpoke('b');
    await sleep(300);

    // peer-b claims to be peer-a while asking the hub to route a task back to itself
    const ws = (b.spoke as unknown as { ws: { send(d: string): void } }).ws;
    ws.send(JSON.stringify({
      id: 'spoof-1', from: 'peer-a', to: 'peer-b', timestamp: Date.now(),
      type: 'task.request', payload: { taskId: 'spoof', taskType: 'echo', description: '', params: {} },
    }));
    await sleep(300);
    expect(b.calls).toEqual([]);
  });

  // ── tasks targeting the hub itself ──

  it('hub acceptTasksFrom: rejects tasks to the hub from unlisted peers', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hub = new MeshHubPlugin(hubConfig({}, ['peer-b']));
    const hubBus = new EventBus();
    const hubTasks: string[] = [];
    hubBus.subscribe((await import('../events.js')).MeshMessageEvent, (e) => {
      if (e.meshType === 'task.request') hubTasks.push(e.fromPeer);
    });
    await hub.start(hubBus);
    const a = await startSpoke('a');
    const b = await startSpoke('b');
    await sleep(300);

    const r = await a.spoke.request(task('hub'), 3000);
    expect(r.type).toBe('task.failed');
    expect(r.payload.rejected).toBe(true);

    await b.spoke.send(task('hub'));
    await sleep(150);
    expect(hubTasks).toEqual(['peer-b']);
  });

  it('hub refuses to send its own task to a peer that does not accept from the hub', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    hub = new MeshHubPlugin(hubConfig({ a: { acceptTasksFrom: ['peer-b'] } }));
    await hub.start(new EventBus());
    const a = await startSpoke('a');
    await sleep(300);

    await expect(hub.request(task('peer-a'), 3000)).rejects.toThrow(/does not accept tasks from 'hub'/);
    await expect(hub.send(task('*'))).rejects.toThrow(/refusing to broadcast/);
    expect(a.calls).toEqual([]);
    // non-task traffic unaffected
    const s = await hub.request({ to: 'peer-a', type: 'status', payload: {} }, 3000);
    expect(s.type).toBe('status');
  });

  // ── spoke-side enforcement ──

  it('spoke acceptTasksFrom: accepts listed sender', async () => {
    hub = new MeshHubPlugin(hubConfig({}));
    await hub.start(new EventBus());
    const a = await startSpoke('a', { acceptTasksFrom: ['hub'] });
    await sleep(300);

    const r = await hub.request(task('peer-a'), 3000);
    expect(r.type).toBe('task.complete');
    expect(a.calls).toEqual(['echo']);
  });

  it('spoke acceptTasksFrom: rejects unlisted sender with a task error (not silent)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    hub = new MeshHubPlugin(hubConfig({}));
    await hub.start(new EventBus());
    const a = await startSpoke('a', { acceptTasksFrom: [] });
    const b = await startSpoke('b');
    await sleep(300);

    const r1 = await hub.request(task('peer-a', 'sp-deny'), 3000);
    expect(r1.type).toBe('task.failed');
    expect(r1.payload).toMatchObject({ taskId: 'sp-deny', rejected: true });

    const r2 = await b.spoke.request(task('peer-a'), 3000);
    expect(r2.type).toBe('task.failed');

    const r3 = await hub.request({ to: 'peer-a', type: 'inference.request', payload: { model: 'x', messages: [] } }, 3000);
    expect(r3.type).toBe('task.failed');

    expect(a.calls).toEqual([]);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("[mesh-spoke] REJECTED task.request from 'hub'"))).toBe(true);
  });
});
