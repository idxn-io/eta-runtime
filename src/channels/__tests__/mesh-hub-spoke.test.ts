/**
 * src/channels/__tests__/mesh-hub-spoke.test.ts
 *
 * Integration tests for Eta Mesh hub/spoke communication.
 *
 * Tests run a real WebSocket server (hub) and client (spoke) on localhost.
 * No mocking of the transport layer — these are true integration tests.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventBus } from '../../core/event-bus.js';
import { MeshHubPlugin } from '../mesh/hub.js';
import { MeshSpokePlugin } from '../mesh/spoke.js';
import { MeshMessageEvent } from '../mesh/events.js';
import type { MeshHubConfig, MeshSpokeConfig } from '../mesh/types.js';

// Use a random high port to avoid collisions
const TEST_PORT = 19800 + Math.floor(Math.random() * 1000);
const TEST_SECRET = 'test-mesh-secret-42';

function hubConfig(port: number): MeshHubConfig {
  return {
    type: 'mesh-hub',
    enabled: true,
    port,
    bindAddress: '127.0.0.1',
    secret: TEST_SECRET,
    peerId: 'hub-test',
    peers: {
      'spoke-test': { allowedCapabilities: ['inference', 'gpu'] },
    },
  };
}

function spokeConfig(port: number): MeshSpokeConfig {
  return {
    type: 'mesh-spoke',
    enabled: true,
    hubUrl: `ws://127.0.0.1:${port}`,
    peerId: 'spoke-test',
    secret: TEST_SECRET,
    capabilities: ['inference', 'gpu'],
    reconnectIntervalMs: 500,
  };
}

describe('Mesh Hub + Spoke', () => {
  let hub: MeshHubPlugin;
  let spoke: MeshSpokePlugin;
  let hubBus: EventBus;
  let spokeBus: EventBus;
  let port: number;

  beforeEach(() => {
    port = TEST_PORT + Math.floor(Math.random() * 100);
    hubBus = new EventBus();
    spokeBus = new EventBus();
  });

  afterEach(async () => {
    if (spoke) await spoke.stop().catch(() => {});
    if (hub) await hub.stop().catch(() => {});
  });

  it('spoke connects and authenticates with hub', async () => {
    hub = new MeshHubPlugin(hubConfig(port));
    spoke = new MeshSpokePlugin(spokeConfig(port));

    await hub.start(hubBus);
    await spoke.start(spokeBus);

    // Wait for auth handshake
    await sleep(500);

    expect(hub.isConnected('spoke-test')).toBe(true);
    expect(spoke.isConnected('hub')).toBe(true);

    const peers = hub.peers();
    expect(peers).toHaveLength(1);
    expect(peers[0].id).toBe('spoke-test');
    expect(peers[0].capabilities).toEqual(['inference', 'gpu']);
  });

  it('rejects spoke with wrong secret', async () => {
    hub = new MeshHubPlugin(hubConfig(port));
    const badSpoke = new MeshSpokePlugin({
      ...spokeConfig(port),
      secret: 'wrong-secret',
    });

    await hub.start(hubBus);
    await badSpoke.start(spokeBus);
    await sleep(500);

    expect(hub.isConnected('spoke-test')).toBe(false);
    await badSpoke.stop();
  });

  it('hub sends message to spoke, spoke receives via event bus', async () => {
    hub = new MeshHubPlugin(hubConfig(port));
    spoke = new MeshSpokePlugin(spokeConfig(port));

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    const received: MeshMessageEvent[] = [];
    spokeBus.subscribe(MeshMessageEvent, (event) => {
      received.push(event);
    });

    await hub.send({
      to: 'spoke-test',
      type: 'status',
      payload: { uptime: 12345 },
    });

    await sleep(200);

    expect(received).toHaveLength(1);
    expect(received[0].meshType).toBe('status');
    expect(received[0].payload).toEqual({ uptime: 12345 });
    expect(received[0].fromPeer).toBe('hub-test');
  });

  it('spoke sends message to hub, hub receives via event bus', async () => {
    hub = new MeshHubPlugin(hubConfig(port));
    spoke = new MeshSpokePlugin(spokeConfig(port));

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    const received: MeshMessageEvent[] = [];
    hubBus.subscribe(MeshMessageEvent, (event) => {
      received.push(event);
    });

    await spoke.send({
      to: 'hub-test',
      type: 'task.complete',
      payload: { taskId: 'abc', result: 42 },
    });

    await sleep(200);

    expect(received).toHaveLength(1);
    expect(received[0].meshType).toBe('task.complete');
    expect(received[0].payload).toEqual({ taskId: 'abc', result: 42 });
    expect(received[0].fromPeer).toBe('spoke-test');
  });

  it('request/reply flow works (hub → spoke → hub)', async () => {
    hub = new MeshHubPlugin(hubConfig(port));
    spoke = new MeshSpokePlugin(spokeConfig(port));

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    // Spoke auto-replies to status requests
    spokeBus.subscribe(MeshMessageEvent, async (event) => {
      if (event.meshType === 'status' && event.originalMessage) {
        await spoke.send({
          to: event.fromPeer,
          type: 'status',
          payload: { gpu: 'A40', vram: 48 },
          replyTo: event.originalMessage.id,
        });
      }
    });

    const reply = await hub.request(
      { to: 'spoke-test', type: 'status', payload: { query: 'gpu-info' } },
      5000,
    );

    expect(reply.type).toBe('status');
    expect(reply.payload).toEqual({ gpu: 'A40', vram: 48 });
    expect(reply.from).toBe('spoke-test');
  });

  it('request times out if no reply', async () => {
    hub = new MeshHubPlugin(hubConfig(port));
    spoke = new MeshSpokePlugin(spokeConfig(port));

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    // Don't subscribe to anything — no reply will come
    await expect(
      hub.request(
        { to: 'spoke-test', type: 'status', payload: {} },
        500, // Short timeout
      ),
    ).rejects.toThrow('timed out');
  });

  it('spoke reconnects after hub restart', async () => {
    hub = new MeshHubPlugin(hubConfig(port));
    spoke = new MeshSpokePlugin(spokeConfig(port));

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);
    expect(hub.isConnected('spoke-test')).toBe(true);

    // Kill hub
    await hub.stop();
    await sleep(200);

    // Restart hub on same port
    hub = new MeshHubPlugin(hubConfig(port));
    hubBus = new EventBus();
    await hub.start(hubBus);

    // Wait for spoke to reconnect
    await sleep(3000);

    expect(hub.isConnected('spoke-test')).toBe(true);
  }, 10000);

  it('hub handles superseded connection (same peer reconnects)', async () => {
    hub = new MeshHubPlugin(hubConfig(port));
    spoke = new MeshSpokePlugin(spokeConfig(port));

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    // Create a second spoke with same peer ID
    const spoke2 = new MeshSpokePlugin(spokeConfig(port));
    const spokeBus2 = new EventBus();
    await spoke2.start(spokeBus2);
    await sleep(500);

    // Hub should have exactly one connection for 'spoke-test'
    const peers = hub.peers();
    expect(peers).toHaveLength(1);
    expect(peers[0].id).toBe('spoke-test');

    await spoke2.stop();
  });

  it('capabilities are reported correctly', () => {
    hub = new MeshHubPlugin(hubConfig(port));
    spoke = new MeshSpokePlugin(spokeConfig(port));

    const hubCaps = hub.capabilities();
    const spokeCaps = spoke.capabilities();

    expect(hubCaps.reactions).toBe(false);
    expect(hubCaps.streaming).toBe(false);
    expect(spokeCaps.formatting).toBe('plain');
  });

  it('mesh_peers tool returns peer data', async () => {
    hub = new MeshHubPlugin(hubConfig(port));
    spoke = new MeshSpokePlugin(spokeConfig(port));

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    const { createMeshTools } = await import('../mesh/tools.js');
    const tools = createMeshTools(() => hub as any);

    const peersTool = tools.find((t) => t.name === 'mesh_peers')!;
    const result = await peersTool.handler({}, { sessionKey: 'test', workspaceDir: '/tmp', bus: hubBus });

    expect(result.status).toBe('success');
    const data = result.data as any;
    expect(data.peers).toHaveLength(1);
    expect(data.peers[0].id).toBe('spoke-test');
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
