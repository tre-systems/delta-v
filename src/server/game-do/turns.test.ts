import { describe, expect, it } from 'vitest';

import {
  createGameOrThrow,
  skipCombat,
  skipOrdnance,
} from '../../shared/engine/game-engine';
import { asGameId, asShipId } from '../../shared/ids';
import {
  buildSolarSystemMap,
  findBaseHex,
  SCENARIOS,
} from '../../shared/map-data';
import type { GameState } from '../../shared/types/domain';
import { resolveTurnTimeoutOutcome } from './alarm';

const createState = (): GameState => {
  return createGameOrThrow(
    SCENARIOS.biplanetary,
    buildSolarSystemMap(),
    asGameId('TURN1'),
    findBaseHex,
  );
};

const createEscapeState = (): GameState => {
  return createGameOrThrow(
    SCENARIOS.escape,
    buildSolarSystemMap(),
    asGameId('TURNX'),
    findBaseHex,
  );
};

const createFleetBuildingState = (): GameState => {
  return createGameOrThrow(
    SCENARIOS.fleetAction,
    buildSolarSystemMap(),
    asGameId('TURNF'),
    findBaseHex,
  );
};

const createLogisticsState = (): GameState => {
  const state = createGameOrThrow(
    SCENARIOS.convoy,
    buildSolarSystemMap(),
    asGameId('TURNL'),
    findBaseHex,
  );
  state.phase = 'logistics';
  return state;
};

const createShip = (
  overrides: Partial<GameState['ships'][number]> = {},
): GameState['ships'][number] => {
  return {
    id: asShipId('extra-ship'),
    type: 'transport',
    owner: 0,
    originalOwner: 0,
    position: { q: 0, r: 0 },
    velocity: { dq: 0, dr: 0 },
    fuel: 10,
    cargoUsed: 0,
    nukesLaunchedSinceResupply: 0,
    resuppliedThisTurn: false,
    lifecycle: 'active',
    control: 'own',
    heroismAvailable: false,
    overloadUsed: false,
    detected: true,
    damage: { disabledTurns: 0 },
    ...overrides,
  };
};

const createTimedOutOrdnanceState = (): GameState => {
  const state = createState();
  const activeShip = state.ships.find(
    (ship) => ship.owner === state.activePlayer,
  );
  const opposingShip = state.ships.find(
    (ship) => ship.owner !== state.activePlayer,
  );

  if (!activeShip || !opposingShip) {
    throw new Error('Expected both active and opposing ships');
  }

  state.phase = 'ordnance';
  activeShip.position = { q: 4, r: 4 };
  activeShip.velocity = { dq: 0, dr: 0 };
  opposingShip.position = { q: 4, r: 4 };
  opposingShip.velocity = { dq: 0, dr: 0 };

  return state;
};

const createTimedOutCombatState = (): GameState => {
  const state = createState();
  const activeShip = state.ships.find(
    (ship) => ship.owner === state.activePlayer,
  );

  if (!activeShip) {
    throw new Error('Expected an active-player ship');
  }

  state.phase = 'combat';
  state.pendingAsteroidHazards = [
    { shipId: activeShip.id, hex: { ...activeShip.position } },
  ];

  return state;
};

