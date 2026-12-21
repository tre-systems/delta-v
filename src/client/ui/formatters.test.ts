import { describe, expect, it } from 'vitest';
import { SHIP_STATS, UNLIMITED } from '../../shared/constants';
import { asShipId } from '../../shared/ids';
import type {
  CombatResult,
  MovementEvent,
  Ship,
} from '../../shared/types/domain';
import {
  formatCapacity,
  formatCombatResultEntries,
  formatMovementEventEntry,
  getLatencyStatus,
  getPhaseAlertCopy,
  parseJoinInput,
} from './formatters';

describe('formatCapacity', () => {
  it('shows ordinary amounts as plain numbers', () => {
    expect(formatCapacity(0)).toBe('0');
    expect(formatCapacity(20)).toBe('20');
  });

  it('shows the unlimited sentinel as the infinity symbol', () => {
    expect(formatCapacity(UNLIMITED)).toBe('∞');
    expect(formatCapacity(SHIP_STATS.torch.fuel)).toBe('∞');
    expect(formatCapacity(SHIP_STATS.orbitalBase.cargo)).toBe('∞');
  });

  it('still shows infinity for a torch that has spent fuel', () => {
    expect(formatCapacity(SHIP_STATS.torch.fuel - 250)).toBe('∞');
  });
});

const createShip = (overrides: Partial<Ship> = {}): Ship => ({
  id: asShipId('ship-0'),
  type: 'corsair',
  owner: 0,
  originalOwner: 0,
  position: { q: 0, r: 0 },
  velocity: { dq: 0, dr: 0 },
  fuel: 20,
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

describe('ui formatters', () => {
  it('parses room links and raw codes', () => {
    const playerToken = 'A2345678901234567890123456789012';

    expect(
      parseJoinInput(
        ` https://delta-v.example/?code=abcde&playerToken=${playerToken} `,
        5,
      ),
    ).toEqual({
      code: 'ABCDE',
      playerToken,
    });

    expect(parseJoinInput('abcde', 5)).toEqual({
      code: 'ABCDE',
      playerToken: null,
    });

    expect(parseJoinInput('abc', 5)).toBeNull();
  });

  it('returns latency and phase alert presentation state', () => {
    expect(getLatencyStatus(null)).toEqual({
      text: '',
      className: 'latency-text',
    });

    expect(getLatencyStatus(180)).toEqual({
      text: '180ms',
      className: 'latency-text latency-ok',
    });

    expect(getPhaseAlertCopy('combat', false)).toEqual({
      title: 'Combat',
      subtitle: "OPPONENT'S TURN",
      subtitleColor: 'var(--warning)',
    });

    expect(getPhaseAlertCopy('logistics', true)).toEqual({
      title: 'Logistics',
      subtitle: 'YOUR TURN',
      subtitleColor: 'var(--accent)',
    });
  });

  it('formats movement event entries including captures', () => {
    const ships = [
      createShip({ id: asShipId('a'), type: 'corsair' }),
      createShip({ id: asShipId('b'), type: 'corvette', owner: 1 }),
    ];

    const capture: MovementEvent = {
      type: 'capture',
      shipId: asShipId('b'),
      hex: { q: 0, r: 0 },
      dieRoll: 0,
      damageType: 'captured',
      disabledTurns: 0,
      capturedBy: asShipId('a'),
    };

    const asteroid: MovementEvent = {
      type: 'asteroidHit',
      shipId: asShipId('a'),
      hex: { q: 1, r: 0 },
      dieRoll: 5,
      damageType: 'disabled',
      disabledTurns: 1,
    };

    expect(formatMovementEventEntry(capture, ships)).toEqual({
      text: 'Corvette has been CAPTURED by Corsair!',
      className: 'log-damage',
    });

    expect(formatMovementEventEntry(asteroid, ships)).toEqual({
      text: 'Corsair struck an asteroid! [Roll: 5] -> Systems disabled for 1T',
      className: 'log-damage',
    });

    expect(formatMovementEventEntry(asteroid, ships, 0)).toEqual({
      text: 'Your Corsair struck an asteroid! [Roll: 5] -> Systems disabled for 1T',
      className: 'log-damage',
    });

    expect(formatMovementEventEntry(asteroid, ships, 1)).toEqual({
      text: 'Enemy Corsair struck an asteroid! [Roll: 5] -> Systems disabled for 1T',
      className: 'log-damage',
    });
  });

  it('formats combat results and counterattacks for the game log', () => {
    const ships = [
      createShip({ id: asShipId('a'), type: 'corsair', owner: 0 }),
      createShip({ id: asShipId('b'), type: 'corvette', owner: 0 }),
      createShip({ id: asShipId('x'), type: 'frigate', owner: 1 }),
    ];

    const result: CombatResult = {
      attackerIds: [asShipId('a'), asShipId('b')],
      targetId: asShipId('x'),
      targetType: 'ship',
      attackType: 'gun',
      odds: '1:1',
      attackStrength: 6,
      defendStrength: 8,
      rangeMod: -1,
      velocityMod: 0,
      dieRoll: 4,
      modifiedRoll: 3,
      damageType: 'disabled',
      disabledTurns: 2,
      counterattack: {
        attackerIds: [asShipId('x')],
        targetId: asShipId('a'),
        targetType: 'ship',
        attackType: 'gun',
        odds: '2:1',
        attackStrength: 8,
        defendStrength: 4,
        rangeMod: 0,
        velocityMod: 0,
        dieRoll: 5,
        modifiedRoll: 5,
        damageType: 'none',
        disabledTurns: 0,
        counterattack: null,
      },
    };

    expect(formatCombatResultEntries(result, ships, 0)).toEqual([
      {
        text: 'Your Corsair & Your Corvette fired on Enemy Frigate [Odds: 1:1 (Range 1 (-1))] -> Roll: 4 -> DISABLED (2T)',
        className: 'log-damage',
      },
      {
        text: '  Target returned fire on Your Corsair: Miss',
        className: '',
      },
    ]);

    // Spectator view labels fleets as P1/P2 instead of Your/Enemy
    expect(formatCombatResultEntries(result, ships, -1)).toEqual([
      {
        text: 'P1 Corsair & P1 Corvette fired on P2 Frigate [Odds: 1:1 (Range 1 (-1))] -> Roll: 4 -> DISABLED (2T)',
        className: 'log-damage',
      },
      {
        text: '  Target returned fire on P1 Corsair: Miss',
        className: '',
      },
    ]);
  });

  it('formats asteroid hazard combat entries as environmental events', () => {
    const ships = [createShip({ id: asShipId('x'), type: 'packet', owner: 1 })];

    const result: CombatResult = {
      attackerIds: [],
      targetId: asShipId('x'),
      targetType: 'ship',
      attackType: 'asteroidHazard',
      odds: '1:1',
      attackStrength: 0,
      defendStrength: 0,
      rangeMod: 0,
      velocityMod: 0,
      dieRoll: 6,
      modifiedRoll: 6,
      damageType: 'disabled',
      disabledTurns: 1,
      counterattack: null,
    };

    expect(formatCombatResultEntries(result, ships, 0)).toEqual([
      {
        text: 'Enemy Packet struck an asteroid: DISABLED (1T) [Roll: 6]',
        className: 'log-damage',
      },
    ]);
  });
});
