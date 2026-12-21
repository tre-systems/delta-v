import { describe, expect, it } from 'vitest';
import { asGameId, asShipId } from '../ids';
import { buildSolarSystemMap, findBaseHex } from '../map-data';
import type { GameState, Ship, SolarSystemMap } from '../types';
import { resolveMovementPhase } from './resolve-movement';

const openMap: SolarSystemMap = {
  hexes: new Map(),
  bodies: [],
  bounds: { minQ: -50, maxQ: 50, minR: -50, maxR: 50 },
};

const makeShip = (overrides: Partial<Ship> = {}): Ship => ({
  id: asShipId('ship0'),
  type: 'corvette',
  owner: 0,
  originalOwner: 0,
  position: { q: 0, r: 0 },
  velocity: { dq: 0, dr: 0 },
  fuel: 20,
  cargoUsed: 0,
  resuppliedThisTurn: false,
  lifecycle: 'active' as const,
  control: 'own' as const,
  heroismAvailable: false,
  overloadUsed: false,
  nukesLaunchedSinceResupply: 0,
  detected: true,
  damage: { disabledTurns: 0 },
  pendingGravityEffects: [],
  ...overrides,
});

const makeState = (overrides: Partial<GameState> = {}): GameState => ({
  gameId: asGameId('TEST'),
  scenario: 'grandTour',
  // combatDisabled forces the engine to resolve movement immediately
  // rather than queue up an ordnance phase, so the test can assert
  // post-movement state in one call.
  scenarioRules: { combatDisabled: true },
  escapeMoralVictoryAchieved: false,
  turnNumber: 1,
  phase: 'astrogation',
  activePlayer: 0,
  ships: [makeShip()],
  ordnance: [],
  pendingAstrogationOrders: null,
  pendingAsteroidHazards: [],
  destroyedAsteroids: [],
  destroyedBases: [],
  players: [
    {
      connected: true,
      ready: true,
      targetBody: '',
      homeBody: 'Mars',
      bases: [],
      escapeWins: false,
    },
    {
      connected: true,
      ready: true,
      targetBody: '',
      homeBody: 'Venus',
      bases: [],
      escapeWins: false,
    },
  ],
  outcome: null,
  ...overrides,
});

describe('resolveMovementPhase: disabled-ship burn suppression', () => {
  it('flags burnCancelledByDisable on the movement when a disabled ship queued a burn', () => {
    const state = makeState({
      ships: [makeShip({ damage: { disabledTurns: 2 } })],
    });
    state.pendingAstrogationOrders = [
      { shipId: asShipId('ship0'), burn: 0, overload: null },
    ];
    const result = resolveMovementPhase(state, 0, openMap, Math.random);
    expect(result.movements).toHaveLength(1);
    expect(result.movements[0].burnCancelledByDisable).toBe(true);
    // The burn must have been silently nulled: ship drifts with 0 fuel
    // spent rather than accelerating in the queued direction.
    expect(result.movements[0].fuelSpent).toBe(0);
  });

  it('does not set burnCancelledByDisable when a disabled ship queued a null burn', () => {
    const state = makeState({
      ships: [makeShip({ damage: { disabledTurns: 1 } })],
    });
    state.pendingAstrogationOrders = [
      { shipId: asShipId('ship0'), burn: null, overload: null },
    ];
    const result = resolveMovementPhase(state, 0, openMap, Math.random);
    expect(result.movements[0].burnCancelledByDisable).toBeUndefined();
  });

  it('does not set burnCancelledByDisable for a healthy ship whose burn lands', () => {
    const state = makeState();
    state.pendingAstrogationOrders = [
      { shipId: asShipId('ship0'), burn: 0, overload: null },
    ];
    const result = resolveMovementPhase(state, 0, openMap, Math.random);
    expect(result.movements[0].burnCancelledByDisable).toBeUndefined();
    expect(result.movements[0].fuelSpent).toBe(1);
  });
});

describe('resolveMovementPhase: auto-land gating and surrendered suppression', () => {
  it('does not auto-land an empty ship when targetWinRequiresPassengers is true', () => {
    const map = buildSolarSystemMap();
    const marsBase = findBaseHex(map, 'Mars');
    if (!marsBase) throw new Error('expected Mars base');
    const orbitingEmptyEscort = makeShip({
      id: asShipId('escort'),
      position: { q: marsBase.q, r: marsBase.r + 1 },
      velocity: { dq: 0, dr: -1 },
      passengersAboard: 0,
      pendingGravityEffects: [
        {
          hex: { q: marsBase.q, r: marsBase.r + 1 },
          direction: 3,
          bodyName: 'Mars',
          strength: 'full',
          ignored: false,
        },
      ],
    });
    const state = makeState({
      scenarioRules: {
        combatDisabled: true,
        passengerRescueEnabled: true,
        targetWinRequiresPassengers: true,
      },
      ships: [orbitingEmptyEscort],
    });
    state.players[0].targetBody = 'Mars';
    state.pendingAstrogationOrders = [
      { shipId: asShipId('escort'), burn: null, overload: null },
    ];

    const result = resolveMovementPhase(state, 0, map, () => 0.5);
    expect(result.movements[0].outcome).toBe('normal');
    expect(result.state.ships[0].lifecycle).toBe('active');
  });

  it('does not override an explicit burn away from target orbit with auto-land', () => {
    const map = buildSolarSystemMap();
    const marsBase = findBaseHex(map, 'Mars');
    if (!marsBase) throw new Error('expected Mars base');
    const orbitingShip = makeShip({
      id: asShipId('racer'),
      position: { q: marsBase.q, r: marsBase.r + 1 },
      velocity: { dq: 0, dr: -1 },
      pendingGravityEffects: [
        {
          hex: { q: marsBase.q, r: marsBase.r + 1 },
          direction: 3,
          bodyName: 'Mars',
          strength: 'full',
          ignored: false,
        },
      ],
    });
    const state = makeState({
      scenarioRules: { combatDisabled: true },
      ships: [orbitingShip],
    });
    state.players[0].targetBody = 'Mars';
    // Burn NE away from Mars orbit instead of coasting to auto-land.
    state.pendingAstrogationOrders = [
      { shipId: asShipId('racer'), burn: 1, overload: null },
    ];

    const result = resolveMovementPhase(state, 0, map, () => 0.5);
    expect(result.movements[0].outcome).toBe('normal');
    expect(result.state.ships[0].lifecycle).toBe('active');
  });

  it('suppresses burn, overload, and landing orders for surrendered ships', () => {
    const state = makeState({
      ships: [makeShip({ control: 'surrendered' })],
    });
    state.pendingAstrogationOrders = [
      { shipId: asShipId('ship0'), burn: 0, overload: 0, land: true },
    ];

    const result = resolveMovementPhase(state, 0, openMap, () => 0.5);
    expect(result.movements[0].fuelSpent).toBe(0);
    expect(result.movements[0].to).toEqual({ q: 0, r: 0 });
  });
});
