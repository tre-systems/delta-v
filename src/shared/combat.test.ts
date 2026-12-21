import { describe, expect, it } from 'vitest';

import {
  applyDamage,
  canAttack,
  canBaseHitNuke,
  canCounterattack,
  computeCounterattackRangeMod,
  computeGroupRangeMod,
  computeGroupVelocityMod,
  computeOdds,
  computeRangeMod,
  computeRangeModToTarget,
  computeVelocityMod,
  computeVelocityModToTarget,
  getCombatStrength,
  getCounterattackers,
  hasLineOfSight,
  lookupGunCombat,
  lookupOtherDamage,
  resolveBaseDefense,
  resolveCombat,
  rollD6,
} from './combat';
import { SHIP_STATS, type ShipType } from './constants';
import { asHexKey, hexKey } from './hex';
import { asOrdnanceId, asShipId } from './ids';
import { buildSolarSystemMap, findBaseHexes } from './map-data';
import type { Ship, SolarSystemMap } from './types';

const makeShip = (overrides: Partial<Ship> = {}): Ship => ({
  id: asShipId('test'),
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
  ...overrides,
});

describe('computeOdds', () => {
  it('returns 4:1 for overwhelming advantage', () => {
    expect(computeOdds(16, 2)).toBe('4:1');
  });

  it('returns 3:1 for 3x advantage', () => {
    expect(computeOdds(6, 2)).toBe('3:1');
  });

  it('returns 2:1 for 2x advantage', () => {
    expect(computeOdds(4, 2)).toBe('2:1');
  });

  it('returns 1:1 for equal strength', () => {
    expect(computeOdds(2, 2)).toBe('1:1');
  });

  it('returns 1:2 for half strength', () => {
    expect(computeOdds(1, 2)).toBe('1:2');
  });

  it('returns 1:4 for very weak attacker', () => {
    expect(computeOdds(1, 8)).toBe('1:4');
  });

  it('handles zero defender', () => {
    expect(computeOdds(1, 0)).toBe('4:1');
  });

  it('handles zero attacker', () => {
    expect(computeOdds(0, 2)).toBe('1:4');
  });
});

describe('computeRangeMod', () => {
  it('returns 0 for same hex', () => {
    const a = makeShip({ position: { q: 0, r: 0 } });
    const b = makeShip({ position: { q: 0, r: 0 } });

    expect(computeRangeMod(a, b)).toBe(0);
  });

  it('returns distance for different hexes', () => {
    const a = makeShip({ position: { q: 0, r: 0 } });
    const b = makeShip({ position: { q: 3, r: -1 } });

    expect(computeRangeMod(a, b)).toBe(3);
  });

  it('uses closest approach from the most recent movement path', () => {
    const a = makeShip({
      position: { q: 0, r: 0 },
      lastMovementPath: [
        { q: 3, r: 0 },
        { q: 2, r: 0 },
        { q: 1, r: 0 },
        { q: 0, r: 0 },
      ],
    });
    const b = makeShip({ position: { q: 3, r: 1 } });

    expect(computeRangeMod(a, b)).toBe(1);
  });
});

describe('computeVelocityMod', () => {
  it('returns 0 for same velocity', () => {
    const a = makeShip({ velocity: { dq: 1, dr: 0 } });
    const b = makeShip({ velocity: { dq: 1, dr: 0 } });

    expect(computeVelocityMod(a, b)).toBe(0);
  });

  it('returns 0 for velocity diff <= 2', () => {
    const a = makeShip({ velocity: { dq: 2, dr: 0 } });
    const b = makeShip({ velocity: { dq: 0, dr: 0 } });

    expect(computeVelocityMod(a, b)).toBe(0);
  });

  it('returns diff - 2 for velocity diff > 2', () => {
    const a = makeShip({ velocity: { dq: 5, dr: 0 } });
    const b = makeShip({ velocity: { dq: 0, dr: 0 } });

    expect(computeVelocityMod(a, b)).toBe(3);
  });
});

