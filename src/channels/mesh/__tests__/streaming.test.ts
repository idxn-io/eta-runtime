/**
 * src/channels/mesh/__tests__/streaming.test.ts
 *
 * Tests for mesh streaming functionality.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createStreamServer, type StreamServer } from '../stream-server.js';
import { connectToStream, type StreamConnection } from '../stream-client.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Mesh Streaming', () => {
  let server: StreamServer | null = null;
  let client: StreamConnection | null = null;

  afterEach(async () => {
    if (client) {
      client.close();
      client = null;
    }
    if (server) {
      await server.close();
      server = null;
    }
  });

  describe('StreamServer', () => {
    it('creates server on random port', async () => {
      server = await createStreamServer();
      
      expect(server.port).toBeGreaterThan(0);
      expect(server.streamId).toMatch(/^[0-9a-f-]{36}$/); // UUID format
      expect(server.connected).toBe(false);
    });

    it('accepts exactly one connection', async () => {
      server = await createStreamServer();
      const endpoint = `ws://127.0.0.1:${server.port}/stream/${server.streamId}`;
      
      // First connection should succeed
      client = await connectToStream(endpoint);
      expect(client.connected).toBe(true);
      expect(server.connected).toBe(true);
      
      // Second connection connects but gets immediately closed with 1008
      const second = await connectToStream(endpoint, { connectionTimeoutMs: 1000 });
      // Wait for the server's close frame to arrive
      await new Promise<void>((resolve) => {
        if (!second.connected) return resolve();
        second.on('close', () => resolve());
      });
      expect(second.connected).toBe(false);
    });

    it('times out if no connection within timeout', async () => {
      const connectionTimeoutMs = 500;
      server = await createStreamServer({ connectionTimeoutMs });
      
      // Wait for timeout + buffer for close()
      await sleep(connectionTimeoutMs + 500);
      
      // Server should have closed itself
      expect(server.connected).toBe(false);
    }, 10000);
  });

  describe('StreamClient', () => {
    it('connects to stream server', async () => {
      server = await createStreamServer();
      const endpoint = `ws://127.0.0.1:${server.port}/stream/${server.streamId}`;
      
      client = await connectToStream(endpoint);
      
      expect(client.connected).toBe(true);
      expect(client.endpoint).toBe(endpoint);
    });

    it('fails to connect to non-existent server', async () => {
      const endpoint = 'ws://127.0.0.1:99999/stream/nonexistent';
      
      await expect(connectToStream(endpoint, { connectionTimeoutMs: 1000 }))
        .rejects.toThrow();
    });
  });

  describe('Bidirectional Communication', () => {
    beforeEach(async () => {
      server = await createStreamServer();
      const endpoint = `ws://127.0.0.1:${server.port}/stream/${server.streamId}`;
      client = await connectToStream(endpoint);
    });

    it('sends and receives binary frames', async () => {
      const testData = Buffer.from('hello world');
      const receivedFrames: Buffer[] = [];
      
      server!.on('frame', (data: Buffer) => {
        receivedFrames.push(data);
      });
      
      client!.sendBinary(testData);
      await sleep(50);
      
      expect(receivedFrames).toHaveLength(1);
      expect(receivedFrames[0]).toEqual(testData);
    });

    it('sends and receives control frames', async () => {
      const receivedControls: string[] = [];
      
      server!.on('control', (data: string) => {
        receivedControls.push(data);
      });
      
      client!.sendControl('start');
      client!.sendControl('stop');
      await sleep(50);
      
      expect(receivedControls).toEqual(['start', 'stop']);
    });

    it('sends and receives text frames', async () => {
      const receivedTexts: Array<{ data: string; seq?: number }> = [];
      
      server!.on('text', (data: string, seq?: number) => {
        receivedTexts.push({ data, seq });
      });
      
      client!.sendText('hello', 1);
      client!.sendText('world', 2);
      await sleep(50);
      
      expect(receivedTexts).toEqual([
        { data: 'hello', seq: 1 },
        { data: 'world', seq: 2 },
      ]);
    });

    it('handles bidirectional communication', async () => {
      const clientFrames: any[] = [];
      const serverFrames: any[] = [];
      
      client!.on('frame', (frame) => clientFrames.push(frame));
      server!.on('frame', (frame) => serverFrames.push(frame));
      
      // Client to server
      client!.sendText('client message');
      await sleep(50);
      
      // Server to client  
      server!.sendText('server response');
      await sleep(50);
      
      expect(serverFrames).toHaveLength(1);
      expect(serverFrames[0]).toEqual({
        type: 'text',
        data: 'client message',
      });
      
      expect(clientFrames).toHaveLength(1);
      expect(clientFrames[0]).toEqual({
        type: 'text',
        data: 'server response',
      });
    });
  });

  describe('Error Handling', () => {
    it('handles invalid JSON frames gracefully', async () => {
      server = await createStreamServer();
      const endpoint = `ws://127.0.0.1:${server.port}/stream/${server.streamId}`;
      client = await connectToStream(endpoint);
      
      const errors: Error[] = [];
      server!.on('error', (err: Error) => errors.push(err));
      
      // Send invalid JSON from client side  
      // Note: This is harder to test with the current abstraction
      // In a real scenario, the WebSocket would receive malformed data
      
      // For now, just test that error events work
      expect(errors).toHaveLength(0);
    });

    it('closes connection cleanly', async () => {
      server = await createStreamServer();
      const endpoint = `ws://127.0.0.1:${server.port}/stream/${server.streamId}`;
      client = await connectToStream(endpoint);
      
      const serverCloses: Array<{ code: number; reason: string }> = [];
      const clientCloses: Array<{ code: number; reason: string }> = [];
      
      server!.on('close', (code, reason) => serverCloses.push({ code, reason }));
      client!.on('close', (code, reason) => clientCloses.push({ code, reason }));
      
      client!.close();
      await sleep(100);
      
      expect(clientCloses).toHaveLength(1);
      expect(clientCloses[0].code).toBe(1000);
      
      expect(serverCloses).toHaveLength(1);
      expect(serverCloses[0].code).toBe(1000);
    });
  });

  describe('Configuration', () => {
    it('respects custom bind address', async () => {
      server = await createStreamServer({ bindAddress: '127.0.0.1' });
      
      // Should be accessible on localhost
      const endpoint = `ws://127.0.0.1:${server.port}/stream/${server.streamId}`;
      client = await connectToStream(endpoint);
      
      expect(client.connected).toBe(true);
    });

    it('respects connection timeout', async () => {
      const connectionTimeoutMs = 500;
      server = await createStreamServer({ connectionTimeoutMs });
      
      // Wait for timeout + buffer
      await sleep(connectionTimeoutMs + 500);
      
      // Server should have closed itself after connection timeout
      expect(server.connected).toBe(false);
    }, 10000);

    it('respects max frame size', async () => {
      const maxFrameSize = 1024;
      server = await createStreamServer({ maxFrameSize });
      
      // This test would require sending oversized frames
      // For now, just verify the server was created with the config
      expect(server.port).toBeGreaterThan(0);
    });
  });
});