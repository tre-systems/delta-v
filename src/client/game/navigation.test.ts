import { describe, expect, it } from 'vitest';

import { must } from '../../shared/assert';
import { asGameId, asShipId } from '../../shared/ids';
import { buildSolarSystemMap } from '../../shared/map-data';
import type { GameState, PlayerState, Ship } from '../../shared/types/domain';
import {
  getNearestEnemyPosition,
  getNextSelectedShip,
  getObjectiveBearingScreenDegrees,
  getObjectiveBearingTargetHex,
  getOwnFleetFocusPosition,
} from './navigation';

const createShip = (overrides: Partial<Ship> = {}): Ship => ({
  id: asShipId('ship-0'),
  type: 'transport',
  owner: 0,
  originalOwner: 0,
  position: { q: 0, r: 0 },
  velocity: { dq: 0, dr: 0 },
  fuel: 10,
  cargoUsed: 0,
  nukesLaunchedSinceResupply: 0,
  resuppliedThisTurn: false,
  lifecycle: 'active' as const,
  control: 'own' as const,
  heroismAvailable: false,
  overloadUsed: false,
  detected: true,
  damage: { disabledTurns: 0 },
  ...overrides,
});

const createPlayers = (): [PlayerState, PlayerState] => [
  {
    connected: true,
    ready: true,
    targetBody: '',
    homeBody: 'Terra',
    bases: [],
    escapeWins: false,
  },
  {
    connected: true,
    ready: true,
    targetBody: '',
    homeBody: 'Mars',
    bases: [],
    escapeWins: false,
  },
];

const createState = (ships: Ship[]): GameState => ({
  gameId: asGameId('TEST'),
  scenario: 'biplanetary',
  scenarioRules: {},
  escapeMoralVictoryAchieved: false,
  turnNumber: 1,
  phase: 'astrogation',
  activePlayer: 0,
  ships,
  ordnance: [],
  pendingAstrogationOrders: null,
  pendingAsteroidHazards: [],
  destroyedAsteroids: [],
  destroyedBases: [],
  players: createPlayers(),
  outcome: null,
});

describe('game client navigation helpers', () => {
  it('cycles to the next available owned ship and wraps around', () => {
    const state = createState([
      createShip({ id: asShipId('a'), owner: 0 }),
      createShip({
        id: asShipId('b'),
        owner: 0,
        originalOwner: 0,
        position: { q: 1, r: 0 },
      }),
      createShip({ id: asShipId('c'), owner: 1 }),
    ]);

    expect(getNextSelectedShip(state, 0, 'b', 1)?.id).toBe('a');
  });

  it('finds the nearest detected enemy to the camera center', () => {
    const state = createState([
      createShip({ id: asShipId('self'), owner: 0 }),
      createShip({
        id: asShipId('far'),
        owner: 1,
        originalOwner: 0,
        position: { q: 6, r: 0 },
      }),
      createShip({
        id: asShipId('near'),
        owner: 1,
        originalOwner: 0,
        position: { q: 1, r: 0 },
      }),
    ]);

    expect(getNearestEnemyPosition(state, 0, 0, 0, 28)).toEqual({ q: 1, r: 0 });
  });

  it('focuses the selected ship first, then falls back to the first alive ship', () => {
    const state = createState([
      createShip({
        id: asShipId('a'),
        owner: 0,
        originalOwner: 0,
        position: { q: 3, r: 0 },
      }),
      createShip({
        id: asShipId('b'),
        owner: 0,
        originalOwner: 0,
        position: { q: 1, r: 2 },
      }),
      createShip({ id: asShipId('enemy'), owner: 1 }),
    ]);

    expect(getOwnFleetFocusPosition(state, 0, 'b')).toEqual({ q: 1, r: 2 });

    expect(getOwnFleetFocusPosition(state, 0, null)).toEqual({ q: 3, r: 0 });
  });

  it('targets the landing body center for target-body objectives', () => {
    const map = buildSolarSystemMap();
    const mars = must(
      map.bodies.find((b) => b.name === 'Mars'),
      'test map has Mars',
    );

    const state = createState([createShip({ id: asShipId('me'), owner: 0 })]);
    state.players[0].targetBody = 'Mars';

    expect(
      getObjectiveBearingTargetHex(state, 0, map, { position: { q: 0, r: 0 } }),
    ).toEqual(mars.center);
  });

  it('computes screen bearing in degrees for CSS rotation', () => {
    const map = buildSolarSystemMap();
    const state = createState([
      createShip({
        id: asShipId('me'),
        owner: 0,
        position: { q: 0, r: 0 },
      }),
    ]);
    state.players[0].targetBody = 'Mars';

    const deg = getObjectiveBearingScreenDegrees(
      state,
      0,
      map,
      28,
      state.ships[0],
    );

    expect(deg).not.toBeNull();
    expect(typeof deg).toBe('number');
  });

  it('does not leak unrevealed Escape fugitive position to Enforcers on the local compass', () => {
    const map = buildSolarSystemMap();
    const fugitive = createShip({
      id: asShipId('p0s0'),
      owner: 0,
      originalOwner: 0,
      position: { q: 3, r: -4 },
      detected: true,
      identity: { hasFugitives: true, revealed: false },
    });
    const enforcer = createShip({
      id: asShipId('p1s0'),
      owner: 1,
      originalOwner: 1,
      position: { q: 1, r: -3 },
      detected: true,
    });
    const state = createState([fugitive, enforcer]);
    state.scenarioRules.hiddenIdentityInspection = true;

    // Enforcer must not get a bearing to an unrevealed fugitive even when detected.
    expect(getObjectiveBearingTargetHex(state, 1, map, enforcer)).toBeNull();

    // Pilgrims (owner 0) still know where their own fugitive is if not escapeWins.
    expect(getObjectiveBearingTargetHex(state, 0, map, fugitive)).toEqual(
      fugitive.position,
    );

    // Once inspection reveals the fugitive, Enforcers get the bearing.
    fugitive.identity = { hasFugitives: true, revealed: true };
    expect(getObjectiveBearingTargetHex(state, 1, map, enforcer)).toEqual(
      fugitive.position,
    );
  });
});