describe('getCombatStrength', () => {
  it('returns combat value for healthy ship', () => {
    expect(getCombatStrength([makeShip()])).toBe(2);
  });

  it('returns 0 for destroyed ship', () => {
    expect(getCombatStrength([makeShip({ lifecycle: 'destroyed' })])).toBe(0);
  });

  it('returns 0 for disabled ship', () => {
    expect(
      getCombatStrength([makeShip({ damage: { disabledTurns: 1 } })]),
    ).toBe(0);
  });

  it('returns combat value for disabled dreadnaught', () => {
    expect(
      getCombatStrength([
        makeShip({
          type: 'dreadnaught',
          damage: { disabledTurns: 2 },
        }),
      ]),
    ).toBe(SHIP_STATS.dreadnaught.combat);
  });

  it('returns combat value for D1-disabled orbital base only', () => {
    expect(
      getCombatStrength([
        makeShip({
          type: 'orbitalBase',
          damage: { disabledTurns: 1 },
        }),
      ]),
    ).toBe(SHIP_STATS.orbitalBase.combat);

    expect(
      getCombatStrength([
        makeShip({
          type: 'orbitalBase',
          damage: { disabledTurns: 2 },
        }),
      ]),
    ).toBe(0);
  });

  it('sums combat values of multiple ships', () => {
    const ships = [makeShip(), makeShip({ id: asShipId('s2') })];

    expect(getCombatStrength(ships)).toBe(4);
  });
});

describe('canAttack', () => {
  it('corvette can attack', () => {
    expect(canAttack(makeShip())).toBe(true);
  });

  it('transport cannot attack (defensive only)', () => {
    expect(canAttack(makeShip({ type: 'transport' }))).toBe(false);
  });

  it('disabled ship cannot attack', () => {
    expect(canAttack(makeShip({ damage: { disabledTurns: 1 } }))).toBe(false);
  });

  it('disabled dreadnaught can still attack (rulebook p.6 exception)', () => {
    expect(
      canAttack(
        makeShip({
          type: 'dreadnaught',
          damage: { disabledTurns: 3 },
        }),
      ),
    ).toBe(true);
  });

  it('destroyed dreadnaught cannot attack', () => {
    expect(
      canAttack(makeShip({ type: 'dreadnaught', lifecycle: 'destroyed' })),
    ).toBe(false);
  });

  it('D1-disabled orbital base can still attack (rulebook p.6)', () => {
    expect(
      canAttack(
        makeShip({
          type: 'orbitalBase',
          damage: { disabledTurns: 1 },
        }),
      ),
    ).toBe(true);
  });

  it('D2+ disabled orbital base cannot attack', () => {
    expect(
      canAttack(
        makeShip({
          type: 'orbitalBase',
          damage: { disabledTurns: 2 },
        }),
      ),
    ).toBe(false);
  });

  it('destroyed ship cannot attack', () => {
    expect(canAttack(makeShip({ lifecycle: 'destroyed' }))).toBe(false);
  });
});

describe('canCounterattack', () => {
  it('transport cannot counterattack', () => {
    expect(canCounterattack(makeShip({ type: 'transport' }))).toBe(false);
  });

  it('disabled ship cannot counterattack', () => {
    expect(canCounterattack(makeShip({ damage: { disabledTurns: 1 } }))).toBe(
      false,
    );
  });

  it('disabled dreadnaught can still counterattack (rulebook p.6 exception)', () => {
    expect(
      canCounterattack(
        makeShip({
          type: 'dreadnaught',
          damage: { disabledTurns: 2 },
        }),
      ),
    ).toBe(true);
  });

  it('destroyed dreadnaught cannot counterattack', () => {
    expect(
      canCounterattack(
        makeShip({ type: 'dreadnaught', lifecycle: 'destroyed' }),
      ),
    ).toBe(false);
  });

  it('D1-disabled orbital base can still counterattack (rulebook p.6)', () => {
    expect(
      canCounterattack(
        makeShip({
          type: 'orbitalBase',
          damage: { disabledTurns: 1 },
        }),
      ),
    ).toBe(true);
  });

  it('D2+ disabled orbital base cannot counterattack', () => {
    expect(
      canCounterattack(
        makeShip({
          type: 'orbitalBase',
          damage: { disabledTurns: 2 },
        }),
      ),
    ).toBe(false);
  });
});

