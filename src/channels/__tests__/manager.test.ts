/**
 * src/channels/__tests__/manager.test.ts
 *
 * Tests for the ChannelManager.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChannelManager } from '../manager.js';
import type { ChannelPlugin, ChannelActions, ChannelCapabilities } from '../types.js';
import type { EventBus } from '../../core/event-bus.js';

// ─── Mocks ────────────────────────────────────────────────────────────────────

function makeMockBus(): EventBus {
  return { subscribe: vi.fn(), emit: vi.fn(), emitSync: vi.fn() } as unknown as EventBus;
}

function makeMockPlugin(id: string, opts?: { failStart?: boolean; actions?: ChannelActions }): ChannelPlugin {
  return {
    id,
    start: opts?.failStart
      ? vi.fn().mockRejectedValue(new Error(`EADDRINUSE: port in use`))
      : vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    handleSend: vi.fn().mockResolvedValue(undefined),
    capabilities: () => ({
      reactions: false,
      inlineButtons: false,
      streaming: false,
      mediaTypes: [],
      formatting: 'plain' as const,
    }),
    actions: opts?.actions ?? null,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ChannelManager', () => {
  let bus: EventBus;
  let actionsMap: Map<string, ChannelActions>;

  beforeEach(() => {
    bus = makeMockBus();
    actionsMap = new Map();
  });

  describe('startAll', () => {
    it('starts all enabled channels and returns live list', async () => {
      const browserPlugin = makeMockPlugin('browser');
      const telegramPlugin = makeMockPlugin('telegram');

      const factory = vi.fn()
        .mockReturnValueOnce(telegramPlugin)
        .mockReturnValueOnce(browserPlugin);

      const manager = new ChannelManager(bus, actionsMap, factory);
      const result = await manager.startAll([
        { type: 'telegram', enabled: true },
        { type: 'browser', enabled: true },
      ]);

      expect(result).toHaveLength(2);
      expect(telegramPlugin.start).toHaveBeenCalledWith(bus);
      expect(browserPlugin.start).toHaveBeenCalledWith(bus);
    });

    it('skips disabled channels', async () => {
      const factory = vi.fn();
      const manager = new ChannelManager(bus, actionsMap, factory);
      const result = await manager.startAll([
        { type: 'browser', enabled: false },
      ]);

      expect(result).toHaveLength(0);
      expect(factory).not.toHaveBeenCalled();
    });

    it('records non-primary channel failures as non-fatal', async () => {
      const browserPlugin = makeMockPlugin('browser', { failStart: true });
      const telegramPlugin = makeMockPlugin('telegram');

      const factory = vi.fn()
        .mockReturnValueOnce(telegramPlugin)
        .mockReturnValueOnce(browserPlugin);

      const manager = new ChannelManager(bus, actionsMap, factory, ['telegram']);
      const result = await manager.startAll([
        { type: 'telegram', enabled: true },
        { type: 'browser', enabled: true },
      ]);

      expect(result).toHaveLength(1);
      expect(result[0]!.id).toBe('telegram');

      const failures = manager.getFailures();
      expect(failures).toHaveLength(1);
      expect(failures[0]!.channelId).toBe('browser');
      expect(failures[0]!.error).toContain('EADDRINUSE');
    });

    it('throws on primary channel failure', async () => {
      const telegramPlugin = makeMockPlugin('telegram', { failStart: true });
      const factory = vi.fn().mockReturnValueOnce(telegramPlugin);

      const manager = new ChannelManager(bus, actionsMap, factory, ['telegram']);

      await expect(
        manager.startAll([{ type: 'telegram', enabled: true }]),
      ).rejects.toThrow(/primary channel/);
    });
  });

  describe('restart', () => {
    it('restarts a failed channel successfully', async () => {
      let callCount = 0;
      const factory = vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) return makeMockPlugin('browser', { failStart: true });
        return makeMockPlugin('browser'); // second time succeeds
      });

      const manager = new ChannelManager(bus, actionsMap, factory, ['telegram']);
      await manager.startAll([{ type: 'browser', enabled: true }]);

      expect(manager.getFailures()).toHaveLength(1);

      const result = await manager.restart('browser');
      expect(result).toContain('successfully');
      expect(manager.getFailures()).toHaveLength(0);

      const statuses = manager.status();
      expect(statuses.find((s) => s.id === 'browser')?.state).toBe('running');
    });

    it('restarts a running channel (stop + start)', async () => {
      const plugin = makeMockPlugin('browser');
      const factory = vi.fn().mockReturnValue(plugin);

      const manager = new ChannelManager(bus, actionsMap, factory);
      await manager.startAll([{ type: 'browser', enabled: true }]);

      const result = await manager.restart('browser');
      expect(result).toContain('successfully');
      expect(plugin.stop).toHaveBeenCalled();
    });

    it('returns error for unknown channel', async () => {
      const factory = vi.fn();
      const manager = new ChannelManager(bus, actionsMap, factory);

      const result = await manager.restart('nonexistent');
      expect(result).toContain('No config found');
    });
  });

  describe('status', () => {
    it('reports running and failed channels', async () => {
      const telegramPlugin = makeMockPlugin('telegram');
      const browserPlugin = makeMockPlugin('browser', { failStart: true });

      const factory = vi.fn()
        .mockReturnValueOnce(telegramPlugin)
        .mockReturnValueOnce(browserPlugin);

      const manager = new ChannelManager(bus, actionsMap, factory, ['telegram']);
      await manager.startAll([
        { type: 'telegram', enabled: true },
        { type: 'browser', enabled: true },
      ]);

      const statuses = manager.status();
      expect(statuses).toHaveLength(2);

      const tgStatus = statuses.find((s) => s.id === 'telegram');
      expect(tgStatus?.state).toBe('running');

      const browserStatus = statuses.find((s) => s.id === 'browser');
      expect(browserStatus?.state).toBe('failed');
      expect(browserStatus?.error).toContain('EADDRINUSE');
    });
  });

  describe('actions map', () => {
    it('populates actions map for channels with actions', async () => {
      const mockActions: ChannelActions = {
        send: vi.fn().mockResolvedValue({ messageId: '1', chatId: '1', timestamp: 0 }),
      };
      const plugin = makeMockPlugin('telegram', { actions: mockActions });
      const factory = vi.fn().mockReturnValue(plugin);

      const manager = new ChannelManager(bus, actionsMap, factory);
      await manager.startAll([{ type: 'telegram', enabled: true }]);

      expect(actionsMap.get('telegram')).toBe(mockActions);
    });

    it('removes actions on channel stop', async () => {
      const mockActions: ChannelActions = {
        send: vi.fn().mockResolvedValue({ messageId: '1', chatId: '1', timestamp: 0 }),
      };
      const plugin = makeMockPlugin('telegram', { actions: mockActions });
      const factory = vi.fn().mockReturnValue(plugin);

      const manager = new ChannelManager(bus, actionsMap, factory);
      await manager.startAll([{ type: 'telegram', enabled: true }]);
      expect(actionsMap.has('telegram')).toBe(true);

      await manager.stopAll();
      expect(actionsMap.has('telegram')).toBe(false);
    });
  });
});
