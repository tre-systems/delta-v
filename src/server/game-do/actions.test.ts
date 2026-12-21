import { describe, expect, it, vi } from 'vitest';

import { createTestState } from '../../shared/test-helpers';
import { ErrorCode } from '../../shared/types/domain';
import { type RunActionDeps, runGameStateAction } from './actions';

const createDeps = (
  state = createTestState(),
): RunActionDeps & {
  sendActionRejected: ReturnType<typeof vi.fn>;
  sendError: ReturnType<typeof vi.fn>;
} => ({
  getCurrentGameState: async () => state,
  getGameCode: async () => 'TEST1',
  reportEngineError: vi.fn(),
  sendError: vi.fn<RunActionDeps['sendError']>(),
  sendActionAccepted: vi.fn(),
  sendActionRejected: vi.fn<RunActionDeps['sendActionRejected']>(),
});

describe('runGameStateAction', () => {
  it('surfaces engine validation failures as actionRejected', async () => {
    const state = createTestState({
      turnNumber: 3,
      phase: 'combat',
      activePlayer: 1,
    });
    const deps = createDeps(state);

    await runGameStateAction(
      deps,
      async () => ({
        error: {
          code: ErrorCode.INVALID_TARGET,
          message: 'Target ship not found',
        },
      }),
      async () => {},
    );

    expect(deps.sendActionRejected).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'actionRejected',
        reason: 'invalidTarget',
        message: 'Target ship not found',
        actual: {
          turn: 3,
          phase: 'combat',
          activePlayer: 1,
        },
        state,
      }),
    );
    expect(deps.sendError).not.toHaveBeenCalled();
  });

  it('surfaces completed-game engine failures as actionRejected', async () => {
    const deps = createDeps();

    await runGameStateAction(
      deps,
      async () => ({
        error: {
          code: ErrorCode.GAME_COMPLETED,
          message: 'Game already over',
        },
      }),
      async () => {},
    );

    expect(deps.sendActionRejected).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'actionRejected',
        reason: 'gameCompleted',
        message: 'Game already over',
      }),
    );
    expect(deps.sendError).not.toHaveBeenCalled();
  });

  it.each([
    ErrorCode.GAME_IN_PROGRESS,
    ErrorCode.ROOM_NOT_FOUND,
    ErrorCode.ROOM_FULL,
  ] as const)('keeps %s on the plain error channel', async (code) => {
    const deps = createDeps();

    await runGameStateAction(
      deps,
      async () => ({
        error: {
          code,
          message: 'Room/runtime error',
        },
      }),
      async () => {},
    );

    expect(deps.sendActionRejected).not.toHaveBeenCalled();
    expect(deps.sendError).toHaveBeenCalledWith('Room/runtime error', code);
  });

  it('filters enemy hidden identities and pending orders on engine-error actionRejected', async () => {
    const state = createTestState({
      phase: 'ordnance',
      activePlayer: 0,
      scenarioRules: { hiddenIdentityInspection: true },
    });
    const p0Ship = state.ships.find((ship) => ship.owner === 0);
    if (!p0Ship) throw new Error('expected player 0 ship');
    p0Ship.identity = { hasFugitives: true, revealed: false };
    state.pendingAstrogationOrders = [
      { shipId: p0Ship.id, burn: 1, overload: null },
    ];
    const deps = { ...createDeps(state), playerId: 1 as const };

    await runGameStateAction(
      deps,
      async () => ({
        error: {
          code: ErrorCode.NOT_YOUR_TURN,
          message: 'Not your turn',
        },
      }),
      async () => {},
    );

    expect(deps.sendActionRejected).toHaveBeenCalledTimes(1);
    const rejected = deps.sendActionRejected.mock.calls[0]?.[0];
    expect(rejected.submitterPlayerId).toBe(1);
    expect(rejected.state.pendingAstrogationOrders).toBeNull();
    expect(
      rejected.state.ships.find((ship: { id: string }) => ship.id === p0Ship.id)
        ?.identity,
    ).toBeUndefined();
  });
});