describe('group combat helpers', () => {
  it('uses the worst range modifier across multiple attackers', () => {
    const close = makeShip({
      id: asShipId('close'),
      position: { q: 0, r: 0 },
    });
    const far = makeShip({
      id: asShipId('far'),
      position: { q: 6, r: 0 },
      lastMovementPath: [{ q: 6, r: 0 }],
    });
    const target = makeShip({
      id: asShipId('t'),
      position: { q: 1, r: 0 },
    });

    expect(computeGroupRangeMod([close, far], target)).toBe(5);
  });

  it('uses the worst velocity modifier across multiple attackers', () => {
    const slow = makeShip({
      id: asShipId('slow'),
      velocity: { dq: 2, dr: 0 },
    });
    const fast = makeShip({
      id: asShipId('fast'),
      velocity: { dq: 6, dr: 0 },
    });
    const target = makeShip({
      id: asShipId('t'),
      velocity: { dq: 0, dr: 0 },
    });

    expect(computeGroupVelocityMod([slow, fast], target)).toBe(4);
  });
});

describe('line of sight', () => {
  it('is blocked by body hexes between attacker and target', () => {
    const attacker = makeShip({ position: { q: 0, r: 0 } });
    const target = makeShip({ position: { q: 2, r: 0 } });
    const map: SolarSystemMap = {
      hexes: new Map([
        [
          asHexKey('1,0'),
          {
            terrain: 'planetSurface',
            body: { name: 'Body', destructive: false },
          },
        ],
      ]),
      bodies: [],
      bounds: { minQ: -5, maxQ: 5, minR: -5, maxR: 5 },
    };

    expect(hasLineOfSight(attacker, target, map)).toBe(false);
  });

  it('treats edge-grazing body hexes as non-blocking in both directions', () => {
    const attacker = makeShip({ position: { q: -3, r: -3 } });
    const target = makeShip({
      id: asShipId('target'),
      owner: 1,
      originalOwner: 1,
      position: { q: 0, r: -2 },
    });
    const reverseAttacker = makeShip({
      id: asShipId('reverse-attacker'),
      owner: 1,
      originalOwner: 1,
      position: target.position,
    });
    const reverseTarget = makeShip({
      id: asShipId('reverse-target'),
      position: attacker.position,
    });
    const map: SolarSystemMap = {
      hexes: new Map([
        [
          asHexKey('-1,-3'),
          {
            terrain: 'planetSurface',
            body: { name: 'Graze', destructive: false },
          },
        ],
      ]),
      bodies: [],
      bounds: { minQ: -5, maxQ: 5, minR: -5, maxR: 5 },
    };

    expect(hasLineOfSight(attacker, target, map)).toBe(true);
    expect(hasLineOfSight(reverseAttacker, reverseTarget, map)).toBe(true);
  });
});

describe('counterattack groups', () => {
  it('includes same-hex same-course allied ships in the counterattack', () => {
    const target = makeShip({
      id: asShipId('target'),
      owner: 1,
      originalOwner: 0,
      position: { q: 1, r: 0 },
      velocity: { dq: 1, dr: 0 },
    });
    const escort = makeShip({
      id: asShipId('escort'),
      owner: 1,
      originalOwner: 0,
      type: 'packet',
      position: { q: 1, r: 0 },
      velocity: { dq: 1, dr: 0 },
    });
    const outsider = makeShip({
      id: asShipId('outsider'),
      owner: 1,
      originalOwner: 0,
      position: { q: 2, r: 0 },
      velocity: { dq: 1, dr: 0 },
    });
    const ships = [target, escort, outsider];

    expect(getCounterattackers(target, ships).map((ship) => ship.id)).toEqual([
      'target',
      'escort',
    ]);
  });
});

