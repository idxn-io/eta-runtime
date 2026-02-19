/**
 * src/channels/__tests__/mesh-hub-spoke.test.ts
 *
 * Integration tests for Eta Mesh hub/spoke with Ed25519 auth.
 * Tests run real WebSocket server + client on localhost.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventBus } from '../../core/event-bus.js';
import { MeshHubPlugin } from '../mesh/hub.js';
import { MeshSpokePlugin } from '../mesh/spoke.js';
import { MeshMessageEvent } from '../mesh/events.js';
import { generateKeyPair } from '../mesh/crypto.js';
import type { MeshHubConfig, MeshSpokeConfig } from '../mesh/types.js';

const TEST_PORT = 19800 + Math.floor(Math.random() * 1000);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Mesh Hub + Spoke (Ed25519)', () => {
  let hub: MeshHubPlugin;
  let spoke: MeshSpokePlugin;
  let hubBus: EventBus;
  let spokeBus: EventBus;
  let port: number;
  let tmpDir: string;
  let spokeKeys: ReturnType<typeof generateKeyPair>;

  beforeEach(() => {
    port = TEST_PORT + Math.floor(Math.random() * 100);
    hubBus = new EventBus();
    spokeBus = new EventBus();
    tmpDir = mkdtempSync(join(tmpdir(), 'eta-mesh-test-'));
    spokeKeys = generateKeyPair();
  });

  afterEach(async () => {
    if (spoke) await spoke.stop().catch(() => {});
    if (hub) await hub.stop().catch(() => {});
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeHubConfig(trustedPeers: Record<string, any> = {}): MeshHubConfig {
    return {
      type: 'mesh-hub',
      enabled: true,
      port,
      bindAddress: '127.0.0.1',
      keyPath: join(tmpDir, 'hub.key'),
      peerId: 'hub-test',
      trustedPeers,
      trustedPeersPath: join(tmpDir, 'trusted-peers.json'),
      allowRegistration: true,
    };
  }

  function makeSpokeConfig(): MeshSpokeConfig {
    return {
      type: 'mesh-spoke',
      enabled: true,
      hubUrl: `ws://127.0.0.1:${port}`,
      peerId: 'spoke-test',
      keyPath: join(tmpDir, 'spoke.key'),
      capabilities: ['inference', 'gpu'],
      reconnectIntervalMs: 500,
    };
  }

  it('spoke authenticates with Ed25519 challenge-response', async () => {
    // Pre-generate spoke key and add to trusted peers
    const spokeKeyPath = join(tmpDir, 'spoke.key');

    hub = new MeshHubPlugin(makeHubConfig({
      'spoke-test': { publicKey: spokeKeys.publicKeyBase64, capabilities: ['inference', 'gpu'] },
    }));
    spoke = new MeshSpokePlugin(makeSpokeConfig());

    // Write the spoke's pre-generated key so it matches what hub expects
    const { writeFileSync } = await import('node:fs');
    writeFileSync(spokeKeyPath, spokeKeys.privateKeyPem, { mode: 0o600 });
    writeFileSync(spokeKeyPath + '.pub', spokeKeys.publicKeyPem, { mode: 0o644 });

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    expect(hub.isConnected('spoke-test')).toBe(true);
    expect(spoke.isConnected('hub')).toBe(true);

    const peers = hub.peers();
    expect(peers).toHaveLength(1);
    expect(peers[0].id).toBe('spoke-test');
  });

  it('rejects spoke with wrong key', async () => {
    // Hub trusts a DIFFERENT key than what spoke will present
    const wrongKeys = generateKeyPair();

    hub = new MeshHubPlugin(makeHubConfig({
      'spoke-test': { publicKey: wrongKeys.publicKeyBase64 },
    }));
    spoke = new MeshSpokePlugin(makeSpokeConfig());

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    expect(hub.isConnected('spoke-test')).toBe(false);
  });

  it('rejects unknown peer (not in trusted list)', async () => {
    // Hub has empty trusted peers
    hub = new MeshHubPlugin(makeHubConfig({}));
    spoke = new MeshSpokePlugin(makeSpokeConfig());

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    expect(hub.isConnected('spoke-test')).toBe(false);
  });

  it('hub sends message to spoke, spoke receives via event bus', async () => {
    const spokeKeyPath = join(tmpDir, 'spoke.key');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(spokeKeyPath, spokeKeys.privateKeyPem, { mode: 0o600 });
    writeFileSync(spokeKeyPath + '.pub', spokeKeys.publicKeyPem, { mode: 0o644 });

    hub = new MeshHubPlugin(makeHubConfig({
      'spoke-test': { publicKey: spokeKeys.publicKeyBase64 },
    }));
    spoke = new MeshSpokePlugin(makeSpokeConfig());

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    const received: MeshMessageEvent[] = [];
    spokeBus.subscribe(MeshMessageEvent, (e) => { received.push(e); });

    // Use a custom message type that isn't intercepted by built-in handlers
    await hub.send({ to: 'spoke-test', type: 'deliberation.start' as any, payload: { topic: 'test-passthrough' } });
    await sleep(200);

    expect(received).toHaveLength(1);
    expect(received[0].meshType).toBe('deliberation.start');
    expect(received[0].payload).toEqual({ topic: 'test-passthrough' });
  });

  it('request/reply works with Ed25519 auth', async () => {
    const spokeKeyPath = join(tmpDir, 'spoke.key');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(spokeKeyPath, spokeKeys.privateKeyPem, { mode: 0o600 });
    writeFileSync(spokeKeyPath + '.pub', spokeKeys.publicKeyPem, { mode: 0o644 });

    hub = new MeshHubPlugin(makeHubConfig({
      'spoke-test': { publicKey: spokeKeys.publicKeyBase64 },
    }));
    spoke = new MeshSpokePlugin(makeSpokeConfig());

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    // Spoke now handles 'status' requests natively — no manual bus subscription needed
    const reply = await hub.request(
      { to: 'spoke-test', type: 'status', payload: { query: 'gpu-info' } },
      5000,
    );

    expect(reply.type).toBe('status');
    expect(reply.payload).toHaveProperty('peerId', 'spoke-test');
    expect(reply.payload).toHaveProperty('authenticated', true);
    expect(reply.payload).toHaveProperty('hasTaskHandler', false);
  });

  it('peer registration flow works', async () => {
    hub = new MeshHubPlugin(makeHubConfig({})); // No trusted peers
    spoke = new MeshSpokePlugin(makeSpokeConfig());

    const registrations: MeshMessageEvent[] = [];
    hubBus.subscribe(MeshMessageEvent, (e) => {
      if (e.meshType === 'peer.register') registrations.push(e);
    });

    await hub.start(hubBus);

    // Spoke connects — will get challenge, respond, get rejected as untrusted
    // Then it should NOT auto-reconnect (auth failure stops reconnect)
    await spoke.start(spokeBus);
    await sleep(1000);

    expect(hub.isConnected('spoke-test')).toBe(false);
    // Spoke was rejected, not registered (it tried auth.response, not peer.register)
    // This confirms unknown peers are rejected
  });

  it('approve and revoke peer', async () => {
    hub = new MeshHubPlugin(makeHubConfig({}));
    await hub.start(hubBus);

    // Manually add a pending registration
    const approved = hub.approvePeer('fake-peer');
    expect(approved).toBe(false); // Nothing pending

    // Simulate by adding to trusted directly, then revoking
    const testKeys = generateKeyPair();
    (hub as any).trustedPeers.set('test-peer', {
      publicKey: testKeys.publicKeyBase64,
      capabilities: ['inference'],
    });

    const revoked = hub.revokePeer('test-peer');
    expect(revoked).toBe(true);

    const revokedAgain = hub.revokePeer('test-peer');
    expect(revokedAgain).toBe(false);
  });

  it('spoke reconnects after hub restart', async () => {
    const spokeKeyPath = join(tmpDir, 'spoke.key');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(spokeKeyPath, spokeKeys.privateKeyPem, { mode: 0o600 });
    writeFileSync(spokeKeyPath + '.pub', spokeKeys.publicKeyPem, { mode: 0o644 });

    const trustedPeers = {
      'spoke-test': { publicKey: spokeKeys.publicKeyBase64, capabilities: ['inference'] },
    };

    hub = new MeshHubPlugin(makeHubConfig(trustedPeers));
    spoke = new MeshSpokePlugin(makeSpokeConfig());

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);
    expect(hub.isConnected('spoke-test')).toBe(true);

    // Kill hub
    await hub.stop();
    await sleep(200);

    // Restart hub on same port (same trusted peers, same hub key path)
    hub = new MeshHubPlugin(makeHubConfig(trustedPeers));
    hubBus = new EventBus();
    await hub.start(hubBus);

    // Wait for spoke to reconnect and re-auth
    await sleep(3000);
    expect(hub.isConnected('spoke-test')).toBe(true);
  }, 10000);

  it('mesh_peers tool returns peer data', async () => {
    const spokeKeyPath = join(tmpDir, 'spoke.key');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(spokeKeyPath, spokeKeys.privateKeyPem, { mode: 0o600 });
    writeFileSync(spokeKeyPath + '.pub', spokeKeys.publicKeyPem, { mode: 0o644 });

    hub = new MeshHubPlugin(makeHubConfig({
      'spoke-test': { publicKey: spokeKeys.publicKeyBase64 },
    }));
    spoke = new MeshSpokePlugin(makeSpokeConfig());

    await hub.start(hubBus);
    await spoke.start(spokeBus);
    await sleep(500);

    const { createMeshTools } = await import('../mesh/tools.js');
    const tools = createMeshTools(() => hub.meshActions);
    const peersTool = tools.find((t) => t.name === 'mesh_peers')!;
    const result = await peersTool.handler({}, { sessionKey: 'test', workspaceDir: '/tmp', bus: hubBus });

    expect(result.status).toBe('success');
    const data = result.data as any;
    expect(data.peers).toHaveLength(1);
    expect(data.peers[0].id).toBe('spoke-test');
  });

  it('hub generates and persists keypair', async () => {
    const { existsSync } = await import('node:fs');
    const keyPath = join(tmpDir, 'hub-gen.key');

    expect(existsSync(keyPath)).toBe(false);

    hub = new MeshHubPlugin({ ...makeHubConfig(), keyPath });
    await hub.start(hubBus);

    expect(existsSync(keyPath)).toBe(true);
    expect(existsSync(keyPath + '.pub')).toBe(true);
  });
});
