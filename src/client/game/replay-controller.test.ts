import { describe, expect, it, vi } from 'vitest';
import type { GameId } from '../../shared/ids';
import { asGameId } from '../../shared/ids';
import type { ReplayTimeline } from '../../shared/replay';
import type { GameState } from '../../shared/types/domain';
import { TOAST } from '../messages';
import { createReplayController } from './replay-controller';

const createState = (gameId: GameId): GameState => ({
  gameId,
  scenario: 'duel',
  scenarioRules: {},
  escapeMoralVictoryAchieved: false,
  turnNumber: 1,
  phase: 'astrogation',
  activePlayer: 0,
  ships: [],
  ordnance: [],
  pendingAstrogationOrders: null,
  pendingAsteroidHazards: [],
  destroyedAsteroids: [],
  destroyedBases: [],
  players: [
    {
      connected: true,
      ready: true,
      targetBody: 'Mars',
      homeBody: 'Terra',
      bases: [],
      escapeWins: false,
    },
    {
      connected: true,
      ready: true,
      targetBody: 'Terra',
      homeBody: 'Mars',
      bases: [],
      escapeWins: false,
    },
  ],
  outcome: null,
});

const createTimeline = (gameId: GameId): ReplayTimeline => ({
  gameId,
  roomCode: 'ABCDE',
  matchNumber: Number(gameId.split('-m')[1] ?? 1),
  scenario: 'duel',
  createdAt: 1,
  entries: [
    {
      sequence: 1,
      recordedAt: 1,
      turn: 1,
      phase: 'astrogation',
      message: {
        type: 'stateUpdate',
        state: createState(gameId),
      },
    },
    {
      sequence: 2,
      recordedAt: 2,
      turn: 2,
      phase: 'combat',
      message: {
        type: 'stateUpdate',
        state: {
          ...createState(gameId),
          turnNumber: 2,
          phase: 'combat',
        },
      },
    },
  ],
});