describe('lookupGunCombat', () => {
  it('1:4 odds, roll 0 = no effect', () => {
    expect(lookupGunCombat('1:4', 0)).toEqual({
      type: 'none',
      disabledTurns: 0,
    });
  });

  it('4:1 odds, roll 6 = eliminated', () => {
    expect(lookupGunCombat('4:1', 6)).toEqual({
      type: 'eliminated',
      disabledTurns: 0,
    });
  });

  it('1:1 odds, roll 4 = D2', () => {
    expect(lookupGunCombat('1:1', 4)).toEqual({
      type: 'disabled',
      disabledTurns: 2,
    });
  });

  it('2:1 odds, roll 5 = D4', () => {
    expect(lookupGunCombat('2:1', 5)).toEqual({
      type: 'disabled',
      disabledTurns: 4,
    });
  });

  it('clamps roll to 0-6 range', () => {
    expect(lookupGunCombat('1:1', -5)).toEqual({
      type: 'none',
      disabledTurns: 0,
    });

    expect(lookupGunCombat('1:1', 10)).toEqual({
      type: 'disabled',
      disabledTurns: 4,
    });
  });
});

describe('lookupOtherDamage', () => {
  it('torpedo roll 1 = no effect', () => {
    expect(lookupOtherDamage(1, 'torpedo')).toEqual({
      type: 'none',
      disabledTurns: 0,
    });
  });

  it('torpedo roll 2 = D1', () => {
    expect(lookupOtherDamage(2, 'torpedo')).toEqual({
      type: 'disabled',
      disabledTurns: 1,
    });
  });

  it('torpedo roll 6 = D3', () => {
    expect(lookupOtherDamage(6, 'torpedo')).toEqual({
      type: 'disabled',
      disabledTurns: 3,
    });
  });

  it('mine roll 4 = no effect', () => {
    expect(lookupOtherDamage(4, 'mine')).toEqual({
      type: 'none',
      disabledTurns: 0,
    });
  });

  it('mine roll 5 = D2', () => {
    expect(lookupOtherDamage(5, 'mine')).toEqual({
      type: 'disabled',
      disabledTurns: 2,
    });
  });

  it('asteroid roll 5 = D1', () => {
    expect(lookupOtherDamage(5, 'asteroid')).toEqual({
      type: 'disabled',
      disabledTurns: 1,
    });
  });

  it('asteroid roll 6 = D1 (2018 rulebook OTHER DAMAGE column)', () => {
    expect(lookupOtherDamage(6, 'asteroid')).toEqual({
      type: 'disabled',
      disabledTurns: 1,
    });
  });

  it('ram roll 5 = D3', () => {
    expect(lookupOtherDamage(5, 'ram')).toEqual({
      type: 'disabled',
      disabledTurns: 3,
    });
  });

  it('ram roll 6 = D5', () => {
    expect(lookupOtherDamage(6, 'ram')).toEqual({
      type: 'disabled',
      disabledTurns: 5,
    });
  });

  it('defaults to torpedo when no source specified', () => {
    expect(lookupOtherDamage(3)).toEqual({
      type: 'disabled',
      disabledTurns: 1,
    });
  });
});

describe('applyDamage', () => {
  it('no effect does nothing', () => {
    const ship = makeShip();

    const result = applyDamage(ship, {
      type: 'none',
      disabledTurns: 0,
    });

    expect(result).toBe(false);
    expect(ship.lifecycle).toBe('active');
  });

  it('eliminated destroys ship', () => {
    const ship = makeShip();

    const result = applyDamage(ship, {
      type: 'eliminated',
      disabledTurns: 0,
    });

    expect(result).toBe(true);
    expect(ship.lifecycle).toBe('destroyed');
  });

  it('disabled adds turns cumulatively', () => {
    const ship = makeShip();

    applyDamage(ship, { type: 'disabled', disabledTurns: 3 });

    expect(ship.damage.disabledTurns).toBe(3);

    applyDamage(ship, { type: 'disabled', disabledTurns: 2 });

    expect(ship.damage.disabledTurns).toBe(5);
  });

  it('cumulative disabled >= 8 eliminates ship', () => {
    const ship = makeShip();

    applyDamage(ship, { type: 'disabled', disabledTurns: 4 });

    const result = applyDamage(ship, {
      type: 'disabled',
      disabledTurns: 4,
    });

    expect(result).toBe(true);
    expect(ship.lifecycle).toBe('destroyed');
  });
});

