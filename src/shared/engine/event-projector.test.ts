import { describe, expect, it } from 'vitest';
import { SHIP_STATS } from '../constants';
import { asHexKey } from '../hex';
import { asGameId, asOrdnanceId, asShipId } from '../ids';
import { buildSolarSystemMap, findBaseHex, SCENARIOS } from '../map-data';
import type { FleetPurchase } from '../types';
import type { EventEnvelope } from './engine-events';
import {
  projectGameStateFromStream,
  projectMatchSetupFromStream,
} from './event-projector';
import { processFleetReady } from './fleet-building';
import { createGameOrThrow } from './game-creation';

const map = buildSolarSystemMap();

describe('projectMatchSetupFromStream', () => {
  it('rebuilds fleet-building setup from setup events', () => {
    const purchases0: FleetPurchase[] = [
      { kind: 'ship', shipType: 'corvette' },
      { kind: 'ship', shipType: 'corsair' },
    ];
    const purchases1: FleetPurchase[] = [{ kind: 'ship', shipType: 'frigate' }];
    const events: EventEnvelope[] = [
      {
        gameId: asGameId('WAR01-m1'),
        seq: 1,
        ts: 1,
        actor: null,
        event: {
          type: 'gameCreated',
          scenario: 'Interplanetary War',
          turn: 1,
          phase: 'fleetBuilding',
          matchSeed: 0,
        },
      },
      {
        gameId: asGameId('WAR01-m1'),
        seq: 2,
        ts: 2,
        actor: 0,
        event: {
          type: 'fleetPurchased',
          playerId: 0,
          purchases: purchases0,
          shipTypes: ['corvette', 'corsair'],
        },
      },
      {
        gameId: asGameId('WAR01-m1'),
        seq: 3,
        ts: 3,
        actor: 1,
        event: {
          type: 'fleetPurchased',
          playerId: 1,
          purchases: purchases1,
          shipTypes: ['frigate'],
        },
      },
    ];

    const created = createGameOrThrow(
      SCENARIOS.interplanetaryWar,
      map,
      asGameId('WAR01-m1'),
      findBaseHex,
      () => 0,
    );
    const player0Ready = processFleetReady(created, 0, purchases0, map);

    if ('error' in player0Ready) {
      throw new Error(player0Ready.error.message);
    }

    const expected = processFleetReady(player0Ready.state, 1, purchases1, map);

    if ('error' in expected) {
      throw new Error(expected.error.message);
    }

    const projected = projectMatchSetupFromStream(events, map);

    expect(projected).toEqual({
      ok: true,
      value: expected.state,
    });
  });

  it('rebuilds deterministic fugitive designation from the stream', () => {
    const events: EventEnvelope[] = [
      {
        gameId: asGameId('ESCAP-m1'),
        seq: 1,
        ts: 1,
        actor: null,
        event: {
          type: 'gameCreated',
          scenario: 'Escape',
          turn: 1,
          phase: 'astrogation',
          matchSeed: 0,
        },
      },
      {
        gameId: asGameId('ESCAP-m1'),
        seq: 2,
        ts: 2,
        actor: null,
        event: {
          type: 'fugitiveDesignated',
          shipId: asShipId('p0s0'),
          playerId: 0,
        },
      },
    ];

    const projected = projectMatchSetupFromStream(events, map);

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    const fugitiveShips = projected.value.ships.filter(
      (ship) => ship.owner === 0 && ship.identity?.hasFugitives,
    );

    expect(fugitiveShips).toHaveLength(1);
    expect(fugitiveShips[0]?.id).toBe('p0s0');
  });

  it('fails explicitly on malformed event streams', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('WAR01-m1'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Interplanetary War',
            turn: 1,
            phase: 'fleetBuilding',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('WAR01-m1'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'gameCreated',
            scenario: 'Interplanetary War',
            turn: 1,
            phase: 'fleetBuilding',
            matchSeed: 0,
          },
        },
      ],
      map,
    );

    expect(projected).toEqual({
      ok: false,
      error: 'duplicate gameCreated event',
    });
  });

  it('applies turn and phase metadata events', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('WAR01-m1'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Interplanetary War',
            turn: 1,
            phase: 'fleetBuilding',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('WAR01-m1'),
          seq: 2,
          ts: 2,
          actor: 1,
          event: {
            type: 'turnAdvanced',
            turn: 2,
            activePlayer: 1,
          },
        },
        {
          gameId: asGameId('WAR01-m1'),
          seq: 3,
          ts: 3,
          actor: 1,
          event: {
            type: 'phaseChanged',
            phase: 'combat',
            turn: 2,
            activePlayer: 1,
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    expect(projected.value.turnNumber).toBe(2);
    expect(projected.value.activePlayer).toBe(1);
    expect(projected.value.phase).toBe('combat');
  });

  it('projects committed astrogation orders until movement begins', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-m2'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('BIPLA-m2'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'astrogationOrdersCommitted',
            playerId: 0,
            orders: [
              {
                shipId: asShipId('p0s0'),
                burn: 2,
                overload: null,
                weakGravityChoices: { [asHexKey('Io')]: true },
              },
            ],
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    expect(projected.value.pendingAstrogationOrders).toEqual([
      {
        shipId: asShipId('p0s0'),
        burn: 2,
        overload: null,
        weakGravityChoices: { Io: true },
      },
    ]);
  });

  it('applies movement, landing, crash, and resupply events', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'shipMoved',
            shipId: asShipId('p0s0'),
            from: { q: -9, r: -4 },
            to: { q: -9, r: -4 },
            path: [{ q: -9, r: -4 }],
            fuelSpent: 0,
            fuelRemaining: 20,
            newVelocity: { dq: 0, dr: 0 },
            lifecycle: 'landed',
            overloadUsed: false,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 3,
          ts: 3,
          actor: 0,
          event: {
            type: 'shipLanded' as const,
            landedAt: 'Mars',
            shipId: asShipId('p0s0'),
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 4,
          ts: 4,
          actor: 0,
          event: {
            type: 'shipResupplied',
            shipId: asShipId('p0s0'),
            source: 'base',
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 5,
          ts: 5,
          actor: 1,
          event: {
            type: 'shipMoved',
            shipId: asShipId('p1s0'),
            from: { q: 10, r: -7 },
            to: { q: 9, r: -7 },
            path: [
              { q: 10, r: -7 },
              { q: 9, r: -7 },
            ],
            fuelSpent: 1,
            fuelRemaining: 19,
            newVelocity: { dq: -1, dr: 0 },
            lifecycle: 'active',
            overloadUsed: false,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 6,
          ts: 6,
          actor: 1,
          event: {
            type: 'shipCrashed',
            shipId: asShipId('p1s0'),
            hex: { q: 9, r: -7 },
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    const player0Ship = projected.value.ships.find(
      (ship) => ship.id === 'p0s0',
    );
    const player1Ship = projected.value.ships.find(
      (ship) => ship.id === 'p1s0',
    );

    expect(player0Ship?.lifecycle).toBe('landed');
    expect(player0Ship?.velocity).toEqual({ dq: 0, dr: 0 });
    expect(player0Ship?.resuppliedThisTurn).toBe(true);
    expect(player0Ship?.lastMovementPath).toEqual([{ q: -9, r: -4 }]);

    expect(player1Ship?.position).toEqual({ q: 9, r: -7 });
    expect(player1Ship?.lifecycle).toBe('destroyed');
    expect(player1Ship?.velocity).toEqual({ dq: 0, dr: 0 });
  });

  it('refuels a landed ship on a friendly base even if the stream only includes shipLanded', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-m5'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('BIPLA-m5'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'shipMoved',
            shipId: asShipId('p0s0'),
            from: { q: -9, r: -4 },
            to: { q: -9, r: -4 },
            path: [{ q: -9, r: -4 }],
            fuelSpent: 1,
            fuelRemaining: 3,
            newVelocity: { dq: 1, dr: 0 },
            lifecycle: 'active',
            overloadUsed: true,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('BIPLA-m5'),
          seq: 3,
          ts: 3,
          actor: 0,
          event: {
            type: 'shipLanded' as const,
            landedAt: 'Mars',
            shipId: asShipId('p0s0'),
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    const ship = projected.value.ships.find(
      (candidate) => candidate.id === 'p0s0',
    );

    expect(ship).toBeDefined();
    expect(ship?.lifecycle).toBe('landed');
    expect(ship?.fuel).toBe(SHIP_STATS[ship?.type ?? 'frigate'].fuel);
    expect(ship?.damage.disabledTurns).toBe(0);
    expect(ship?.overloadUsed).toBe(false);
    expect(ship?.resuppliedThisTurn).toBe(true);
  });

  it('applies ordnance launch and expiry events', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'ordnanceLaunched',
            ordnanceId: asOrdnanceId('ord1'),
            ordnanceType: 'mine',
            owner: 0,
            sourceShipId: asShipId('p0s0'),
            position: { q: -9, r: -4 },
            velocity: { dq: 0, dr: 0 },
            turnsRemaining: 5,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 3,
          ts: 3,
          actor: 0,
          event: {
            type: 'ordnanceExpired',
            ordnanceId: asOrdnanceId('ord1'),
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    expect(projected.value.ordnance).toHaveLength(0);
  });

  it('projects ordnance movement and launch-side ship state', () => {
    const gravityEffect = {
      hex: { q: -8, r: -4 },
      direction: 2,
      bodyName: 'Earth',
      strength: 'weak' as const,
      ignored: false,
    };
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-m3'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('BIPLA-m3'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'astrogationOrdersCommitted',
            playerId: 0,
            orders: [{ shipId: asShipId('p0s0'), burn: 0, overload: null }],
          },
        },
        {
          gameId: asGameId('BIPLA-m3'),
          seq: 3,
          ts: 3,
          actor: 0,
          event: {
            type: 'ordnanceLaunched',
            ordnanceId: asOrdnanceId('ord1'),
            ordnanceType: 'nuke',
            owner: 0,
            sourceShipId: asShipId('p0s0'),
            position: { q: -9, r: -4 },
            velocity: { dq: 1, dr: 0 },
            turnsRemaining: 5,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('BIPLA-m3'),
          seq: 4,
          ts: 4,
          actor: 0,
          event: {
            type: 'ordnanceMoved',
            ordnanceId: asOrdnanceId('ord1'),
            position: { q: -8, r: -4 },
            velocity: { dq: 1, dr: 0 },
            turnsRemaining: 4,
            pendingGravityEffects: [gravityEffect],
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    expect(projected.value.pendingAstrogationOrders).toBeNull();
    expect(
      projected.value.ships.find((ship) => ship.id === 'p0s0')?.cargoUsed,
    ).toBe(20);
    expect(
      projected.value.ships.find((ship) => ship.id === 'p0s0')
        ?.nukesLaunchedSinceResupply,
    ).toBe(1);
    expect(projected.value.ordnance).toEqual([
      {
        id: asOrdnanceId('ord1'),
        type: 'nuke',
        owner: 0,
        sourceShipId: asShipId('p0s0'),
        position: { q: -8, r: -4 },
        velocity: { dq: 1, dr: 0 },
        turnsRemaining: 4,
        lifecycle: 'active',
        pendingGravityEffects: [gravityEffect],
      },
    ]);
  });

  it('applies ordnance detonation side effects from explicit events', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'ordnanceLaunched',
            ordnanceId: asOrdnanceId('ord1'),
            ordnanceType: 'mine',
            owner: 0,
            sourceShipId: asShipId('p0s0'),
            position: { q: -9, r: -4 },
            velocity: { dq: 0, dr: 0 },
            turnsRemaining: 5,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 3,
          ts: 3,
          actor: 1,
          event: {
            type: 'ordnanceLaunched',
            ordnanceId: asOrdnanceId('ord2'),
            ordnanceType: 'torpedo',
            owner: 1,
            sourceShipId: asShipId('p1s0'),
            position: { q: -9, r: -4 },
            velocity: { dq: 1, dr: 0 },
            turnsRemaining: 4,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 4,
          ts: 4,
          actor: 0,
          event: {
            type: 'ordnanceDetonated',
            ordnanceId: asOrdnanceId('ord1'),
            ordnanceType: 'mine',
            hex: { q: -9, r: -4 },
            targetShipId: asShipId('p1s0'),
            roll: 5,
            damageType: 'disabled',
            disabledTurns: 2,
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 5,
          ts: 5,
          actor: 0,
          event: {
            type: 'ordnanceDestroyed',
            ordnanceId: asOrdnanceId('ord1'),
            cause: 'mine',
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 6,
          ts: 6,
          actor: 0,
          event: {
            type: 'ordnanceDestroyed',
            ordnanceId: asOrdnanceId('ord2'),
            cause: 'mine',
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 7,
          ts: 7,
          actor: 0,
          event: {
            type: 'asteroidDestroyed',
            hex: { q: 1, r: 0 },
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 8,
          ts: 8,
          actor: 0,
          event: {
            type: 'baseDestroyed',
            hex: { q: -9, r: -5 },
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    expect(projected.value.ordnance).toHaveLength(0);
    expect(
      projected.value.ships.find((ship) => ship.id === 'p1s0')?.damage
        .disabledTurns,
    ).toBe(2);
    expect(projected.value.destroyedAsteroids).toContain('1,0');
    expect(projected.value.destroyedBases).toContain('-9,-5');
  });

  it('applies combat attack damage and explicit destruction events', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'combat',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'ordnanceLaunched',
            ordnanceId: asOrdnanceId('ord1'),
            ordnanceType: 'nuke',
            owner: 1,
            sourceShipId: asShipId('p1s0'),
            position: { q: 9, r: -7 },
            velocity: { dq: -1, dr: 0 },
            turnsRemaining: 3,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 3,
          ts: 3,
          actor: 0,
          event: {
            type: 'combatAttack',
            attackerIds: [asShipId('p0s0')],
            targetId: asShipId('p1s0'),
            targetType: 'ship',
            attackType: 'gun',
            roll: 4,
            modifiedRoll: 4,
            damageType: 'disabled',
            disabledTurns: 1,
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 4,
          ts: 4,
          actor: 0,
          event: {
            type: 'combatAttack',
            attackerIds: [asShipId('p0s0')],
            targetId: asOrdnanceId('ord1'),
            targetType: 'ordnance',
            attackType: 'antiNuke',
            roll: 6,
            modifiedRoll: 5,
            damageType: 'eliminated',
            disabledTurns: 0,
          },
        },
        {
          gameId: asGameId('BIPLA-m1'),
          seq: 5,
          ts: 5,
          actor: 0,
          event: {
            type: 'ordnanceDestroyed',
            ordnanceId: asOrdnanceId('ord1'),
            cause: 'antiNuke',
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    expect(
      projected.value.ships.find((ship) => ship.id === 'p1s0')?.damage
        .disabledTurns,
    ).toBe(1);
    expect(projected.value.ordnance).toHaveLength(0);
  });

  it('applies logistics, emplacement, and game-over events', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('CONV-m1'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Convoy',
            turn: 1,
            phase: 'logistics',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('CONV-m1'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'fuelTransferred',
            fromShipId: asShipId('p0s1'),
            toShipId: asShipId('p0s2'),
            amount: 2,
          },
        },
        {
          gameId: asGameId('CONV-m1'),
          seq: 3,
          ts: 3,
          actor: 0,
          event: {
            type: 'passengersTransferred',
            fromShipId: asShipId('p0s0'),
            toShipId: asShipId('p0s2'),
            amount: 5,
          },
        },
        {
          gameId: asGameId('CONV-m1'),
          seq: 4,
          ts: 4,
          actor: 0,
          event: {
            type: 'shipSurrendered',
            shipId: asShipId('p0s2'),
          },
        },
        {
          gameId: asGameId('CONV-m1'),
          seq: 5,
          ts: 5,
          actor: 0,
          event: {
            type: 'baseEmplaced',
            shipId: asShipId('ob9'),
            sourceShipId: asShipId('p0s0'),
            owner: 0,
            position: { q: -9, r: -6 },
            velocity: { dq: 1, dr: 0 },
          },
        },
        {
          gameId: asGameId('CONV-m1'),
          seq: 6,
          ts: 6,
          actor: null,
          event: {
            type: 'gameOver',
            winner: 0,
            reason: 'Projected victory',
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    expect(projected.value.ships.find((ship) => ship.id === 'p0s1')?.fuel).toBe(
      48,
    );
    expect(
      projected.value.ships.find((ship) => ship.id === 'p0s0')
        ?.passengersAboard,
    ).toBe(115);
    expect(
      projected.value.ships.find((ship) => ship.id === 'p0s2')?.control,
    ).toBe('surrendered');
    expect(projected.value.ships.find((ship) => ship.id === 'ob9')?.type).toBe(
      'orbitalBase',
    );
    expect(projected.value.outcome?.winner).toBe(0);
    expect(projected.value.phase).toBe('gameOver');
  });

  it('applies identity reveal and checkpoint progress events', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('TOUR-m1'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Grand Tour',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('TOUR-m1'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'checkpointVisited',
            playerId: 0,
            body: 'Mercury',
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    expect(projected.value.players[0].visitedBodies).toContain('Mercury');

    const escapeProjected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('ESCAP-m2'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Escape',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('ESCAP-m2'),
          seq: 2,
          ts: 2,
          actor: 1,
          event: {
            type: 'identityRevealed',
            shipId: asShipId('p0s0'),
          },
        },
      ],
      map,
    );

    expect(escapeProjected.ok).toBe(true);
    if (!escapeProjected.ok) {
      return;
    }

    expect(
      escapeProjected.value.ships.find((ship) => ship.id === 'p0s0')?.identity
        ?.revealed,
    ).toBe(true);
  });

  it('applies ramming, capture, and committed command audit events', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('ESCAP-m3'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Escape',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('ESCAP-m3'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'astrogationOrdersCommitted',
            playerId: 0,
            orders: [{ shipId: asShipId('p0s0'), burn: null, overload: null }],
          },
        },
        {
          gameId: asGameId('ESCAP-m3'),
          seq: 3,
          ts: 3,
          actor: 0,
          event: {
            type: 'ordnanceLaunchesCommitted',
            playerId: 0,
            launches: [
              {
                shipId: asShipId('p0s0'),
                ordnanceType: 'mine',
                torpedoAccel: null,
                torpedoAccelSteps: null,
              },
            ],
          },
        },
        {
          gameId: asGameId('ESCAP-m3'),
          seq: 4,
          ts: 4,
          actor: 0,
          event: {
            type: 'ramming',
            shipId: asShipId('p0s0'),
            otherShipId: asShipId('p1s0'),
            hex: { q: 0, r: 0 },
            roll: 5,
            damageType: 'disabled',
            disabledTurns: 2,
          },
        },
        {
          gameId: asGameId('ESCAP-m3'),
          seq: 5,
          ts: 5,
          actor: 0,
          event: {
            type: 'shipCaptured',
            shipId: asShipId('p0s0'),
            capturedBy: 1,
            capturedByShipId: asShipId('p1s0'),
          },
        },
        {
          gameId: asGameId('ESCAP-m3'),
          seq: 6,
          ts: 6,
          actor: 1,
          event: {
            type: 'surrenderDeclared',
            playerId: 1,
            shipIds: [asShipId('p1s0')],
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    expect(
      projected.value.ships.find((ship) => ship.id === 'p0s0')?.damage
        .disabledTurns,
    ).toBe(2);
    expect(
      projected.value.ships.find((ship) => ship.id === 'p0s0')?.owner,
    ).toBe(1);
    expect(
      projected.value.ships.find((ship) => ship.id === 'p0s0')?.control,
    ).toBe('captured');
    expect(
      projected.value.ships.find((ship) => ship.id === 'p0s0')?.identity
        ?.revealed,
    ).toBe(true);
  });

  it('applies turn advancement side effects for the outgoing player', () => {
    const projected = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-m4'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
        {
          gameId: asGameId('BIPLA-m4'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'shipResupplied',
            shipId: asShipId('p0s0'),
            source: 'base',
          },
        },
        {
          gameId: asGameId('BIPLA-m4'),
          seq: 3,
          ts: 3,
          actor: 1,
          event: {
            type: 'combatAttack',
            attackerIds: [asShipId('p1s0')],
            targetId: asShipId('p0s0'),
            targetType: 'ship',
            attackType: 'gun',
            roll: 5,
            modifiedRoll: 5,
            damageType: 'disabled',
            disabledTurns: 2,
          },
        },
        {
          gameId: asGameId('BIPLA-m4'),
          seq: 4,
          ts: 4,
          actor: 0,
          event: {
            type: 'turnAdvanced',
            turn: 1,
            activePlayer: 1,
          },
        },
      ],
      map,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) {
      return;
    }

    expect(projected.value.activePlayer).toBe(1);
    expect(projected.value.turnNumber).toBe(1);
    expect(
      projected.value.ships.find((ship) => ship.id === 'p0s0')
        ?.resuppliedThisTurn,
    ).toBe(false);
    expect(
      projected.value.ships.find((ship) => ship.id === 'p0s0')?.damage
        .disabledTurns,
    ).toBe(1);
  });

  it('spawns reinforcement ships when projecting turnAdvanced', () => {
    const baseResult = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-r1'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
      ],
      map,
    );

    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const state = baseResult.value;

    // Inject reinforcements: a corvette for player 1 arriving on turn 2.
    state.scenarioRules.reinforcements = [
      {
        turn: 2,
        playerId: 1,
        ships: [
          {
            type: 'corvette',
            position: { q: 3, r: 3 },
            velocity: { dq: 0, dr: 0 },
          },
        ],
      },
    ];
    state.activePlayer = 0;
    state.turnNumber = 1;

    const shipsBefore = state.ships.length;

    // Project a turnAdvanced event from the seeded initial state.
    const projected = projectGameStateFromStream(
      [
        {
          gameId: asGameId('BIPLA-r1'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'turnAdvanced',
            turn: 2,
            activePlayer: 1,
          },
        },
      ],
      map,
      state,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) return;

    expect(projected.value.ships.length).toBe(shipsBefore + 1);
    const newShip = projected.value.ships[projected.value.ships.length - 1];
    expect(newShip.type).toBe('corvette');
    expect(newShip.owner).toBe(1);
    expect(newShip.position).toEqual({ q: 3, r: 3 });
    expect(newShip.fuel).toBe(SHIP_STATS.corvette.fuel);
  });

  it('applies fleet conversion when projecting turnAdvanced', () => {
    const baseResult = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-fc'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
      ],
      map,
    );

    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const state = baseResult.value;

    // On turn 3, player 1's ships become player 0's.
    state.scenarioRules.fleetConversion = {
      turn: 3,
      fromPlayer: 1,
      toPlayer: 0,
    };
    state.activePlayer = 1;
    state.turnNumber = 2;

    const p1ShipIds = state.ships
      .filter((s) => s.owner === 1 && s.lifecycle !== 'destroyed')
      .map((s) => s.id);

    expect(p1ShipIds.length).toBeGreaterThan(0);

    const projected = projectGameStateFromStream(
      [
        {
          gameId: asGameId('BIPLA-fc'),
          seq: 2,
          ts: 2,
          actor: 1,
          event: {
            type: 'turnAdvanced',
            turn: 3,
            activePlayer: 0,
          },
        },
      ],
      map,
      state,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) return;

    // All previously-player-1 ships should now belong to player 0.
    for (const id of p1ShipIds) {
      const ship = projected.value.ships.find((s) => s.id === id);
      expect(ship?.owner).toBe(0);
    }
  });

  it('does not spawn reinforcements when turn does not match', () => {
    const baseResult = projectMatchSetupFromStream(
      [
        {
          gameId: asGameId('BIPLA-r2'),
          seq: 1,
          ts: 1,
          actor: null,
          event: {
            type: 'gameCreated',
            scenario: 'Bi-Planetary',
            turn: 1,
            phase: 'astrogation',
            matchSeed: 0,
          },
        },
      ],
      map,
    );

    expect(baseResult.ok).toBe(true);
    if (!baseResult.ok) return;

    const state = baseResult.value;
    state.scenarioRules.reinforcements = [
      {
        turn: 5,
        playerId: 1,
        ships: [
          {
            type: 'corvette',
            position: { q: 3, r: 3 },
            velocity: { dq: 0, dr: 0 },
          },
        ],
      },
    ];
    state.activePlayer = 0;
    state.turnNumber = 1;

    const shipsBefore = state.ships.length;

    const projected = projectGameStateFromStream(
      [
        {
          gameId: asGameId('BIPLA-r2'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: {
            type: 'turnAdvanced',
            turn: 2,
            activePlayer: 1,
          },
        },
      ],
      map,
      state,
    );

    expect(projected.ok).toBe(true);
    if (!projected.ok) return;

    // No new ships should have been spawned.
    expect(projected.value.ships.length).toBe(shipsBefore);
  });
});

describe('projectGameStateFromStream derived visibility', () => {
  it('runs applyDetection after shipMoved so sensor range matches live engine state', () => {
    const base = createGameOrThrow(
      SCENARIOS.biplanetary,
      map,
      asGameId('DETECT-m1'),
      findBaseHex,
      () => 0,
    );
    const ship0 = base.ships.find((s) => s.owner === 0);
    const ship1 = base.ships.find((s) => s.owner === 1);
    if (!ship0 || !ship1) {
      throw new Error('expected one ship per player');
    }

    ship0.lifecycle = 'active';
    ship1.lifecycle = 'active';
    ship0.position = { q: 0, r: 0 };
    ship0.velocity = { dq: 0, dr: 0 };
    ship1.velocity = { dq: 0, dr: 0 };
    const from1 = { q: 5, r: 5 };
    ship1.position = { ...from1 };
    ship0.detected = false;
    ship1.detected = false;

    const to1 = { q: 2, r: 0 };
    const projected = projectGameStateFromStream(
      [
        {
          gameId: asGameId('DETECT-m1'),
          seq: 1,
          ts: 1,
          actor: 1,
          event: {
            type: 'shipMoved',
            shipId: ship1.id,
            from: from1,
            to: to1,
            path: [from1, to1],
            fuelSpent: 0,
            fuelRemaining: ship1.fuel,
            newVelocity: { dq: 0, dr: 0 },
            lifecycle: 'active',
            overloadUsed: false,
            pendingGravityEffects: [],
          },
        },
      ],
      map,
      base,
    );
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;

    const a = projected.value.ships.find((s) => s.id === ship0.id);
    const b = projected.value.ships.find((s) => s.id === ship1.id);
    expect(a?.detected).toBe(true);
    expect(b?.detected).toBe(true);
  });

  it('runs applyDetection at every movement-resolution boundary across multi-turn streams', () => {
    const base = createGameOrThrow(
      SCENARIOS.biplanetary,
      map,
      asGameId('DETECT-MULTI'),
      findBaseHex,
    );
    const ship0 = base.ships[0];
    const ship1 = base.ships[1];
    ship0.lifecycle = 'active';
    ship1.lifecycle = 'active';
    ship0.position = { q: 10, r: 10 };
    ship1.position = { q: 18, r: 10 };
    ship0.detected = false;
    ship1.detected = false;

    const projected = projectGameStateFromStream(
      [
        // Turn 1: ship1 moves within 2 hexes of ship0 (detection range 3) -> both detected!
        {
          gameId: asGameId('DETECT-MULTI'),
          seq: 1,
          ts: 1,
          actor: 1,
          event: {
            type: 'shipMoved',
            shipId: ship1.id,
            from: { q: 18, r: 10 },
            to: { q: 12, r: 10 },
            path: [
              { q: 18, r: 10 },
              { q: 12, r: 10 },
            ],
            fuelSpent: 0,
            fuelRemaining: ship1.fuel,
            newVelocity: { dq: 0, dr: 0 },
            lifecycle: 'active',
            overloadUsed: false,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('DETECT-MULTI'),
          seq: 2,
          ts: 2,
          actor: 1,
          event: { type: 'turnAdvanced', turn: 2, activePlayer: 0 },
        },
        // Turn 2: ship0 moves far away (out of range), but MUST stay detected!
        {
          gameId: asGameId('DETECT-MULTI'),
          seq: 3,
          ts: 3,
          actor: 0,
          event: {
            type: 'shipMoved',
            shipId: ship0.id,
            from: { q: 10, r: 10 },
            to: { q: -20, r: 10 },
            path: [
              { q: 10, r: 10 },
              { q: -20, r: 10 },
            ],
            fuelSpent: 0,
            fuelRemaining: ship0.fuel,
            newVelocity: { dq: 0, dr: 0 },
            lifecycle: 'active',
            overloadUsed: false,
            pendingGravityEffects: [],
          },
        },
      ],
      map,
      base,
    );
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;
    expect(projected.value.ships[0].detected).toBe(true);
    expect(projected.value.ships[1].detected).toBe(true);
  });

  it('projects heroismAvailable, escapeMoralVictoryAchieved, totalFuelSpent, and cargoTransferred', () => {
    // 1. Heroism award & one-time consumption + Escape moral victory persisting across recovery
    const escBase = createGameOrThrow(
      SCENARIOS.escape,
      map,
      asGameId('PROJ-HERO'),
      findBaseHex,
    );
    escBase.phase = 'combat';
    escBase.activePlayer = 0;
    const pilgrim = escBase.ships[0]; // transport (combat 1)
    const enforcer = escBase.ships.find((s) => s.owner === 1); // corvette (combat 2)
    if (!enforcer) throw new Error('expected enforcer');

    const heroProj = projectGameStateFromStream(
      [
        // Underdog pilgrim (1) hits enforcer (2) for D2 -> earns heroism + moral victory!
        {
          gameId: asGameId('PROJ-HERO'),
          seq: 1,
          ts: 1,
          actor: 0,
          event: {
            type: 'combatAttack',
            attackerIds: [pilgrim.id],
            targetId: enforcer.id,
            targetType: 'ship',
            attackType: 'gun',
            odds: '1:2',
            attackStrength: 1,
            defendStrength: 2,
            rangeMod: 0,
            velocityMod: 0,
            roll: 6,
            modifiedRoll: 6,
            damageType: 'disabled',
            disabledTurns: 2,
          },
        },
        // Turn advances twice so enforcer recovers to D1; moral victory must remain true!
        {
          gameId: asGameId('PROJ-HERO'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: { type: 'turnAdvanced', turn: 1, activePlayer: 1 },
        },
        {
          gameId: asGameId('PROJ-HERO'),
          seq: 3,
          ts: 3,
          actor: 1,
          event: { type: 'turnAdvanced', turn: 2, activePlayer: 0 },
        },
        // Pilgrim attacks again -> consumes one-time heroism (miss, does not re-earn).
        {
          gameId: asGameId('PROJ-HERO'),
          seq: 4,
          ts: 4,
          actor: 0,
          event: {
            type: 'combatAttack',
            attackerIds: [pilgrim.id],
            targetId: enforcer.id,
            targetType: 'ship',
            attackType: 'gun',
            odds: '1:2',
            attackStrength: 1,
            defendStrength: 2,
            rangeMod: 0,
            velocityMod: 0,
            roll: 1,
            modifiedRoll: 2,
            damageType: 'none',
            disabledTurns: 0,
          },
        },
      ],
      map,
      escBase,
    );
    expect(heroProj.ok).toBe(true);
    if (!heroProj.ok) return;
    expect(heroProj.value.escapeMoralVictoryAchieved).toBe(true);
    expect(
      heroProj.value.ships.find((s) => s.id === pilgrim.id)?.heroismAvailable,
    ).toBe(false);

    // 2. Grand Tour totalFuelSpent excludes crashed moves and includes surviving moves
    const tourBase = createGameOrThrow(
      SCENARIOS.grandTour,
      map,
      asGameId('PROJ-FUEL'),
      findBaseHex,
    );
    const p0Ship = tourBase.ships[0];
    const p1Ship = tourBase.ships[1];
    const fuelProj = projectGameStateFromStream(
      [
        {
          gameId: asGameId('PROJ-FUEL'),
          seq: 1,
          ts: 1,
          actor: 0,
          event: {
            type: 'shipMoved',
            shipId: p0Ship.id,
            from: p0Ship.position,
            to: { q: p0Ship.position.q + 1, r: p0Ship.position.r },
            path: [
              p0Ship.position,
              { q: p0Ship.position.q + 1, r: p0Ship.position.r },
            ],
            fuelSpent: 1,
            fuelRemaining: p0Ship.fuel - 1,
            newVelocity: { dq: 1, dr: 0 },
            lifecycle: 'active',
            overloadUsed: false,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('PROJ-FUEL'),
          seq: 2,
          ts: 2,
          actor: 0,
          event: { type: 'turnAdvanced', turn: 1, activePlayer: 1 },
        },
        {
          gameId: asGameId('PROJ-FUEL'),
          seq: 3,
          ts: 3,
          actor: 1,
          event: {
            type: 'shipMoved',
            shipId: p1Ship.id,
            from: p1Ship.position,
            to: { q: p1Ship.position.q + 1, r: p1Ship.position.r },
            path: [
              p1Ship.position,
              { q: p1Ship.position.q + 1, r: p1Ship.position.r },
            ],
            fuelSpent: 1,
            fuelRemaining: p1Ship.fuel - 1,
            newVelocity: { dq: 1, dr: 0 },
            lifecycle: 'active',
            overloadUsed: false,
            pendingGravityEffects: [],
          },
        },
        {
          gameId: asGameId('PROJ-FUEL'),
          seq: 4,
          ts: 4,
          actor: 1,
          event: {
            type: 'shipCrashed',
            shipId: p1Ship.id,
            hex: { q: p1Ship.position.q + 1, r: p1Ship.position.r },
          },
        },
      ],
      map,
      tourBase,
    );
    expect(fuelProj.ok).toBe(true);
    if (!fuelProj.ok) return;
    expect(fuelProj.value.players[0].totalFuelSpent).toBe(1);
    expect(fuelProj.value.players[1].totalFuelSpent).toBe(0);

    // 3. cargoTransferred consumes source free capacity (cargoUsed += amount) and reloads target (cargoUsed -= amount)
    const convoyBase = createGameOrThrow(
      SCENARIOS.convoy,
      map,
      asGameId('PROJ-CARGO'),
      findBaseHex,
    );
    convoyBase.ships[0].cargoUsed = 0;
    convoyBase.ships[2].cargoUsed = 20;
    const cargoProj = projectGameStateFromStream(
      [
        {
          gameId: asGameId('PROJ-CARGO'),
          seq: 1,
          ts: 1,
          actor: 0,
          event: {
            type: 'cargoTransferred',
            fromShipId: convoyBase.ships[0].id,
            toShipId: convoyBase.ships[2].id,
            amount: 10,
          },
        },
      ],
      map,
      convoyBase,
    );
    expect(cargoProj.ok).toBe(true);
    if (!cargoProj.ok) return;
    expect(cargoProj.value.ships[0].cargoUsed).toBe(10);
    expect(cargoProj.value.ships[2].cargoUsed).toBe(10);
  });
});