describe('replay-controller', () => {
  it('shows explicit match selection when a room has rematches', () => {
    const controller = createReplayController({
      getClientContext: () => ({
        state: 'gameOver',
        isLocalGame: false,
        gameCode: 'ABCDE',
        gameState: createState(asGameId('ABCDE-m2')),
      }),
      fetchReplay: async () => null,
      showToast: () => {},
      logText: () => {},
      trackEvent: vi.fn(),
      clearTrails: () => {},
      applyGameState: () => {},
      frameOnActivePlayer: () => {},
      presentReplayEntry: (_entry, _previousState, done) => done(),
      exitArchivedReplayToMenu: () => {},
    });

    controller.onGameOverShown();
    controller.selectMatch('prev');

    expect(controller.controlsSignal.value).toMatchObject({
      selectedGameId: 'ABCDE-m1',
      canSelectPrevMatch: false,
      canSelectNextMatch: true,
      statusText: 'Selected ABCDE-m1 for replay',
    });
  });

  it('loads a selected replay and restores the live state on exit', async () => {
    const appliedStates: string[] = [];
    const timeline = createTimeline(asGameId('ABCDE-m1'));
    let fetchArgs: [string, string] | null = null;
    const controller = createReplayController({
      getClientContext: () => ({
        state: 'gameOver',
        isLocalGame: false,
        gameCode: 'ABCDE',
        gameState: createState(asGameId('ABCDE-m2')),
      }),
      fetchReplay: async (code, gameId) => {
        fetchArgs = [code, gameId];
        return timeline;
      },
      showToast: () => {},
      logText: () => {},
      trackEvent: vi.fn(),
      clearTrails: () => {},
      applyGameState: (state) => {
        appliedStates.push(state.gameId);
      },
      frameOnActivePlayer: () => {},
      presentReplayEntry: (_entry, _previousState, done) => done(),
      exitArchivedReplayToMenu: () => {},
    });

    controller.onGameOverShown();
    controller.selectMatch('prev');
    await controller.toggleReplay();
    await controller.toggleReplay();

    expect(fetchArgs).toEqual(['ABCDE', 'ABCDE-m1']);
    expect(appliedStates).toEqual(['ABCDE-m1', 'ABCDE-m2']);
  });

  it('surfaces Official Bot provenance in replay status text', async () => {
    const timeline = {
      ...createTimeline(asGameId('ABCDE-m1')),
      officialBotMatch: true,
    } satisfies ReplayTimeline;
    const controller = createReplayController({
      getClientContext: () => ({
        state: 'gameOver',
        isLocalGame: false,
        gameCode: 'ABCDE',
        gameState: createState(asGameId('ABCDE-m1')),
      }),
      fetchReplay: async () => timeline,
      showToast: () => {},
      logText: () => {},
      trackEvent: vi.fn(),
      clearTrails: () => {},
      applyGameState: () => {},
      frameOnActivePlayer: () => {},
      presentReplayEntry: (_entry, _previousState, done) => done(),
      exitArchivedReplayToMenu: () => {},
    });

    controller.onGameOverShown();
    await controller.toggleReplay();

    expect(controller.controlsSignal.value.statusText).toContain(
      'Official Bot',
    );
  });

  it('seeds archived replay from a pre-fetched timeline and starts at turn 1', () => {
    const appliedStates: string[] = [];
    const framedStates: string[] = [];
    const timeline = createTimeline(asGameId('ABCDE-m1'));
    // Caller is expected to have applied the final state before invoking
    // startArchivedReplay — that becomes the "source" state the replay
    // restores to when closed.
    const finalState = { ...createState(asGameId('ABCDE-m1')), turnNumber: 42 };

    const controller = createReplayController({
      getClientContext: () => ({
        state: 'gameOver',
        isLocalGame: false,
        gameCode: 'ABCDE',
        gameState: finalState,
      }),
      fetchReplay: async () => null,
      showToast: () => {},
      logText: () => {},
      trackEvent: vi.fn(),
      clearTrails: () => {},
      applyGameState: (state) => {
        appliedStates.push(`${state.gameId}#t${state.turnNumber}`);
      },
      frameOnActivePlayer: (state) => {
        framedStates.push(state.gameId);
      },
      presentReplayEntry: (_entry, _previousState, done) => done(),
      exitArchivedReplayToMenu: () => {},
    });

    controller.startArchivedReplay(timeline);

    // First timeline entry is turn 1; controller should have applied and
    // framed on it.
    expect(appliedStates).toEqual(['ABCDE-m1#t1']);
    expect(framedStates).toEqual(['ABCDE-m1']);
    expect(controller.controlsSignal.value).toMatchObject({
      available: true,
      active: true,
      statusText: 'Turn 1 · P1 ASTROGATION',
      speed: 1,
      progress: 0,
      turnLabel: 'Turn 1/2',
    });
  });

  it('cycles playback speed through 0.5x/1x/2x/4x', () => {
    const timeline = createTimeline(asGameId('ABCDE-m1'));
    const controller = createReplayController({
      getClientContext: () => ({
        state: 'gameOver',
        isLocalGame: false,
        gameCode: 'ABCDE',
        gameState: createState(asGameId('ABCDE-m1')),
      }),
      fetchReplay: async () => null,
      showToast: () => {},
      logText: () => {},
      trackEvent: vi.fn(),
      clearTrails: () => {},
      applyGameState: () => {},
      frameOnActivePlayer: () => {},
      presentReplayEntry: (_entry, _previousState, done) => done(),
      exitArchivedReplayToMenu: () => {},
    });

    controller.startArchivedReplay(timeline);
    expect(controller.controlsSignal.value.speed).toBe(1);

    controller.cycleSpeed();
    expect(controller.controlsSignal.value.speed).toBe(2);

    controller.cycleSpeed();
    expect(controller.controlsSignal.value.speed).toBe(4);

    controller.cycleSpeed();
    expect(controller.controlsSignal.value.speed).toBe(0.5);

    controller.cycleSpeed();
    expect(controller.controlsSignal.value.speed).toBe(1);
  });

  it('exits archived replay back to matches instead of restoring the final state in place', () => {
    const applyGameState = vi.fn();
    const exitArchivedReplayToMenu = vi.fn();
    const timeline = createTimeline(asGameId('ABCDE-m1'));

    const controller = createReplayController({
      getClientContext: () => ({
        state: 'gameOver',
        isLocalGame: false,
        gameCode: 'ABCDE',
        gameState: { ...createState(asGameId('ABCDE-m1')), turnNumber: 42 },
      }),
      fetchReplay: async () => null,
      showToast: () => {},
      logText: () => {},
      trackEvent: vi.fn(),
      clearTrails: () => {},
      applyGameState,
      frameOnActivePlayer: () => {},
      presentReplayEntry: (_entry, _previousState, done) => done(),
      exitArchivedReplayToMenu,
    });

    controller.startArchivedReplay(timeline);
    applyGameState.mockClear();

    controller.exitReplay();

    expect(exitArchivedReplayToMenu).toHaveBeenCalledOnce();
    expect(applyGameState).not.toHaveBeenCalled();
    expect(controller.controlsSignal.value.active).toBe(false);
  });

  it('shows a toast and does nothing for an empty archived timeline', () => {
    const toastCalls: Array<{ message: string; type: string }> = [];
    const applied: string[] = [];
    const emptyTimeline = {
      ...createTimeline(asGameId('ABCDE-m1')),
      entries: [],
    };

    const controller = createReplayController({
      getClientContext: () => ({
        state: 'gameOver',
        isLocalGame: false,
        gameCode: 'ABCDE',
        gameState: createState(asGameId('ABCDE-m1')),
      }),
      fetchReplay: async () => null,
      showToast: (message, type) => {
        toastCalls.push({ message, type });
      },
      logText: () => {},
      trackEvent: vi.fn(),
      clearTrails: () => {},
      applyGameState: (state) => applied.push(state.gameId),
      frameOnActivePlayer: () => {},
      presentReplayEntry: (_entry, _previousState, done) => done(),
      exitArchivedReplayToMenu: () => {},
    });

    controller.startArchivedReplay(emptyTimeline);

    expect(toastCalls).toHaveLength(1);
    expect(toastCalls[0].type).toBe('error');
    expect(toastCalls[0].message).toBe(TOAST.sessionController.replayNoEntries);
    expect(applied).toHaveLength(0);
  });

  it('logs replay outcome without duplicating it as a toast', () => {
    const toastCalls: Array<{ message: string; type: string }> = [];
    const logCalls: Array<{ text: string; cssClass?: string }> = [];
    const timeline = createTimeline(asGameId('ABCDE-m1'));
    timeline.entries[1] = {
      ...timeline.entries[1],
      message: {
        type: 'stateUpdate',
        state: {
          ...timeline.entries[1].message.state,
          outcome: { winner: 1, reason: 'Fleet eliminated!' },
        },
      },
    };

    const controller = createReplayController({
      getClientContext: () => ({
        state: 'gameOver',
        isLocalGame: false,
        gameCode: 'ABCDE',
        gameState: createState(asGameId('ABCDE-m1')),
      }),
      fetchReplay: async () => null,
      showToast: (message, type) => {
        toastCalls.push({ message, type });
      },
      logText: (text, cssClass) => {
        logCalls.push({ text, cssClass });
      },
      trackEvent: vi.fn(),
      clearTrails: () => {},
      applyGameState: () => {},
      frameOnActivePlayer: () => {},
      presentReplayEntry: (_entry, _previousState, done) => done(),
      exitArchivedReplayToMenu: () => {},
    });

    controller.startArchivedReplay(timeline);
    controller.stepReplay('next');

    expect(logCalls).toContainEqual({
      text: 'Replay ended — Player 2 wins: Fleet eliminated!',
      cssClass: 'log-status',
    });
    expect(toastCalls).toHaveLength(0);
  });

  it('tracks replay engagement for open, speed change, early exit, and completion', async () => {
    const trackEvent = vi.fn();
    const timeline = createTimeline(asGameId('ABCDE-m1'));
    const controller = createReplayController({
      getClientContext: () => ({
        state: 'gameOver',
        isLocalGame: false,
        gameCode: 'ABCDE',
        gameState: createState(asGameId('ABCDE-m2')),
      }),
      fetchReplay: async () => timeline,
      showToast: () => {},
      logText: () => {},
      trackEvent,
      clearTrails: () => {},
      applyGameState: () => {},
      frameOnActivePlayer: () => {},
      presentReplayEntry: (_entry, _previousState, done) => done(),
      exitArchivedReplayToMenu: () => {},
    });

    controller.onGameOverShown();
    await controller.toggleReplay();
    controller.cycleSpeed();
    await controller.toggleReplay();
    await controller.toggleReplay();
    controller.stepReplay('end');

    expect(trackEvent).toHaveBeenCalledWith('match_replay_opened', {
      gameId: 'ABCDE-m1',
      roomCode: 'ABCDE',
      matchNumber: 1,
      scenario: 'duel',
      source: 'postgame',
    });
    expect(trackEvent).toHaveBeenCalledWith('replay_speed_changed', {
      speed: 2,
    });
    expect(trackEvent).toHaveBeenCalledWith('replay_exited_early', {
      gameId: 'ABCDE-m1',
      roomCode: 'ABCDE',
      matchNumber: 1,
      scenario: 'duel',
      atIndex: 0,
      atTurn: 1,
      progress: 0,
      source: 'postgame',
    });
    expect(trackEvent).toHaveBeenCalledWith('replay_reached_end', {
      gameId: 'ABCDE-m1',
      roomCode: 'ABCDE',
      matchNumber: 1,
      scenario: 'duel',
      atIndex: 1,
      atTurn: 2,
      progress: 1,
      source: 'postgame',
    });
  });

  it('exposes Back to Summary on post-game replays without tearing down the match session', async () => {
    const applyGameState = vi.fn();
    const exitArchivedReplayToMenu = vi.fn();
    const timeline = createTimeline(asGameId('ABCDE-m1'));
    const endState = { ...createState(asGameId('ABCDE-m1')), turnNumber: 9 };

    const controller = createReplayController({
      getClientContext: () => ({
        state: 'gameOver',
        isLocalGame: false,
        gameCode: 'ABCDE',
        gameState: endState,
      }),
      fetchReplay: async () => timeline,
      showToast: () => {},
      logText: () => {},
      trackEvent: vi.fn(),
      clearTrails: () => {},
      applyGameState,
      frameOnActivePlayer: () => {},
      presentReplayEntry: (_entry, _previousState, done) => done(),
      exitArchivedReplayToMenu,
    });

    controller.onGameOverShown();
    await controller.toggleReplay();
    expect(controller.controlsSignal.value.active).toBe(true);
    expect(controller.controlsSignal.value.canReturnToSummary).toBe(true);

    applyGameState.mockClear();
    controller.returnToSummary();

    expect(controller.controlsSignal.value.active).toBe(false);
    expect(controller.controlsSignal.value.canReturnToSummary).toBe(false);
    expect(exitArchivedReplayToMenu).not.toHaveBeenCalled();
    expect(applyGameState).toHaveBeenCalledWith(endState);
  });
});