describe('rollD6', () => {
  it('returns value between 1 and 6', () => {
    for (let i = 0; i < 100; i++) {
      const roll = rollD6(Math.random);

      expect(roll).toBeGreaterThanOrEqual(1);
      expect(roll).toBeLessThanOrEqual(6);
    }
  });

  it('uses provided RNG', () => {
    expect(rollD6(() => 0.0)).toBe(1);
    expect(rollD6(() => 0.99)).toBe(6);
  });
});

describe('resolveCombat', () => {
  it('resolves attack with deterministic RNG', () => {
    const attacker = makeShip({
      id: asShipId('a'),
      owner: 0,
      originalOwner: 0,
      position: { q: 0, r: 0 },
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      position: { q: 1, r: 0 },
    });
    const rng = () => 0.7; // roll 5

    const result = resolveCombat([attacker], target, [attacker, target], rng);

    expect(result.attackerIds).toEqual(['a']);
    expect(result.targetId).toBe('t');
    expect(result.odds).toBe('1:1');
    expect(result.rangeMod).toBe(1);
    expect(result.dieRoll).toBe(5);
    // modifiedRoll = 5 - 1 (range) - 0 (velocity) = 4
    expect(result.modifiedRoll).toBe(4);
    // At 1:1 odds, modified roll 4 = D2 per PDF Gun Combat Table
    expect(result.damageResult.type).toBe('disabled');
    expect(result.damageResult.disabledTurns).toBe(2);
    expect(result.counterattack).not.toBeNull();
    expect(attacker.damage.disabledTurns).toBe(2);
  });

  it('counterattack when target survives undamaged', () => {
    const attacker = makeShip({
      id: asShipId('a'),
      owner: 0,
      originalOwner: 0,
      position: { q: 0, r: 0 },
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      position: { q: 1, r: 0 },
    });
    const rng = () => 0.0; // roll 1, modifiedRoll = 0 -> no effect at 1:1

    const result = resolveCombat([attacker], target, [attacker, target], rng);

    expect(result.damageResult.type).toBe('none');
    expect(result.counterattack).not.toBeNull();
    expect(result.counterattack?.attackerIds).toEqual(['t']);
    expect(result.counterattack?.targetId).toBe('a');
  });

  it('target still counterattacks even if the attack destroys it', () => {
    const attacker = makeShip({
      id: asShipId('a'),
      owner: 0,
      originalOwner: 0,
      type: 'dreadnaught',
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      position: { q: 0, r: 0 },
    });
    const rng = () => 0.99; // roll 6

    const result = resolveCombat([attacker], target, [attacker, target], rng);

    expect(result.damageResult.type).toBe('eliminated');
    expect(target.lifecycle).toBe('destroyed');
    expect(result.counterattack).not.toBeNull();
    expect(attacker.damage.disabledTurns).toBeGreaterThan(0);
  });

  it('defensive-only ships do not counterattack', () => {
    const attacker = makeShip({ id: asShipId('a'), owner: 0 });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      type: 'transport',
    });
    const rng = () => 0.0; // roll 1

    const result = resolveCombat([attacker], target, [attacker, target], rng);

    expect(result.counterattack).toBeNull();
  });

  it('multiple attackers combine strength', () => {
    const a1 = makeShip({ id: asShipId('a1'), owner: 0 });
    const a2 = makeShip({ id: asShipId('a2'), owner: 0 });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      position: { q: 1, r: 0 },
    });
    const rng = () => 0.5;

    const result = resolveCombat([a1, a2], target, [a1, a2, target], rng);

    expect(result.attackStrength).toBe(4);
    expect(result.defendStrength).toBe(2);
    expect(result.odds).toBe('2:1');
  });

  it('supports declared reduced-strength attacks', () => {
    const attacker = makeShip({
      id: asShipId('a'),
      owner: 0,
      originalOwner: 0,
      type: 'dreadnaught',
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      position: { q: 0, r: 0 },
    });

    const result = resolveCombat(
      [attacker],
      target,
      [attacker, target],
      () => 0.5,
      undefined,
      2,
    );

    expect(result.attackStrength).toBe(2);
    expect(result.defendStrength).toBe(2);
    expect(result.odds).toBe('1:1');
  });

  it('uses the full attacking group strength as the defender value for counterattacks', () => {
    const attacker = makeShip({
      id: asShipId('a'),
      owner: 0,
      originalOwner: 0,
      type: 'dreadnaught',
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      position: { q: 0, r: 0 },
    });

    const result = resolveCombat(
      [attacker],
      target,
      [attacker, target],
      () => 0.5,
      undefined,
      2,
    );

    expect(result.counterattack).not.toBeNull();
    expect(result.counterattack?.defendStrength).toBe(15);
    expect(result.counterattack?.odds).toBe('1:4');
  });

  it('recomputes range and velocity modifiers for counterattacks', () => {
    const strongAttacker = makeShip({
      id: asShipId('a-strong'),
      owner: 0,
      originalOwner: 0,
      type: 'dreadnaught',
      position: { q: 1, r: 0 },
      velocity: { dq: 0, dr: 0 },
    });
    const weakAttacker = makeShip({
      id: asShipId('a-weak'),
      owner: 0,
      originalOwner: 0,
      type: 'corvette',
      position: { q: 4, r: 0 },
      velocity: { dq: 6, dr: 0 },
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 1,
      type: 'frigate',
      position: { q: 0, r: 0 },
      velocity: { dq: 0, dr: 0 },
    });

    const result = resolveCombat(
      [strongAttacker, weakAttacker],
      target,
      [strongAttacker, weakAttacker, target],
      () => 0.5,
    );

    expect(result.rangeMod).toBe(4);
    expect(result.velocityMod).toBe(4);
    expect(result.counterattack).not.toBeNull();
    expect(result.counterattack?.targetId).toBe('a-strong');
    expect(result.counterattack?.rangeMod).toBe(1);
    expect(result.counterattack?.velocityMod).toBe(0);
  });
});

