import { describe, expect, it, vi } from 'vitest';
import { asPlayerToken, asRoomCode } from '../../shared/ids';
import { ErrorCode, type GameState } from '../../shared/types/domain';
import type { RoomConfig } from '../protocol';
import { getRequiredRematchVotes, handleRematchRequest } from './match';
import { GAME_DO_STORAGE_KEYS } from './storage-keys';

type MockStorage = DurableObjectStorage & {
  data: Map<string, unknown>;
};

const createMockStorage = (): MockStorage => {
  const data = new Map<string, unknown>();

  return {
    data,
    get: vi.fn(async (key: string) => data.get(key)),
    put: vi.fn(async (key: string, value?: unknown) => {
      data.set(key, value);
      return true;
    }),
    delete: vi.fn(async (key: string) => {
      data.delete(key);
    }),
  } as unknown as MockStorage;
};

const HUMAN_VS_HUMAN_ROOM: RoomConfig = {
  code: asRoomCode('ABCDE'),
  scenario: 'duel',
  playerTokens: [asPlayerToken('A'.repeat(32)), asPlayerToken('B'.repeat(32))],
  players: [
    {
      playerKey: 'player-1',
      username: 'Pilot One',
      kind: 'human',
    },
    {
      playerKey: 'player-2',
      username: 'Pilot Two',
      kind: 'human',
    },
  ],
};

const HUMAN_VS_AGENT_ROOM: RoomConfig = {
  code: asRoomCode('ABCDE'),
  scenario: 'duel',
  playerTokens: [asPlayerToken('A'.repeat(32)), asPlayerToken('B'.repeat(32))],
  players: [
    {
      playerKey: 'player-1',
      username: 'Pilot One',
      kind: 'human',
    },
    {
      playerKey: 'agent_1',
      username: 'Ari Mercer',
      kind: 'agent',
    },
  ],
};

describe('handleRematchRequest', () => {
  it('waits for both players in human-vs-human matches after gameOver', async () => {
    const storage = createMockStorage();
    const initGame = vi.fn(async () => {});
    const broadcast = vi.fn();

    await handleRematchRequest(
      {
        storage,
        getCurrentGameState: async () => ({ phase: 'gameOver' }) as GameState,
        initGame,
        broadcast,
        getRequiredVotes: async () =>
          getRequiredRematchVotes(HUMAN_VS_HUMAN_ROOM),
      },
      0,
    );

    expect(initGame).not.toHaveBeenCalled();
    expect(storage.put).toHaveBeenCalledWith(
      GAME_DO_STORAGE_KEYS.rematchRequests,
      [0],
    );
    expect(broadcast).toHaveBeenCalledWith({ type: 'rematchPending' });
  });

  it('starts immediately when the opponent seat is an agent after gameOver', async () => {
    const storage = createMockStorage();
    const initGame = vi.fn(async () => {});
    const broadcast = vi.fn();

    await handleRematchRequest(
      {
        storage,
        getCurrentGameState: async () => ({ phase: 'gameOver' }) as GameState,
        initGame,
        broadcast,
        getRequiredVotes: async () =>
          getRequiredRematchVotes(HUMAN_VS_AGENT_ROOM),
      },
      0,
    );

    expect(initGame).toHaveBeenCalledTimes(1);
    expect(storage.delete).toHaveBeenCalledWith(
      GAME_DO_STORAGE_KEYS.rematchRequests,
    );
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('rejects mid-game rematch in human-vs-human rooms without recording votes or broadcasting', async () => {
    const storage = createMockStorage();
    const initGame = vi.fn(async () => {});
    const broadcast = vi.fn();
    const sendError = vi.fn();

    await handleRematchRequest(
      {
        storage,
        getCurrentGameState: async () =>
          ({ phase: 'astrogation' }) as GameState,
        initGame,
        broadcast,
        sendError,
        getRequiredVotes: async () =>
          getRequiredRematchVotes(HUMAN_VS_HUMAN_ROOM),
      },
      0,
    );

    expect(initGame).not.toHaveBeenCalled();
    expect(storage.put).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    expect(sendError).toHaveBeenCalledWith(
      'Rematch is only available after the game ends',
      ErrorCode.NOT_ALLOWED,
    );
  });

  it('rejects mid-game rematch in human-vs-agent rooms without wiping the live match', async () => {
    const storage = createMockStorage();
    const initGame = vi.fn(async () => {});
    const broadcast = vi.fn();
    const sendError = vi.fn();

    await handleRematchRequest(
      {
        storage,
        getCurrentGameState: async () => ({ phase: 'combat' }) as GameState,
        initGame,
        broadcast,
        sendError,
        getRequiredVotes: async () =>
          getRequiredRematchVotes(HUMAN_VS_AGENT_ROOM),
      },
      0,
    );

    expect(initGame).not.toHaveBeenCalled();
    expect(storage.put).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    expect(sendError).toHaveBeenCalledWith(
      'Rematch is only available after the game ends',
      ErrorCode.NOT_ALLOWED,
    );
  });

  it('rejects rematch before any match has started', async () => {
    const storage = createMockStorage();
    const initGame = vi.fn(async () => {});
    const broadcast = vi.fn();
    const sendError = vi.fn();

    await handleRematchRequest(
      {
        storage,
        getCurrentGameState: async () => null,
        initGame,
        broadcast,
        sendError,
        getRequiredVotes: async () =>
          getRequiredRematchVotes(HUMAN_VS_AGENT_ROOM),
      },
      0,
    );

    expect(initGame).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
    expect(sendError).toHaveBeenCalledWith(
      'Rematch is only available after the game ends',
      ErrorCode.NOT_ALLOWED,
    );
  });
});