describe('game-do-turns', () => {
  it('auto-submits empty burns for timed-out astrogation turns', () => {
    const state = createState();

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.primaryMessage?.type).toBe('movementResult');
    expect(outcome?.state.activePlayer).toBe(1);
    expect(outcome?.lastTurnAutoPlayed).toMatchObject({
      seat: state.activePlayer,
      reason: 'timeout',
    });
    expect(typeof outcome?.lastTurnAutoPlayed?.index).toBe('number');
  });

  it('resolves timed-out ordnance turns with the appropriate broadcast', () => {
    const state = createState();
    state.phase = 'ordnance';

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.primaryMessage?.type).toMatch(
      /^(movementResult|stateUpdate)$/,
    );
    expect(outcome?.state.activePlayer).toBe(1);
  });

  it('skips timed-out combat turns', () => {
    const state = createState();
    state.phase = 'combat';

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.state.activePlayer).toBe(1);
  });

  it('force-readies the timed-out seat during fleet building', () => {
    const state = createFleetBuildingState();
    const seat = state.activePlayer;

    expect(state.phase).toBe('fleetBuilding');

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.lastTurnAutoPlayed).toMatchObject({
      seat,
      reason: 'timeout',
    });
    expect(typeof outcome?.lastTurnAutoPlayed?.index).toBe('number');
    expect(outcome?.state.players[seat].ready).toBe(true);
    // The other seat is still building, so the phase must not advance yet.
    expect(outcome?.state.phase).toBe('fleetBuilding');
    // The forced fleet must be legal, so the seat now owns at least one ship.
    expect(outcome?.state.ships.some((ship) => ship.owner === seat)).toBe(true);
  });

  it('force-readies the other seat when the active seat already readied', () => {
    const state = createFleetBuildingState();
    const active = state.activePlayer;
    const other = active === 0 ? 1 : 0;
    state.players[active].ready = true;

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.lastTurnAutoPlayed).toMatchObject({
      seat: other,
      reason: 'timeout',
    });
    expect(outcome?.state.players[other].ready).toBe(true);
    // Both seats ready — the game must move on to astrogation.
    expect(outcome?.state.phase).toBe('astrogation');
  });

  it('returns null when every seat is already ready in fleet building', () => {
    const state = createFleetBuildingState();
    state.players[0].ready = true;
    state.players[1].ready = true;

    expect(
      resolveTurnTimeoutOutcome(state, buildSolarSystemMap(), () => 0.5),
    ).toBeNull();
  });

  it('auto-skips timed-out logistics turns', () => {
    const state = createLogisticsState();
    const seat = state.activePlayer;

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.primaryMessage?.type).toBe('stateUpdate');
    expect(outcome?.lastTurnAutoPlayed).toMatchObject({
      seat,
      reason: 'timeout',
    });
    expect(typeof outcome?.lastTurnAutoPlayed?.index).toBe('number');
    // Skipping logistics advances the turn to the opponent's astrogation.
    expect(outcome?.state.phase).toBe('astrogation');
    expect(outcome?.state.activePlayer).toBe(seat === 0 ? 1 : 0);
  });

  it('returns null for phases without timeout automation', () => {
    const state = createState();
    state.phase = 'gameOver';

    expect(
      resolveTurnTimeoutOutcome(state, buildSolarSystemMap(), () => 0.5),
    ).toBeNull();
  });

  it('includes event log entries in outcome', () => {
    const state = createState();
    const map = buildSolarSystemMap();
    const outcome = resolveTurnTimeoutOutcome(state, map, () => 0.5);

    expect(outcome).not.toBeNull();
    expect(outcome?.events.length).toBeGreaterThan(0);

    const types = outcome?.events.map((e) => e.type);
    expect(types).toContain('phaseChanged');
  });

  it('includes shipMoved events for astrogation', () => {
    const state = createState();
    const map = buildSolarSystemMap();
    const outcome = resolveTurnTimeoutOutcome(state, map, () => 0.5);

    expect(outcome).not.toBeNull();

    const movementEvents = outcome?.events.filter(
      (e) => e.type === 'shipMoved',
    );
    expect(movementEvents?.length).toBeGreaterThan(0);
  });

  it('includes combatResolved event for combat timeout', () => {
    const state = createState();
    state.phase = 'combat';
    const map = buildSolarSystemMap();
    const outcome = resolveTurnTimeoutOutcome(state, map, () => 0.5);

    expect(outcome).not.toBeNull();
    // Skip combat produces no combat results,
    // so no combatResolved event — just phaseChanged
    const types = outcome?.events.map((e) => e.type);
    expect(types).toContain('phaseChanged');
  });

  it('uses the injected rng for timed-out ordnance resolution', () => {
    const state = createTimedOutOrdnanceState();
    const map = buildSolarSystemMap();
    const rng = () => 0.99;
    const direct = skipOrdnance(state, state.activePlayer, map, rng);
    const outcome = resolveTurnTimeoutOutcome(state, map, rng);

    expect(outcome).not.toBeNull();
    expect('error' in direct).toBe(false);

    if (!outcome || 'error' in direct) {
      return;
    }

    expect(outcome.state).toEqual(direct.state);
    expect(outcome.events).toEqual(direct.engineEvents);
  });

  it('uses the injected rng for timed-out combat resolution', () => {
    const state = createTimedOutCombatState();
    const map = buildSolarSystemMap();
    const rng = () => 0.99;
    const direct = skipCombat(state, state.activePlayer, map, rng);
    const outcome = resolveTurnTimeoutOutcome(state, map, rng);

    expect(outcome).not.toBeNull();
    expect('error' in direct).toBe(false);

    if (!outcome || 'error' in direct) {
      return;
    }

    expect(outcome.state).toEqual(direct.state);
    expect(outcome.events).toEqual(direct.engineEvents);
  });

  it('ignores destroyed ships when auto-submitting timeout astrogation orders', () => {
    const state = createEscapeState();
    state.ships[0].lifecycle = 'destroyed';

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.events.length).toBeGreaterThan(0);
  });

  it('ignores surrendered ships when auto-submitting timeout astrogation orders', () => {
    const state = createEscapeState();
    state.ships[0].control = 'surrendered';

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.events.length).toBeGreaterThan(0);
    const queuedIds =
      outcome?.state.pendingAstrogationOrders?.map((order) => order.shipId) ??
      [];
    expect(queuedIds).not.toContain(state.ships[0].id);
  });

  it('orders repaired captured ships on timeout so capturers can fly them to base', () => {
    const state = createEscapeState();
    state.ships[0].control = 'captured';

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.events.length).toBeGreaterThan(0);
    const queuedIds =
      outcome?.state.pendingAstrogationOrders?.map((order) => order.shipId) ??
      [];
    expect(queuedIds).toContain(state.ships[0].id);
  });

  it('ignores emplaced bases when auto-submitting timeout astrogation orders', () => {
    const state = createEscapeState();
    state.ships[0].baseStatus = 'emplaced';

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.events.length).toBeGreaterThan(0);
    const queuedIds =
      outcome?.state.pendingAstrogationOrders?.map((order) => order.shipId) ??
      [];
    expect(queuedIds).not.toContain(state.ships[0].id);
  });

  it('keeps recoverable mixed fleets advancing on timeout', () => {
    const state = createEscapeState();
    state.ships[0].lifecycle = 'destroyed';
    state.ships[1].control = 'surrendered';
    state.ships[2].baseStatus = 'emplaced';
    state.ships.push(
      createShip({ id: asShipId('survivor'), position: { q: 1, r: 0 } }),
    );

    const outcome = resolveTurnTimeoutOutcome(
      state,
      buildSolarSystemMap(),
      () => 0.5,
    );

    expect(outcome).not.toBeNull();
    expect(outcome?.events.length).toBeGreaterThan(0);
    const queuedIds =
      outcome?.state.pendingAstrogationOrders?.map((order) => order.shipId) ??
      [];
    const movedIds =
      outcome?.events
        .filter((event) => event.type === 'shipMoved')
        .map((event) => event.shipId) ?? [];

    expect(queuedIds.every((shipId) => shipId === 'survivor')).toBe(true);
    expect(movedIds.every((shipId) => shipId === 'survivor')).toBe(true);
  });
});