describe('capture mechanics', () => {
  it('captured ships cannot attack', () => {
    const ship = makeShip({ control: 'captured' });

    expect(canAttack(ship)).toBe(false);
  });

  it('captured ships cannot counterattack', () => {
    const ship = makeShip({ control: 'captured' });

    expect(canCounterattack(ship)).toBe(false);
  });

  it('non-captured ships can attack normally', () => {
    const ship = makeShip({});

    expect(canAttack(ship)).toBe(true);
  });
});

describe('heroism', () => {
  it('grants heroism to an underdog attacker that achieves D2 or better', () => {
    const attacker = makeShip({
      id: asShipId('a'),
      owner: 0,
      originalOwner: 0,
      type: 'corvette',
      position: { q: 0, r: 0 },
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      type: 'corsair',
      position: { q: 0, r: 0 },
    });

    // Roll 6 -> at 1:2 odds (2 vs 4), modified roll 6 -> D3 per PDF table
    resolveCombat([attacker], target, [attacker, target], () => 0.999);

    expect(attacker.heroismAvailable).toBe(true);
  });

  it('does not grant heroism at even odds', () => {
    const attacker = makeShip({
      id: asShipId('a'),
      owner: 0,
      originalOwner: 0,
      type: 'corvette',
      position: { q: 0, r: 0 },
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      type: 'corvette',
      position: { q: 0, r: 0 },
    });

    // Roll 1 -> at 1:1 odds, modified roll 1 -> no effect
    resolveCombat([attacker], target, [attacker, target], () => 0.001);

    expect(target.heroismAvailable).toBeFalsy();
  });

  it('applies +1 heroism bonus to attack roll', () => {
    const attacker = makeShip({
      id: asShipId('a'),
      owner: 0,
      originalOwner: 0,
      type: 'corvette',
      position: { q: 0, r: 0 },
      heroismAvailable: true,
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      type: 'corvette',
      position: { q: 0, r: 0 },
    });

    // rng returns fixed value -> die roll 3 + heroism +1 = modified 4
    const result = resolveCombat(
      [attacker],
      target,
      [attacker, target],
      () => 0.34,
    );

    expect(result.modifiedRoll).toBe(4);
    expect(attacker.heroismAvailable).toBe(false);
  });

  it('heroism is consumed after a single use', () => {
    const attacker = makeShip({
      id: asShipId('a'),
      owner: 0,
      originalOwner: 0,
      type: 'corvette',
      position: { q: 0, r: 0 },
      heroismAvailable: true,
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 0,
      type: 'corvette',
      position: { q: 0, r: 0 },
    });

    resolveCombat([attacker], target, [attacker, target], () => 0.5);

    expect(attacker.heroismAvailable).toBe(false);
  });
});

