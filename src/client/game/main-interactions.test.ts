import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asGameId } from '../../shared/ids';
import { buildSolarSystemMap } from '../../shared/map-data';
import type { GameCommand } from './commands';
import { createMainInteractionController } from './main-interactions';
import type { MainNetworkDeps } from './main-session-network';
import type { GameTransport } from './transport';

const mocks = vi.hoisted(() => ({
  dispatchGameCommand: vi.fn(),
  keyboardActionToCommand: vi.fn(),
  interpretInput: vi.fn(),
  resolveUIEventPlan: vi.fn(),
  beginJoinGameFromMain: vi.fn(),
  beginSpectateGameFromMain: vi.fn(),
  startLocalGameFromMain: vi.fn(),
}));

vi.mock('./command-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./command-router')>();

  return {
    ...actual,
    dispatchGameCommand: mocks.dispatchGameCommand,
  };
});

vi.mock('./commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./commands')>();

  return {
    ...actual,
    keyboardActionToCommand: mocks.keyboardActionToCommand,
  };
});

vi.mock('./input-events', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./input-events')>();

  return {
    ...actual,
    interpretInput: mocks.interpretInput,
  };
});

vi.mock('./ui-event-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ui-event-router')>();

  return {
    ...actual,
    resolveUIEventPlan: mocks.resolveUIEventPlan,
  };
});

vi.mock('./main-session-network', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./main-session-network')>();

  return {
    ...actual,
    beginJoinGameFromMain: mocks.beginJoinGameFromMain,
    beginSpectateGameFromMain: mocks.beginSpectateGameFromMain,
    startLocalGameFromMain: mocks.startLocalGameFromMain,
  };
});

const createTransport = (): GameTransport => ({
  submitAstrogation: vi.fn(),
  submitCombat: vi.fn(),
  submitSingleCombat: vi.fn(),
  endCombat: vi.fn(),
  submitOrdnance: vi.fn(),
  submitEmplacement: vi.fn(),
  submitFleetReady: vi.fn(),
  submitLogistics: vi.fn(),
  submitSurrender: vi.fn(),
  skipOrdnance: vi.fn(),
  skipCombat: vi.fn(),
  skipLogistics: vi.fn(),
  beginCombat: vi.fn(),
  requestRematch: vi.fn(),
  sendChat: vi.fn(),
});

const createController = () => {
  let currentState:
    | 'menu'
    | 'connecting'
    | 'waitingForOpponent'
    | 'playing_astrogation'
    | 'playing_fleetBuilding'
    | 'playing_movementAnim' = 'playing_astrogation';
  let currentGameState = { gameId: asGameId('GAME1') } as object | null;
  const transport = createTransport();
  const planningState = {
    id: 'planning-state',
    selectedShipId: null as string | null,
    burns: new Map<string, number | null>(),
  };
  const mainNetworkDeps = { id: 'network-deps' } as unknown as MainNetworkDeps;
  const ctx = {
    stateSignal: { peek: vi.fn(() => currentState) },
    gameStateSignal: { peek: vi.fn(() => currentGameState) },
    logisticsStateSignal: { peek: vi.fn(() => null) },
    planningState,
    playerId: 0,
    transport,
    isLocalGame: false,
    onboardingEntry: null as 'training' | 'post_training' | null,
    trainingMovementFeedback: null as string | null,
  };
  const actionDeps = {
    astrogationDeps: { id: 'astrogation-deps' },
    combatDeps: { id: 'combat-deps' },
    ordnanceDeps: { id: 'ordnance-deps' },
  };
  const ui = {
    overlay: {
      showToast: vi.fn(),
    },
    log: {
      toggle: vi.fn(),
    },
    showFleetWaiting: vi.fn(),
    toggleHelpOverlay: vi.fn(),
  };
  const renderer = {
    centerOnHex: vi.fn(),
    camera: {
      pan: vi.fn(),
      zoomAt: vi.fn(),
    },
  };
  const camera = {
    cycleShip: vi.fn(),
    focusNearestEnemy: vi.fn(),
    focusOwnFleet: vi.fn(),
  };
  const hud = {
    updateSoundButton: vi.fn(),
  };
  const replayController = {
    controlsSignal: {
      peek: vi.fn(() => ({ active: false, canReturnToSummary: false })),
    },
    selectMatch: vi.fn(),
    toggleReplay: vi.fn(async () => {}),
    returnToSummary: vi.fn(),
    exitReplay: vi.fn(),
    togglePlay: vi.fn(),
    stepReplay: vi.fn(),
    cycleSpeed: vi.fn(),
  };
  const sessionApi = {
    createGame: vi.fn(),
    startQuickMatch: vi.fn(async () => {}),
    cancelQuickMatch: vi.fn(),
  };
  const setAIDifficulty = vi.fn();
  const resetTutorial = vi.fn();
  const onTutorialGameplayAction = vi.fn();
  const exitToMenu = vi.fn();
  const trackEvent = vi.fn();

  const deps = {
    canvas: {
      clientWidth: 800,
      clientHeight: 600,
    } as Pick<HTMLCanvasElement, 'clientWidth' | 'clientHeight'>,
    map: buildSolarSystemMap(),
    ctx,
    actionDeps,
    ui,
    renderer,
    camera,
    hud,
    replayController,
    sessionApi,
    mainNetworkDeps,
    setAIDifficulty,
    resetTutorial,
    onTutorialGameplayAction,
    exitToMenu,
    trackEvent,
  };

  return {
    controller: createMainInteractionController(
      deps as unknown as Parameters<typeof createMainInteractionController>[0],
    ),
    deps,
    transport,
    mainNetworkDeps,
    planningState,
    setState: (
      state:
        | 'menu'
        | 'connecting'
        | 'waitingForOpponent'
        | 'playing_astrogation'
        | 'playing_fleetBuilding'
        | 'playing_movementAnim',
    ) => {
      currentState = state;
    },
    setGameState: (state: object | null) => {
      currentGameState = state;
    },
  };
};

