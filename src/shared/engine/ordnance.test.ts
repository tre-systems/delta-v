import { beforeEach, describe, expect, it } from 'vitest';
import { must } from '../assert';
import { ORBITAL_BASE_MASS } from '../constants';
import { asHexKey, hexKey } from '../hex';
import { asGameId, asOrdnanceId, asShipId } from '../ids';
import { buildSolarSystemMap, findBaseHex, SCENARIOS } from '../map-data';
import type {
  GameState,
  MapHex,
  MovementEvent,
  OrdnanceMovement,
  PlayerId,
  Ship,
  SolarSystemMap,
} from '../types';
import { createGameOrThrow, processOrdnance } from './game-engine';
import {
  isAsteroidHex,
  moveOrdnance,
  processEmplacement,
  queueAsteroidHazards,
  resolvePendingAsteroidHazards,
  shouldEnterOrdnancePhase,
} from './ordnance';

let map: SolarSystemMap;
const createConvoyGame = (): GameState =>
  createGameOrThrow(SCENARIOS.convoy, map, asGameId('TEST'), findBaseHex);
const findWorldSideHex = (
  predicate: (hex: MapHex) => boolean,
): {
  q: number;
  r: number;
} => {
  const entry = Array.from(map.hexes.entries()).find(
    ([, hex]) => !!hex.gravity && predicate(hex),
  );

  if (!entry) {
    throw new Error('Expected matching world-side gravity hex');
  }

  const [q, r] = entry[0].split(',').map(Number);
  return { q, r };
};
const makeTransportWithBase = (
  state: GameState,
  playerId: PlayerId,
  position: {
    q: number;
    r: number;
  },
  velocity: {
    dq: number;
    dr: number;
  },
): Ship => {
  const ship: Ship = {
    id: asShipId(`test-transport-${state.ships.length}`),
    type: 'transport',
    owner: playerId,
    originalOwner: playerId,
    position: { ...position },
    velocity: { ...velocity },
    fuel: 10,
    cargoUsed: ORBITAL_BASE_MASS,
    resuppliedThisTurn: false,
    lifecycle: 'active' as const,
    control: 'own' as const,
    heroismAvailable: false,
    overloadUsed: false,
    nukesLaunchedSinceResupply: 0,
    detected: true,
    baseStatus: 'carryingBase',
    pendingGravityEffects: [],
    damage: { disabledTurns: 0 },
  };
  state.ships.push(ship);
  return ship;
};
beforeEach(() => {
  map = buildSolarSystemMap();
});
const makeTestShip = (overrides: Partial<Ship> = {}): Ship => ({
  id: asShipId('test-ship'),
  type: 'corvette',
  owner: 0,
  originalOwner: 0,
  position: { q: 0, r: 0 },
  velocity: { dq: 2, dr: 0 },
  fuel: 10,
  cargoUsed: 0,
  resuppliedThisTurn: false,
  lifecycle: 'active' as const,
  control: 'own' as const,
  heroismAvailable: false,
  overloadUsed: false,
  nukesLaunchedSinceResupply: 0,
  detected: true,
  pendingGravityEffects: [],
  damage: { disabledTurns: 0 },
  ...overrides,
});
const makeMinimalState = (overrides: Partial<GameState> = {}): GameState =>
  ({
    gameId: asGameId('test'),
    scenario: 'biplanetary',
    scenarioRules: {},
    escapeMoralVictoryAchieved: false,
    turnNumber: 1,
    phase: 'combat',
    activePlayer: 0,
    players: [
      {
        connected: false,
        ready: false,
        targetBody: '',
        homeBody: 'Mars',
        bases: [],
        escapeWins: false,
      },
      {
        connected: false,
        ready: false,
        targetBody: '',
        homeBody: 'Venus',
        bases: [],
        escapeWins: false,
      },
    ],
    ships: [],
    ordnance: [],
    pendingAstrogationOrders: null,
    pendingAsteroidHazards: [],
    destroyedAsteroids: [],
    destroyedBases: [],
    outcome: null,
    ...overrides,
  }) as GameState;