describe('Triplanetary 2018 gun combat geometry (backlog rulebook audit)', () => {
  it('range modifier uses closest approach on lastMovementPath vs defender position', () => {
    const attacker = makeShip({
      id: asShipId('a'),
      owner: 0,
      originalOwner: 0,
      position: { q: 10, r: 0 },
      lastMovementPath: [
        { q: 0, r: 0 },
        { q: 5, r: 0 },
        { q: 10, r: 0 },
      ],
    });
    const target = makeShip({
      id: asShipId('t'),
      owner: 1,
      originalOwner: 1,
      position: { q: 5, r: 0 },
    });
    // Closest point on the attacker's path is (5,0): range 0, not distance
    // from the endpoint (10,0) which would be 5.
    expect(computeRangeModToTarget(attacker, target)).toBe(0);
  });

  it('velocity modifier ignores the first two hexes of relative velocity', () => {
    const still = makeShip({
      id: asShipId('s'),
      owner: 0,
      originalOwner: 0,
      velocity: { dq: 0, dr: 0 },
    });
    const matchVel = makeShip({
      id: asShipId('m'),
      owner: 1,
      originalOwner: 1,
      velocity: { dq: 2, dr: 0 },
    });
    const overThreshold = makeShip({
      id: asShipId('o'),
      owner: 1,
      originalOwner: 1,
      velocity: { dq: 5, dr: 0 },
    });
    expect(computeVelocityModToTarget(still, matchVel)).toBe(0);
    expect(computeVelocityModToTarget(still, overThreshold)).toBe(3);
  });

  it('only warships and orbital bases are flagged to launch torpedoes', () => {
    const torpedoCapable: ShipType[] = [];
    const notTorpedo: ShipType[] = [];
    for (const type of Object.keys(SHIP_STATS) as ShipType[]) {
      if (SHIP_STATS[type].canLaunchTorpedoes) {
        torpedoCapable.push(type);
      } else {
        notTorpedo.push(type);
      }
    }
    expect(new Set(torpedoCapable)).toEqual(
      new Set<ShipType>([
        'corvette',
        'corsair',
        'frigate',
        'dreadnaught',
        'torch',
        'orbitalBase',
      ]),
    );
    expect(notTorpedo).toEqual(
      expect.arrayContaining(['transport', 'packet', 'tanker', 'liner']),
    );
  });

  it('counterattack range ignores defender stale prior-turn lastMovementPath (ghost-trail fix)', () => {
    const attacker = makeShip({
      id: asShipId('att'),
      owner: 0,
      originalOwner: 0,
      type: 'corvette',
      position: { q: 10, r: 0 },
      lastMovementPath: [
        { q: 9, r: 0 },
        { q: 10, r: 0 },
      ],
    });
    // Defender is currently at (0, 0), 9 hexes away from attacker's path,
    // but has a stale prior-turn lastMovementPath passing right next to (10, 0).
    const defender = makeShip({
      id: asShipId('def'),
      owner: 1,
      originalOwner: 1,
      type: 'corvette',
      position: { q: 0, r: 0 },
      lastMovementPath: [
        { q: 10, r: 0 },
        { q: 5, r: 0 },
        { q: 0, r: 0 },
      ],
    });

    expect(computeCounterattackRangeMod([defender], attacker)).toBe(9);
    const result = resolveCombat(
      [attacker],
      defender,
      [attacker, defender],
      () => 0.5,
    );
    expect(result.rangeMod).toBe(9);
    expect(result.counterattack?.rangeMod).toBe(9);
  });

  it('checks LOS across all movement path hexes and measures range from closest visible hex', () => {
    const blockedMap: SolarSystemMap = {
      hexes: new Map([
        [
          asHexKey('0,1'),
          {
            terrain: 'planetSurface',
            body: { name: 'Rock', destructive: false },
          },
        ],
      ]),
      bodies: [],
      bounds: { minQ: -5, maxQ: 5, minR: -5, maxR: 5 },
    };
    // Closest hex on path (0,0) is blocked by Rock at (0,1) from target (0,2),
    // but hex (1,0) on lastMovementPath has clear LOS to (0,2) at distance 2.
    const attacker = makeShip({
      id: asShipId('att'),
      owner: 0,
      position: { q: 0, r: 0 },
      lastMovementPath: [
        { q: 1, r: 0 },
        { q: 0, r: 0 },
      ],
    });
    const target = makeShip({
      id: asShipId('tgt'),
      owner: 1,
      position: { q: 0, r: 2 },
    });

    expect(hasLineOfSight(attacker, target, blockedMap)).toBe(true);
    expect(computeRangeMod(attacker, target, blockedMap)).toBe(2);
  });

  it('heroism requires full group underdog strength and is consumed on counterattack use', () => {
    // Full group strength is 4 (corsair) vs defender strength 2 (corvette):
    // lowering declaredAttackStrength to 1 must NOT award underdog heroism.
    const corsair = makeShip({
      id: asShipId('att'),
      owner: 0,
      type: 'corsair',
      position: { q: 0, r: 0 },
    });
    const target = makeShip({
      id: asShipId('tgt'),
      owner: 1,
      type: 'corvette',
      position: { q: 0, r: 0 },
      heroismAvailable: true,
    });

    const result = resolveCombat(
      [corsair],
      target,
      [corsair, target],
      () => 0.99,
      undefined,
      1,
    );
    expect(result.damageResult.type).not.toBe('none');
    expect(corsair.heroismAvailable).toBe(false);
    // Counterattack consumed the defender's one-time heroism bonus.
    expect(target.heroismAvailable).toBe(false);
  });

  it('base defense fires once at dist 0 on Mars, covers single-base Io, and skips unhittable nukes', () => {
    const map = buildSolarSystemMap();
    const marsBases = findBaseHexes(map, 'Mars');
    const ioBase = findBaseHexes(map, 'Io')[0];
    expect(marsBases).toHaveLength(6);
    expect(ioBase).toBeDefined();

    // Enemy orbiting directly over one Mars base must be fired on ONCE, not 3x.
    const marsResults = resolveBaseDefense(
      {
        ships: [
          makeShip({
            id: asShipId('enemy'),
            owner: 1,
            position: { ...marsBases[0] },
          }),
        ],
        players: [{ bases: marsBases.map(hexKey) }, { bases: [] }],
      },
      0,
      map,
      () => 0.5,
    );
    expect(marsResults).toHaveLength(1);
    expect(marsResults[0].attackerIds).toEqual([
      `base:${hexKey(marsBases[0])}`,
    ]);

    // Single-base moon Io fires at dist 0.
    const ioResults = resolveBaseDefense(
      {
        ships: [
          makeShip({
            id: asShipId('enemy-io'),
            owner: 1,
            position: { ...ioBase },
          }),
        ],
        players: [{ bases: [hexKey(ioBase)] }, { bases: [] }],
      },
      0,
      map,
      () => 0.5,
    );
    expect(ioResults).toHaveLength(1);

    // Anti-nuke gating: rangeMod + velocityMod <= 3 is hittable; > 3 is skipped.
    const nearNuke = {
      id: asOrdnanceId('nuke-near'),
      type: 'nuke' as const,
      owner: 1 as const,
      sourceShipId: null,
      position: { q: marsBases[0].q + 2, r: marsBases[0].r },
      velocity: { dq: 0, dr: 0 },
      turnsRemaining: 4,
      lifecycle: 'active' as const,
    };
    const farNuke = {
      ...nearNuke,
      id: asOrdnanceId('nuke-far'),
      position: { q: marsBases[0].q + 6, r: marsBases[0].r },
    };
    expect(canBaseHitNuke(marsBases[0], nearNuke, map)).toBe(true);
    expect(canBaseHitNuke(marsBases[0], farNuke, map)).toBe(false);

    const nukeResults = resolveBaseDefense(
      {
        ships: [],
        ordnance: [farNuke],
        players: [{ bases: [hexKey(marsBases[0])] }, { bases: [] }],
      },
      0,
      map,
      () => 0.99,
    );
    expect(nukeResults).toHaveLength(0);
  });
});