describe('main-interactions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dispatchGameCommand.mockReset();
  });

  it('emits deduplicated first-turn comprehension milestones after successful commands', () => {
    const { controller, deps, planningState, setGameState } =
      createController();
    setGameState({
      gameId: asGameId('GAME1'),
      turnNumber: 1,
      scenario: 'biplanetary',
      ships: [{ id: 'ship-0', owner: 0 }],
    });
    mocks.dispatchGameCommand.mockImplementation((_routerDeps, command) => {
      if (command.type === 'selectShip') {
        planningState.selectedShipId = command.shipId;
      }
      if (command.type === 'setBurnDirection' && command.direction !== null) {
        planningState.burns.set(
          command.shipId ?? planningState.selectedShipId ?? '',
          command.direction,
        );
      }
      if (command.type === 'undoBurn' && planningState.selectedShipId) {
        planningState.burns.delete(planningState.selectedShipId);
      }
    });

    controller.dispatch({ type: 'selectShip', shipId: 'ship-0' });
    controller.dispatch({ type: 'selectShip', shipId: 'ship-0' });
    controller.dispatch({ type: 'setBurnDirection', direction: 2 });
    controller.dispatch({ type: 'undoBurn' });
    controller.dispatch({ type: 'toggleHelp' });
    controller.dispatch({ type: 'toggleHelp' });
    controller.dispatch({ type: 'confirmOrders' });

    expect(
      deps.trackEvent.mock.calls
        .filter(([event]) => event === 'first_turn_action')
        .map(([, props]) => props),
    ).toEqual(
      [
        'ship_selected',
        'burn_planned',
        'undo_used',
        'help_opened',
        'orders_confirmed',
      ].map((action) => ({
        action,
        scenario: 'biplanetary',
        mode: 'multiplayer',
      })),
    );
  });

  it('builds live command-router deps and fleet-ready callbacks', () => {
    const {
      controller,
      deps,
      transport,
      planningState,
      setState,
      setGameState,
    } = createController();
    const purchases = [{ kind: 'ship', shipType: 'frigate' }] as const;

    controller.dispatch({ type: 'confirmOrders' });

    expect(mocks.dispatchGameCommand).toHaveBeenCalledWith(expect.any(Object), {
      type: 'confirmOrders',
    });

    const routerDeps = mocks.dispatchGameCommand.mock.calls[0]?.[0];
    if (!routerDeps) {
      throw new Error('Expected command-router deps');
    }

    expect(routerDeps.ctx.getState()).toBe('playing_astrogation');
    setState('playing_fleetBuilding');
    expect(routerDeps.ctx.getState()).toBe('playing_fleetBuilding');
    expect(routerDeps.ctx.getGameState()).toEqual({
      gameId: asGameId('GAME1'),
    });
    expect(routerDeps.ctx.getPlayerId()).toBe(0);
    expect(routerDeps.ctx.getTransport()).toBe(transport);
    expect(routerDeps.ctx.planningState).toBe(planningState);

    routerDeps.sendFleetReady(purchases);
    expect(transport.submitFleetReady).toHaveBeenCalledWith(purchases);
    expect(deps.ui.showFleetWaiting).toHaveBeenCalledOnce();

    setState('menu');
    setGameState(null);
    routerDeps.sendFleetReady(purchases);
    expect(transport.submitFleetReady).toHaveBeenCalledTimes(1);

    routerDeps.sendRematch();
    routerDeps.exitToMenu();
    routerDeps.toggleHelp();
    routerDeps.updateSoundButton();
    expect(transport.requestRematch).toHaveBeenCalledOnce();
    expect(deps.exitToMenu).toHaveBeenCalledOnce();
    expect(deps.ui.toggleHelpOverlay).toHaveBeenCalledOnce();
    expect(deps.hud.updateSoundButton).toHaveBeenCalledOnce();
  });

  it('dispatches interpreted input and mapped keyboard commands', () => {
    const { controller, deps, setState } = createController();
    const clickEvent = {
      type: 'clickHex',
      hex: { q: 1, r: 2 },
    } as const;
    const interpretedCommands: GameCommand[] = [
      { type: 'confirmOrders' },
      { type: 'toggleHelp' },
    ];

    setState('playing_movementAnim');
    controller.handleInput(clickEvent);
    expect(mocks.interpretInput).not.toHaveBeenCalled();

    setState('playing_astrogation');
    mocks.interpretInput.mockReturnValue(interpretedCommands);
    controller.handleInput(clickEvent);

    expect(mocks.interpretInput).toHaveBeenCalledWith(
      clickEvent,
      { gameId: asGameId('GAME1') },
      'astrogation',
      deps.map,
      0,
      deps.ctx.planningState,
    );
    expect(mocks.dispatchGameCommand).toHaveBeenNthCalledWith(
      1,
      expect.any(Object),
      interpretedCommands[0],
    );
    expect(mocks.dispatchGameCommand).toHaveBeenNthCalledWith(
      2,
      expect.any(Object),
      interpretedCommands[1],
    );

    mocks.keyboardActionToCommand.mockReturnValueOnce(null);
    mocks.keyboardActionToCommand.mockReturnValueOnce({
      type: 'requestRematch',
    });
    controller.handleKeyboardAction({ kind: 'none', preventDefault: false });
    controller.handleKeyboardAction({
      kind: 'toggleHelp',
      preventDefault: false,
    });

    expect(mocks.dispatchGameCommand).toHaveBeenCalledTimes(3);
    expect(mocks.dispatchGameCommand).toHaveBeenLastCalledWith(
      expect.any(Object),
      { type: 'requestRematch' },
    );
  });

  it('runs exitToMenu after cancelQuickMatch when still outside menu', () => {
    const { controller, deps, setState } = createController();
    mocks.resolveUIEventPlan.mockReturnValue({ kind: 'cancelQuickMatch' });
    setState('waitingForOpponent');
    deps.sessionApi.cancelQuickMatch.mockImplementation(() => {
      /* no-op: e.g. private-room cancel, not an active ticket */
    });

    controller.handleUIEvent({ type: 'cancelQuickMatch' });

    expect(deps.sessionApi.cancelQuickMatch).toHaveBeenCalledOnce();
    expect(deps.exitToMenu).toHaveBeenCalledOnce();
  });

  it('skips exitToMenu when cancelQuickMatch already returns to menu', () => {
    const { controller, deps, setState } = createController();
    mocks.resolveUIEventPlan.mockReturnValue({ kind: 'cancelQuickMatch' });
    setState('waitingForOpponent');
    deps.sessionApi.cancelQuickMatch.mockImplementation(() => {
      setState('menu');
    });

    controller.handleUIEvent({ type: 'cancelQuickMatch' });

    expect(deps.sessionApi.cancelQuickMatch).toHaveBeenCalledOnce();
    expect(deps.exitToMenu).not.toHaveBeenCalled();
  });

  it('delegates join, spectate, and toast helpers', () => {
    const { controller, deps, mainNetworkDeps } = createController();

    controller.joinGame('ROOM1', 'token');
    controller.spectateGame('ROOM2');
    controller.showToast('Saved');

    expect(mocks.beginJoinGameFromMain).toHaveBeenCalledWith(
      mainNetworkDeps,
      'ROOM1',
      'token',
    );
    expect(mocks.beginSpectateGameFromMain).toHaveBeenCalledWith(
      mainNetworkDeps,
      'ROOM2',
    );
    expect(deps.ui.overlay.showToast).toHaveBeenCalledWith('Saved', 'info');
  });

  it('suppresses timed toasts but preserves errors during Training Flight', () => {
    const { controller, deps } = createController();
    deps.ctx.onboardingEntry = 'training';

    controller.showToast('Saved', 'success');
    controller.showToast('Helpful hint', 'info');
    controller.showToast('Something failed', 'error');

    expect(deps.ui.overlay.showToast).toHaveBeenCalledTimes(1);
    expect(deps.ui.overlay.showToast).toHaveBeenCalledWith(
      'Something failed',
      'error',
    );
  });

  it('resets tutorial progress before starting a training flight', () => {
    const { controller, deps, mainNetworkDeps } = createController();
    mocks.resolveUIEventPlan.mockReturnValueOnce({
      kind: 'startSinglePlayer',
      scenario: 'biplanetary',
      difficulty: 'easy',
      training: true,
    });

    controller.handleUIEvent({
      type: 'startSinglePlayer',
      scenario: 'biplanetary',
      difficulty: 'easy',
      training: true,
    });

    expect(deps.resetTutorial).toHaveBeenCalledOnce();
    expect(deps.ctx.onboardingEntry).toBe('training');
    expect(deps.trackEvent).toHaveBeenCalledWith('scenario_selected', {
      scenario: 'biplanetary',
      from: 'ai',
      difficulty: 'easy',
      entry: 'training',
    });
    expect(deps.setAIDifficulty).toHaveBeenCalledWith('easy');
    expect(mocks.startLocalGameFromMain).toHaveBeenCalledWith(
      mainNetworkDeps,
      'biplanetary',
      {
        title: 'Training Flight',
        description:
          'A guided Easy Bi-Planetary mission. Follow the prompts to plot burns and land on the enemy world before the AI.',
      },
    );
  });

  it('attributes the first mission launched after Training Flight', () => {
    const { controller, deps, mainNetworkDeps } = createController();
    deps.ctx.onboardingEntry = 'post_training';
    mocks.resolveUIEventPlan.mockReturnValueOnce({
      kind: 'startSinglePlayer',
      scenario: 'duel',
      difficulty: 'easy',
    });

    controller.handleUIEvent({
      type: 'startSinglePlayer',
      scenario: 'duel',
      difficulty: 'easy',
    });

    expect(deps.trackEvent).toHaveBeenCalledWith('scenario_selected', {
      scenario: 'duel',
      from: 'ai',
      difficulty: 'easy',
      entry: 'post_training',
    });
    expect(mocks.startLocalGameFromMain).toHaveBeenCalledWith(
      mainNetworkDeps,
      'duel',
    );
  });

  it('routes UI event plans to session, replay, chat, tracking, and commands', async () => {
    const { controller, deps, mainNetworkDeps, transport } = createController();

    mocks.resolveUIEventPlan
      .mockReturnValueOnce({ kind: 'createGame', scenario: 'duel' })
      .mockReturnValueOnce({
        kind: 'startSinglePlayer',
        scenario: 'escape',
        difficulty: 'hard',
      })
      .mockReturnValueOnce({
        kind: 'joinGame',
        code: 'ROOM3',
        playerToken: 'player-token',
      })
      .mockReturnValueOnce({
        kind: 'command',
        command: { type: 'exitToMenu' },
      })
      .mockReturnValueOnce({
        kind: 'selectReplayMatch',
        direction: 'prev',
      })
      .mockReturnValueOnce({ kind: 'toggleReplay' })
      .mockReturnValueOnce({ kind: 'exitReplay' })
      .mockReturnValueOnce({
        kind: 'replayNav',
        direction: 'end',
      })
      .mockReturnValueOnce({
        kind: 'sendChat',
        text: 'hello',
      })
      .mockReturnValueOnce({
        kind: 'trackOnly',
        event: 'scenario_browsed',
      });

    controller.handleUIEvent({ type: 'selectScenario', scenario: 'duel' });
    controller.handleUIEvent({
      type: 'startSinglePlayer',
      scenario: 'escape',
      difficulty: 'hard',
    });
    controller.handleUIEvent({
      type: 'join',
      code: 'ROOM3',
      playerToken: 'player-token',
    });
    controller.handleUIEvent({ type: 'confirm' });
    controller.handleUIEvent({ type: 'replayMatchPrev' });
    controller.handleUIEvent({ type: 'toggleReplay' });
    controller.handleUIEvent({ type: 'exitReplay' });
    controller.handleUIEvent({ type: 'replayEnd' });
    controller.handleUIEvent({ type: 'chat', text: 'hello' });
    controller.handleUIEvent({ type: 'browseScenarios' });
    await Promise.resolve();

    expect(deps.sessionApi.createGame).toHaveBeenCalledWith('duel');
    expect(deps.setAIDifficulty).toHaveBeenCalledWith('hard');
    expect(mocks.startLocalGameFromMain).toHaveBeenCalledWith(
      mainNetworkDeps,
      'escape',
    );
    expect(mocks.beginJoinGameFromMain).toHaveBeenCalledWith(
      mainNetworkDeps,
      'ROOM3',
      'player-token',
    );
    expect(mocks.dispatchGameCommand).toHaveBeenCalledWith(expect.any(Object), {
      type: 'exitToMenu',
    });
    expect(deps.replayController.selectMatch).toHaveBeenCalledWith('prev');
    expect(deps.replayController.toggleReplay).toHaveBeenCalledOnce();
    expect(deps.replayController.exitReplay).toHaveBeenCalledOnce();
    expect(deps.replayController.stepReplay).toHaveBeenCalledWith('end');
    expect(transport.sendChat).toHaveBeenCalledWith('hello');
    expect(deps.trackEvent).toHaveBeenCalledWith('scenario_browsed');
    // scenario_selected must fire *before* the scenario-specific action
    // so a bailout in the waiting room or a bad create still leaves the
    // intent event recorded. Both menu paths (private match, Play vs AI)
    // emit it with a `from` discriminator so analytics can distinguish.
    expect(deps.trackEvent).toHaveBeenCalledWith('scenario_selected', {
      scenario: 'duel',
      from: 'private',
    });
    expect(deps.trackEvent).toHaveBeenCalledWith('scenario_selected', {
      scenario: 'escape',
      from: 'ai',
      difficulty: 'hard',
    });
  });

  it('fires tutorial gameplay actions on turns 2+ and returns post-game replays to summary', () => {
    const { controller, deps, setGameState } = createController();
    setGameState({
      gameId: asGameId('GAME3'),
      scenario: 'biplanetary',
      turnNumber: 3,
      ships: [],
    });

    controller.dispatch({ type: 'confirmOrders' });
    expect(deps.onTutorialGameplayAction).toHaveBeenCalledWith(
      'orders_confirmed',
    );
    expect(deps.trackEvent).not.toHaveBeenCalledWith(
      'first_turn_action',
      expect.anything(),
    );

    deps.replayController.controlsSignal.peek.mockReturnValue({
      active: true,
      canReturnToSummary: true,
    });
    mocks.resolveUIEventPlan.mockReturnValueOnce({
      kind: 'command',
      command: { type: 'exitToMenu' },
    });
    controller.handleUIEvent({ type: 'exit' });
    expect(deps.replayController.returnToSummary).toHaveBeenCalledOnce();
    expect(deps.replayController.exitReplay).not.toHaveBeenCalled();
  });
});