describe('shouldEnterOrdnancePhase', () => {
  it('does not enter ordnance when a ship only has mine capacity without a committed burn', () => {
    const state = makeMinimalState({
      activePlayer: 0,
      scenarioRules: { allowedOrdnanceTypes: ['mine'] },
      ships: [
        makeTestShip({
          id: asShipId('mine-layer'),
          type: 'frigate',
          velocity: { dq: 0, dr: 0 },
        }),
      ],
    });

    expect(shouldEnterOrdnancePhase(state, map)).toBe(false);
  });

  it('enters ordnance for a landed base carrier on a world hex side', () => {
    const openWorldSide = findWorldSideHex((hex) => !hex.base);
    const state = makeMinimalState({
      activePlayer: 0,
      ships: [
        makeTestShip({
          id: asShipId('base-carrier'),
          type: 'transport',
          position: openWorldSide,
          velocity: { dq: 0, dr: 0 },
          lifecycle: 'landed',
          baseStatus: 'carryingBase',
          cargoUsed: ORBITAL_BASE_MASS,
        }),
      ],
    });

    expect(shouldEnterOrdnancePhase(state, map)).toBe(true);
  });

  it('does not enter ordnance for a base carrier that cannot emplace this turn', () => {
    const state = makeMinimalState({
      activePlayer: 0,
      ships: [
        makeTestShip({
          id: asShipId('drifting-carrier'),
          type: 'transport',
          position: { q: 0, r: 0 },
          velocity: { dq: 0, dr: 0 },
          baseStatus: 'carryingBase',
          cargoUsed: ORBITAL_BASE_MASS,
        }),
      ],
    });

    expect(shouldEnterOrdnancePhase(state, map)).toBe(false);
  });

  it('does not enter ordnance for a landed base carrier on an occupied base side', () => {
    const occupiedWorldSide = findWorldSideHex((hex) => !!hex.base);
    const state = makeMinimalState({
      activePlayer: 0,
      ships: [
        makeTestShip({
          id: asShipId('occupied-carrier'),
          type: 'transport',
          position: occupiedWorldSide,
          velocity: { dq: 0, dr: 0 },
          lifecycle: 'landed',
          baseStatus: 'carryingBase',
          cargoUsed: ORBITAL_BASE_MASS,
        }),
      ],
    });

    expect(shouldEnterOrdnancePhase(state, map)).toBe(false);
  });
});
describe('queueAsteroidHazards', () => {
  it('queues hazard when path crosses an asteroid hex', () => {
    const asteroidMap: SolarSystemMap = {
      hexes: new Map([[asHexKey('1,0'), { terrain: 'asteroid' }]]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const ship = makeTestShip({
      position: { q: -1, r: 0 },
      velocity: { dq: 2, dr: 0 },
    });
    const state = makeMinimalState({ ships: [ship] });
    const path = [
      { q: -1, r: 0 },
      { q: 0, r: 0 },
      { q: 1, r: 0 },
    ];
    queueAsteroidHazards(ship, path, ship.velocity, state, asteroidMap);
    expect(state.pendingAsteroidHazards).toHaveLength(1);
    expect(state.pendingAsteroidHazards[0].hex).toEqual({
      q: 1,
      r: 0,
    });
  });
  it('does not queue hazard at speed 1 or less', () => {
    const asteroidMap: SolarSystemMap = {
      hexes: new Map([[asHexKey('1,0'), { terrain: 'asteroid' }]]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const ship = makeTestShip({
      position: { q: 0, r: 0 },
      velocity: { dq: 1, dr: 0 },
    });
    const state = makeMinimalState({ ships: [ship] });
    const path = [
      { q: 0, r: 0 },
      { q: 1, r: 0 },
    ];
    queueAsteroidHazards(ship, path, ship.velocity, state, asteroidMap);
    expect(state.pendingAsteroidHazards).toHaveLength(0);
  });
  it('does not queue hazard for starting hex', () => {
    const asteroidMap: SolarSystemMap = {
      hexes: new Map([[asHexKey('0,0'), { terrain: 'asteroid' }]]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const ship = makeTestShip({
      position: { q: 0, r: 0 },
      velocity: { dq: 2, dr: 0 },
    });
    const state = makeMinimalState({ ships: [ship] });
    const path = [
      { q: 0, r: 0 },
      { q: 1, r: 0 },
      { q: 2, r: 0 },
    ];
    queueAsteroidHazards(ship, path, ship.velocity, state, asteroidMap);
    expect(state.pendingAsteroidHazards).toHaveLength(0);
  });
  it('does not queue hazard when path only grazes a single asteroid hex edge', () => {
    const asteroidMap: SolarSystemMap = {
      hexes: new Map([[asHexKey('1,0'), { terrain: 'asteroid' }]]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const ship = makeTestShip({
      position: { q: 0, r: 0 },
      velocity: { dq: 2, dr: -1 },
    });
    const state = makeMinimalState({ ships: [ship] });
    const path = [
      { q: 0, r: 0 },
      { q: 2, r: -1 },
    ];
    queueAsteroidHazards(ship, path, ship.velocity, state, asteroidMap);
    expect(state.pendingAsteroidHazards).toHaveLength(0);
  });
  it('queues exactly one hazard when path runs between two adjacent asteroid hexes (hexside rule)', () => {
    const asteroidMap: SolarSystemMap = {
      hexes: new Map([
        [asHexKey('1,0'), { terrain: 'asteroid' }],
        [asHexKey('1,-1'), { terrain: 'asteroid' }],
      ]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const ship = makeTestShip({
      position: { q: 0, r: 0 },
      velocity: { dq: 2, dr: -1 },
    });
    const state = makeMinimalState({ ships: [ship] });
    const path = [
      { q: 0, r: 0 },
      { q: 2, r: -1 },
    ];
    queueAsteroidHazards(ship, path, ship.velocity, state, asteroidMap);
    expect(state.pendingAsteroidHazards).toHaveLength(1);
  });
  it('queues multiple hazards for multiple definite asteroid hexes', () => {
    const asteroidMap: SolarSystemMap = {
      hexes: new Map([
        [asHexKey('1,0'), { terrain: 'asteroid' }],
        [asHexKey('2,0'), { terrain: 'asteroid' }],
      ]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const ship = makeTestShip({
      position: { q: 0, r: 0 },
      velocity: { dq: 3, dr: 0 },
    });
    const state = makeMinimalState({ ships: [ship] });
    const path = [
      { q: 0, r: 0 },
      { q: 1, r: 0 },
      { q: 2, r: 0 },
      { q: 3, r: 0 },
    ];
    queueAsteroidHazards(ship, path, ship.velocity, state, asteroidMap);
    expect(state.pendingAsteroidHazards).toHaveLength(2);
  });
  it('skips destroyed asteroids', () => {
    const asteroidMap: SolarSystemMap = {
      hexes: new Map([[asHexKey('1,0'), { terrain: 'asteroid' }]]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const ship = makeTestShip({
      position: { q: -1, r: 0 },
      velocity: { dq: 2, dr: 0 },
    });
    const state = makeMinimalState({
      ships: [ship],
      destroyedAsteroids: [asHexKey('1,0')],
    });
    const path = [
      { q: -1, r: 0 },
      { q: 0, r: 0 },
      { q: 1, r: 0 },
    ];
    queueAsteroidHazards(ship, path, ship.velocity, state, asteroidMap);
    expect(state.pendingAsteroidHazards).toHaveLength(0);
  });
  it('does not double-count the same ambiguous asteroid pair', () => {
    const asteroidMap: SolarSystemMap = {
      hexes: new Map([
        [asHexKey('2,0'), { terrain: 'asteroid' }],
        [asHexKey('2,-1'), { terrain: 'asteroid' }],
      ]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const ship = makeTestShip({
      position: { q: 0, r: 0 },
      velocity: { dq: 4, dr: -2 },
    });
    const state = makeMinimalState({ ships: [ship] });
    const path = [
      { q: 0, r: 0 },
      { q: 4, r: -2 },
    ];
    queueAsteroidHazards(ship, path, ship.velocity, state, asteroidMap);
    // Should be at most 1 hazard for this pair
    const hazardsForPair = state.pendingAsteroidHazards.filter(
      (h) => hexKey(h.hex) === '2,0' || hexKey(h.hex) === '2,-1',
    );
    expect(hazardsForPair.length).toBeLessThanOrEqual(1);
  });
});
describe('resolvePendingAsteroidHazards', () => {
  it('rolls for each hazard and produces combat results', () => {
    const ship = makeTestShip();
    const state = makeMinimalState({
      ships: [ship],
      pendingAsteroidHazards: [
        { shipId: ship.id, hex: { q: 1, r: 0 } },
        { shipId: ship.id, hex: { q: 2, r: 0 } },
      ],
    });
    const results = resolvePendingAsteroidHazards(state, 0, () => 0.5);
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.attackType === 'asteroidHazard')).toBe(true);
    expect(state.pendingAsteroidHazards).toHaveLength(0);
  });
  it('skips hazards for other players', () => {
    const ship = makeTestShip({ owner: 1 });
    const state = makeMinimalState({
      ships: [ship],
      pendingAsteroidHazards: [{ shipId: ship.id, hex: { q: 1, r: 0 } }],
    });
    const results = resolvePendingAsteroidHazards(state, 0, Math.random);
    expect(results).toHaveLength(0);
    expect(state.pendingAsteroidHazards).toHaveLength(1);
  });
  it('skips hazards for destroyed ships', () => {
    const ship = makeTestShip({ lifecycle: 'destroyed' });
    const state = makeMinimalState({
      ships: [ship],
      pendingAsteroidHazards: [{ shipId: ship.id, hex: { q: 1, r: 0 } }],
    });
    const results = resolvePendingAsteroidHazards(state, 0, Math.random);
    expect(results).toHaveLength(0);
    expect(state.pendingAsteroidHazards).toHaveLength(0);
  });
});
describe('isAsteroidHex', () => {
  it('returns true for asteroid terrain', () => {
    const asteroidMap: SolarSystemMap = {
      hexes: new Map([[asHexKey('1,0'), { terrain: 'asteroid' }]]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const state = makeMinimalState();
    expect(isAsteroidHex(state, asteroidMap, { q: 1, r: 0 })).toBe(true);
  });
  it('returns false for destroyed asteroids', () => {
    const asteroidMap: SolarSystemMap = {
      hexes: new Map([[asHexKey('1,0'), { terrain: 'asteroid' }]]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const state = makeMinimalState({
      destroyedAsteroids: [asHexKey('1,0')],
    });
    expect(isAsteroidHex(state, asteroidMap, { q: 1, r: 0 })).toBe(false);
  });
  it('returns false for non-asteroid terrain', () => {
    const spaceMap: SolarSystemMap = {
      hexes: new Map([[asHexKey('1,0'), { terrain: 'space' }]]),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const state = makeMinimalState();
    expect(isAsteroidHex(state, spaceMap, { q: 1, r: 0 })).toBe(false);
  });
  it('returns false for hex not in map', () => {
    const emptyMap: SolarSystemMap = {
      hexes: new Map(),
      bodies: [],
      bounds: { minQ: -10, maxQ: 10, minR: -10, maxR: 10 },
    };
    const state = makeMinimalState();
    expect(isAsteroidHex(state, emptyMap, { q: 99, r: 99 })).toBe(false);
  });
});
describe('processEmplacement', () => {
  it('rejects emplacement outside ordnance phase', () => {
    const state = createConvoyGame();
    state.phase = 'astrogation';
    const ship = makeTransportWithBase(
      state,
      0,
      { q: -9, r: -6 },
      { dq: 0, dr: 0 },
    );
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(true);
  });
  it('rejects emplacement from wrong player', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const ship = makeTransportWithBase(
      state,
      0,
      { q: -9, r: -6 },
      { dq: 0, dr: 0 },
    );
    const result = processEmplacement(state, 1, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(true);
  });
  it('rejects ship not carrying orbital base', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const ship = makeTransportWithBase(
      state,
      0,
      { q: -9, r: -6 },
      { dq: 0, dr: 0 },
    );
    ship.baseStatus = undefined;
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(true);
  });
  it('rejects emplacement when ship is not in orbit (speed !== 1)', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const marsGravityHex = { q: -9, r: -6 };
    const ship = makeTransportWithBase(state, 0, marsGravityHex, {
      dq: 0,
      dr: 0,
    });
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(true);
  });
  it('successfully emplaces orbital base when ship is in orbit (speed 1)', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const marsGravityHex = { q: -9, r: -6 };
    const ship = makeTransportWithBase(state, 0, marsGravityHex, {
      dq: 1,
      dr: 0,
    });
    const shipsBefore = state.ships.length;
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      const rs = result.state;
      expect(rs.ships.length).toBe(shipsBefore + 1);
      const base = rs.ships[rs.ships.length - 1];
      expect(base.type).toBe('orbitalBase');
      expect(base.owner).toBe(0);
      expect(base.baseStatus).toBe('emplaced');
      expect(base.position).toEqual(marsGravityHex);
      expect(base.velocity).toEqual({ dq: 1, dr: 0 });
      expect(result.engineEvents).toContainEqual({
        type: 'baseEmplaced',
        shipId: base.id,
        sourceShipId: ship.id,
        owner: 0,
        position: marsGravityHex,
        velocity: { dq: 1, dr: 0 },
      });
    }
  });
  it('clears baseStatus and reduces cargo after emplacement', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const marsGravityHex = { q: -9, r: -6 };
    const ship = makeTransportWithBase(state, 0, marsGravityHex, {
      dq: 1,
      dr: 0,
    });
    ship.cargoUsed = ORBITAL_BASE_MASS + 10;
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(false);
    if (!('error' in result)) {
      const updated = must(result.state.ships.find((s) => s.id === ship.id));
      expect(updated.baseStatus).toBeUndefined();
      expect(updated.cargoUsed).toBe(10);
    }
  });
  it('rejects emplacement by a destroyed ship', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const ship = makeTransportWithBase(
      state,
      0,
      { q: -9, r: -6 },
      { dq: 1, dr: 0 },
    );
    ship.lifecycle = 'destroyed';
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(true);
  });
  it('rejects emplacement during resupply turn', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const ship = makeTransportWithBase(
      state,
      0,
      { q: -9, r: -6 },
      { dq: 1, dr: 0 },
    );
    ship.resuppliedThisTurn = true;
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(true);
  });
  it('allows emplacement when ship is landed on a world hex', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const openWorldSide = findWorldSideHex((hex) => !hex.base);
    const ship = makeTransportWithBase(state, 0, openWorldSide, {
      dq: 0,
      dr: 0,
    });
    ship.lifecycle = 'landed';
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(false);
  });
  it('rejects emplacement on an occupied world hex side', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const occupiedWorldSide = findWorldSideHex((hex) => !!hex.base);
    const ship = makeTransportWithBase(state, 0, occupiedWorldSide, {
      dq: 0,
      dr: 0,
    });
    ship.lifecycle = 'landed';
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(true);
  });
  it('rejects emplacement on a world hex side occupied by another landed ship', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const openWorldSide = findWorldSideHex((hex) => !hex.base);
    const ship = makeTransportWithBase(state, 0, openWorldSide, {
      dq: 0,
      dr: 0,
    });
    ship.lifecycle = 'landed';
    state.ships.push(
      makeTestShip({
        id: asShipId('blocking-lander'),
        owner: 1,
        position: openWorldSide,
        velocity: { dq: 0, dr: 0 },
        lifecycle: 'landed',
      }),
    );

    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);

    expect('error' in result).toBe(true);
  });
  it('rejects emplacement by a captured carrier', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const marsGravityHex = { q: -9, r: -6 };
    const ship = makeTransportWithBase(state, 0, marsGravityHex, {
      dq: 1,
      dr: 0,
    });
    ship.control = 'captured';

    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);

    expect('error' in result).toBe(true);
  });
  it('rejects non-transport/packet ship types', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const ship = makeTransportWithBase(
      state,
      0,
      { q: -9, r: -6 },
      { dq: 1, dr: 0 },
    );
    ship.type = 'corvette';
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(true);
  });
  it('rejects emplacement by a surrendered carrier', () => {
    const state = createConvoyGame();
    state.phase = 'ordnance';
    state.activePlayer = 0;
    const ship = makeTransportWithBase(
      state,
      0,
      { q: -9, r: -6 },
      { dq: 1, dr: 0 },
    );
    ship.control = 'surrendered';
    const result = processEmplacement(state, 0, [{ shipId: ship.id }], map);
    expect('error' in result).toBe(true);
  });
});

describe('Wave 1B ordnance path ordering, gravity, and devastation fixes', () => {
  it('skips i=0 static terrain/base collision so launching from a base or asteroid does not self-destruct', () => {
    const state = createGameOrThrow(
      SCENARIOS.biplanetary,
      map,
      asGameId('ORD-I0'),
      findBaseHex,
    );
    const marsBase = must(findBaseHex(map, 'Mars'));
    const ship = must(state.ships.find((s) => s.owner === 0));
    ship.type = 'frigate';
    ship.lifecycle = 'active';
    ship.position = { ...marsBase };
    ship.velocity = { dq: 0, dr: -1 };
    state.phase = 'ordnance';
    state.activePlayer = 0;
    state.pendingAstrogationOrders = [
      { shipId: ship.id, burn: null, overload: null },
    ];

    const result = processOrdnance(
      state,
      0,
      [
        {
          shipId: ship.id,
          ordnanceType: 'nuke',
          torpedoAccel: null,
          torpedoAccelSteps: null,
        },
      ],
      map,
      () => 0.5,
    );
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    // Launching from marsBase must NOT destroy marsBase at i=0.
    expect(result.state.destroyedBases).not.toContain(hexKey(marsBase));
    expect(result.state.ordnance).toHaveLength(1);
  });

  it('hits orbiting ships on gravity-ring base hexes before ground bases, and torpedoes fly over empty ground bases', () => {
    const state = createGameOrThrow(
      SCENARIOS.biplanetary,
      map,
      asGameId('ORD-ORB'),
      findBaseHex,
    );
    const marsBase = must(findBaseHex(map, 'Mars'));
    const enemy = must(state.ships.find((s) => s.owner === 1));
    enemy.lifecycle = 'active';
    enemy.position = { ...marsBase };
    enemy.velocity = { dq: 0, dr: 0 };

    state.ordnance = [
      {
        id: asOrdnanceId('torp1'),
        type: 'torpedo',
        owner: 0,
        sourceShipId: null,
        position: { q: marsBase.q + 1, r: marsBase.r },
        velocity: { dq: -1, dr: 0 },
        turnsRemaining: 4,
        lifecycle: 'active',
        pendingGravityEffects: [],
      },
    ];
    const ordMoves: OrdnanceMovement[] = [];
    const events: MovementEvent[] = [];
    moveOrdnance(state, 0, map, [], ordMoves, events, () => 0.99);

    // Torpedo hit the orbiting ship on the Mars base hex instead of dying on the ground base.
    expect(events.some((e) => e.type === 'torpedoHit')).toBe(true);
    expect(enemy.damage.disabledTurns).toBeGreaterThan(0);
    expect(state.destroyedBases).toEqual([]);

    // Empty ground base hex: torpedo passes cleanly over it without baseCollision.
    const emptyState = createGameOrThrow(
      SCENARIOS.biplanetary,
      map,
      asGameId('ORD-PASS'),
      findBaseHex,
    );
    for (const s of emptyState.ships) {
      s.position = { q: 20, r: 20 };
      s.lifecycle = 'active';
    }
    emptyState.ordnance = [
      {
        id: asOrdnanceId('torp2'),
        type: 'torpedo',
        owner: 0,
        sourceShipId: null,
        position: { q: marsBase.q + 1, r: marsBase.r },
        velocity: { dq: -1, dr: 0 },
        turnsRemaining: 4,
        lifecycle: 'active',
        pendingGravityEffects: [],
      },
    ];
    const passMoves: OrdnanceMovement[] = [];
    moveOrdnance(emptyState, 0, map, [], passMoves, [], () => 0.5);
    expect(passMoves[0]?.detonated).toBe(false);
    expect(emptyState.ordnance).toHaveLength(1);
  });

  it('hits a ship along a torpedo path before a planet body further along the path', () => {
    const state = createGameOrThrow(
      SCENARIOS.biplanetary,
      map,
      asGameId('ORD-SHIP-BODY'),
      findBaseHex,
    );
    // Mars center is (-9, -5). Put enemy at (-8, -5), torpedo at (-7, -5) moving W (-2, 0) into Mars.
    const enemy = must(state.ships.find((s) => s.owner === 1));
    enemy.lifecycle = 'active';
    enemy.position = { q: -8, r: -5 };
    enemy.velocity = { dq: 0, dr: 0 };
    state.ordnance = [
      {
        id: asOrdnanceId('torp-ship-first'),
        type: 'torpedo',
        owner: 0,
        sourceShipId: null,
        position: { q: -7, r: -5 },
        velocity: { dq: -2, dr: 0 },
        turnsRemaining: 4,
        lifecycle: 'active',
        pendingGravityEffects: [],
      },
    ];
    const events: MovementEvent[] = [];
    const ordMoves: OrdnanceMovement[] = [];
    moveOrdnance(state, 0, map, [], ordMoves, events, () => 0.99);

    expect(events.some((e) => e.type === 'torpedoHit')).toBe(true);
    expect(ordMoves[0]?.to).toEqual({ q: -8, r: -5 });
  });

  it('triggers full hex devastation when a moving ship enters a stationary enemy nuke', () => {
    const state = createGameOrThrow(
      SCENARIOS.biplanetary,
      map,
      asGameId('ORD-NUKE-DEV'),
      findBaseHex,
    );
    const marsBase = must(findBaseHex(map, 'Mars'));
    const mover = must(state.ships.find((s) => s.owner === 0));
    mover.lifecycle = 'active';
    mover.position = { ...marsBase };
    const bystander = must(state.ships.find((s) => s.owner === 1));
    bystander.lifecycle = 'landed';
    bystander.position = { ...marsBase };
    state.ordnance = [
      {
        id: asOrdnanceId('enemy-nuke'),
        type: 'nuke',
        owner: 1,
        sourceShipId: null,
        position: { ...marsBase },
        velocity: { dq: 0, dr: 0 },
        turnsRemaining: 4,
        lifecycle: 'active',
        pendingGravityEffects: [],
      },
      {
        id: asOrdnanceId('other-mine'),
        type: 'mine',
        owner: 1,
        sourceShipId: null,
        position: { ...marsBase },
        velocity: { dq: 0, dr: 0 },
        turnsRemaining: 4,
        lifecycle: 'active',
        pendingGravityEffects: [],
      },
    ];
    const shipMovements = [
      {
        shipId: mover.id,
        from: { q: marsBase.q + 1, r: marsBase.r },
        to: { ...marsBase },
        path: [{ q: marsBase.q + 1, r: marsBase.r }, { ...marsBase }],
        newVelocity: { dq: -1, dr: 0 },
        fuelSpent: 0,
        gravityEffects: [],
        outcome: 'normal' as const,
      },
    ];
    const events: MovementEvent[] = [];
    moveOrdnance(state, 0, map, shipMovements, [], events, () => 0.5);

    expect(mover.lifecycle).toBe('destroyed');
    expect(bystander.lifecycle).toBe('destroyed');
    expect(state.destroyedBases).toContain(hexKey(marsBase));
    expect(state.ordnance).toHaveLength(0);
  });

  it('inherits ship pendingGravityEffects onto newly launched ordnance', () => {
    const state = createGameOrThrow(
      SCENARIOS.biplanetary,
      map,
      asGameId('ORD-GRAV'),
      findBaseHex,
    );
    const ship = must(state.ships.find((s) => s.owner === 0));
    ship.type = 'frigate';
    ship.lifecycle = 'active';
    ship.position = { q: 10, r: 10 };
    ship.velocity = { dq: 1, dr: 0 };
    ship.pendingGravityEffects = [
      {
        hex: { q: 10, r: 10 },
        direction: 5,
        bodyName: 'Mars',
        strength: 'full',
        ignored: false,
      },
    ];
    state.phase = 'ordnance';
    state.activePlayer = 0;
    state.pendingAstrogationOrders = [
      { shipId: ship.id, burn: null, overload: null },
    ];

    const result = processOrdnance(
      state,
      0,
      [
        {
          shipId: ship.id,
          ordnanceType: 'torpedo',
          torpedoAccel: null,
          torpedoAccelSteps: null,
        },
      ],
      map,
      () => 0.5,
    );
    expect('error' in result).toBe(false);
    if ('error' in result) return;
    const launched = result.engineEvents.find(
      (e) => e.type === 'ordnanceLaunched',
    );
    expect(launched?.type).toBe('ordnanceLaunched');
    if (launched?.type === 'ordnanceLaunched') {
      expect(launched.pendingGravityEffects).toHaveLength(1);
      expect(launched.pendingGravityEffects[0].direction).toBe(5);
    }
    // Ordnance deflected by inherited pending gravity (dir 5 = (0,1)):
    // (10,10) + vel(1,0) + grav(0,1) = (11,11).
    expect(result.ordnanceMovements[0]?.to).toEqual({ q: 11, r: 11 });
  });

  it('treats NW and SE ordnance body hexside grazes symmetrically', () => {
    const makeGrazeState = (
      position: { q: number; r: number },
      velocity: { dq: number; dr: number },
    ) => {
      const state = createGameOrThrow(
        SCENARIOS.biplanetary,
        map,
        asGameId('ORD-SYM'),
        findBaseHex,
      );
      for (const s of state.ships) {
        s.position = { q: 20, r: 20 };
        s.lifecycle = 'active';
      }
      state.ordnance = [
        {
          id: asOrdnanceId('torp-sym'),
          type: 'torpedo',
          owner: 0,
          sourceShipId: null,
          position,
          velocity,
          turnsRemaining: 4,
          lifecycle: 'active',
          pendingGravityEffects: [],
        },
      ];
      return state;
    };

    const nwState = makeGrazeState({ q: -10, r: -4 }, { dq: 1, dr: -2 });
    const seState = makeGrazeState({ q: -8, r: -6 }, { dq: -1, dr: 2 });
    const nwMoves: OrdnanceMovement[] = [];
    const seMoves: OrdnanceMovement[] = [];
    moveOrdnance(nwState, 0, map, [], nwMoves, [], () => 0.5);
    moveOrdnance(seState, 0, map, [], seMoves, [], () => 0.5);

    expect(nwMoves[0]?.detonated).toBe(false);
    expect(seMoves[0]?.detonated).toBe(false);
  });

  it('allows D1 orbital bases to enter ordnance phase while blocking surrendered ships', () => {
    const state = createGameOrThrow(
      SCENARIOS.biplanetary,
      map,
      asGameId('ORD-D1'),
      findBaseHex,
    );
    state.ships = [
      {
        ...state.ships[0],
        id: asShipId('ob1'),
        type: 'orbitalBase',
        owner: 0,
        lifecycle: 'active',
        baseStatus: 'emplaced',
        damage: { disabledTurns: 1 },
      },
    ];
    state.activePlayer = 0;
    expect(shouldEnterOrdnancePhase(state, map)).toBe(true);

    state.ships[0].control = 'surrendered';
    expect(shouldEnterOrdnancePhase(state, map)).toBe(false);
  });
});
