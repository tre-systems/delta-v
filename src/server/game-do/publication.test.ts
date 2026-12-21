import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTestState } from '../../shared/test-helpers';
import * as archive from './archive';
import { type PublicationDeps, runPublicationPipeline } from './publication';
import { GAME_DO_STORAGE_KEYS } from './storage-keys';

vi.mock('./archive', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./archive')>();
  return {
    ...actual,
    appendEnvelopedEvents: vi.fn().mockResolvedValue(undefined),
    getEventStreamLength: vi.fn().mockResolvedValue(0),
    saveCheckpoint: vi.fn().mockResolvedValue(undefined),
  };
});

describe('runPublicationPipeline', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('persists currentState before starting turn timer and broadcasting', async () => {
    const order: string[] = [];
    const state = createTestState();
    const put = vi.fn(async (key: string) => {
      if (key === GAME_DO_STORAGE_KEYS.currentState) {
        order.push('persist');
      }
    });
    const deps: PublicationDeps = {
      storage: { put } as unknown as DurableObjectStorage,
      env: { DB: {} as D1Database },
      waitUntil: vi.fn(),
      getGameCode: async () => 'ABCDE',
      getRoomConfig: async () => null,
      broadcastStateChange: () => {
        order.push('broadcast');
      },
      startTurnTimer: async () => {
        order.push('timer');
      },
    };

    await runPublicationPipeline(deps, state, undefined, { events: [] });

    expect(order).toEqual(['persist', 'timer', 'broadcast']);
    expect(put).toHaveBeenCalledWith(GAME_DO_STORAGE_KEYS.currentState, state);
    expect(archive.getEventStreamLength).toHaveBeenCalled();
    expect(archive.appendEnvelopedEvents).not.toHaveBeenCalled();
  });
});
