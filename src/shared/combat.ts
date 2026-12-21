import {
  BASE_COMBAT_ODDS,
  BASE_FIRE_RANGE,
  DAMAGE_ELIMINATION_THRESHOLD,
  SHIP_STATS,
  VELOCITY_MODIFIER_THRESHOLD,
} from './constants';
import {
  analyzeHexLine,
  type HexCoord,
  type HexKey,
  hexDistance,
  hexEqual,
  hexKey,
  parseHexKey,
} from './hex';
import { asShipId, type ShipId } from './ids';
import { bodyHasGravity } from './map-data';
import type {
  CombatAttack,
  CombatResult,
  DamageType,
  Ordnance,
  Ship,
  SolarSystemMap,
} from './types';
import { clamp, sumBy } from './util';

export type { CombatAttack };

// --- Damage tables ---

// Gun Combat Results Table
// (see SPEC.md damage tables)
// Rows: modified die roll (<=0 through 6+)
// Columns: odds ratio index
//   (0=1:4, 1=1:2, 2=1:1, 3=2:1, 4=3:1, 5=4:1)
// Values: 0 = no effect, 1-5 = disabled that many
//   turns, 6 = eliminated
const GUN_COMBAT_TABLE: readonly (readonly number[])[] = [
  [0, 0, 0, 0, 0, 0], // roll <= 0
  [0, 0, 0, 0, 0, 2], // roll 1
  [0, 0, 0, 0, 2, 3], // roll 2
  [0, 0, 0, 2, 3, 4], // roll 3
  [0, 0, 2, 3, 4, 5], // roll 4
  [0, 2, 3, 4, 5, 6], // roll 5
  [1, 3, 4, 5, 6, 6], // roll 6+
];

// Other Damage Tables per source type
// (see SPEC.md damage tables)
// Index: die roll 1-6
// Values: 0 = no effect, 1-5 = disabled, 6 = eliminated
export type OtherDamageSource = 'torpedo' | 'mine' | 'asteroid' | 'ram';

const OTHER_DAMAGE_TABLES: Readonly<
  Record<OtherDamageSource, readonly number[]>
> = {
  torpedo: [0, 1, 1, 1, 2, 3],
  mine: [0, 0, 0, 0, 2, 2],
  asteroid: [0, 0, 0, 0, 1, 1],
  ram: [0, 0, 1, 1, 3, 5],
};

// Standard odds ratios
const ODDS_RATIOS = ['1:4', '1:2', '1:1', '2:1', '3:1', '4:1'] as const;

export type OddsRatio = (typeof ODDS_RATIOS)[number];

// --- Combat computation ---

export interface CombatResolution {
  attackerIds: ShipId[];
  targetId: ShipId;
  odds: OddsRatio;
  attackStrength: number;
  defendStrength: number;
  rangeMod: number;
  velocityMod: number;
  dieRoll: number;
  modifiedRoll: number;
  damageResult: DamageResult;
  counterattack: CombatResolution | null;
}

export interface DamageResult {
  type: DamageType;
  disabledTurns: number;
}

// Compute combat odds ratio from attacker and
// defender strengths.
export const computeOdds = (
  attackStrength: number,
  defendStrength: number,
): OddsRatio => {
  if (defendStrength <= 0) return '4:1';

  if (attackStrength <= 0) return '1:4';

  const ratio = attackStrength / defendStrength;

  if (ratio >= 4) return '4:1';

  if (ratio >= 3) return '3:1';

  if (ratio >= 2) return '2:1';

  if (ratio >= 1) return '1:1';

  if (ratio >= 0.5) return '1:2';

  return '1:4';
};

// Get total combat strength for a group of ships.
export const getCombatStrength = (ships: Ship[]): number =>
  sumBy(ships, (ship) => {
    if (ship.lifecycle === 'destroyed') {
      return 0;
    }

    if (ship.damage.disabledTurns > 0 && !canOperateWhileDisabled(ship)) {
      return 0;
    }

    return SHIP_STATS[ship.type]?.combat ?? 0;
  });

export const getDeclaredCombatStrength = (
  ships: Ship[],
  declaredStrength?: number | null,
): number => {
  const maxStrength = getCombatStrength(ships);

  if (maxStrength <= 0) return 0;

  if (declaredStrength == null) return maxStrength;

  return clamp(declaredStrength, 1, maxStrength);
};

// Check if a ship can initiate an attack
// (not defensive-only, not disabled).
export const canAttack = (ship: Ship): boolean => {
  if (ship.lifecycle !== 'active') return false;

  if (ship.resuppliedThisTurn) return false;

  if (ship.control !== 'own') return false;

  const stats = SHIP_STATS[ship.type];

  if (!stats || stats.defensiveOnly) return false;

  // Dreadnaughts may still fire their guns even when
  // disabled (rulebook p.6). Orbital bases may fire
  // at D1 damage (disabledTurns === 1).
  if (ship.damage.disabledTurns > 0 && !canOperateWhileDisabled(ship)) {
    return false;
  }

  return true;
};

// Check if a ship can counterattack (non-commercial,
// not destroyed, not disabled). Dreadnaughts may
// counterattack even when disabled. Orbital bases
// may counterattack at D1 damage.
export const canCounterattack = (ship: Ship): boolean => {
  if (ship.lifecycle !== 'active') return false;

  if (ship.resuppliedThisTurn) return false;

  if (ship.control !== 'own') return false;

  const stats = SHIP_STATS[ship.type];

  if (!stats || stats.combat <= 0 || stats.defensiveOnly) {
    return false;
  }

  if (ship.damage.disabledTurns > 0 && !canOperateWhileDisabled(ship)) {
    return false;
  }

  return true;
};

/**
 * Whether a disabled ship can still operate (fire guns, counterattack).
 * Dreadnaughts: can fire at any damage level (operatesWhileDisabled, rulebook p.6).
 * Orbital bases: can fire/launch at D1 only (operatesAtD1, rulebook p.6).
 */
const canOperateWhileDisabled = (ship: Ship): boolean => {
  const stats = SHIP_STATS[ship.type];
  return (
    stats.operatesWhileDisabled ||
    (stats.operatesAtD1 && ship.damage.disabledTurns <= 1)
  );
};

const getTrackedPath = (ship: Ship) =>
  ship.lastMovementPath && ship.lastMovementPath.length > 0
    ? ship.lastMovementPath
    : [ship.position];

const hasHexLineOfSight = (
  from: HexCoord,
  to: HexCoord,
  map: SolarSystemMap,
): boolean => {
  const line = analyzeHexLine(from, to);

  return !line.definite
    .slice(1, -1)
    .some((hex) => map.hexes.get(hexKey(hex))?.body);
};

export const getClosestApproachHex = (
  attacker: Ship,
  target: Pick<Ship | Ordnance, 'position'>,
  map?: SolarSystemMap,
): Ship['position'] => {
  const trackedPath = getTrackedPath(attacker);
  const visiblePath = map
    ? trackedPath.filter((pathHex) =>
        hasHexLineOfSight(pathHex, target.position, map),
      )
    : trackedPath;
  const pool = visiblePath.length > 0 ? visiblePath : trackedPath;

  return pool.reduce(
    (best, pathHex) => {
      const distance = hexDistance(pathHex, target.position);

      return distance < best.distance ? { hex: pathHex, distance } : best;
    },
    {
      hex: pool[0],
      distance: hexDistance(pool[0], target.position),
    },
  ).hex;
};

// Compute range modifier: subtract 1 per hex of
// distance. Range is measured from the attacker's
// closest visible approach this turn to the target's
// final position.
export const computeRangeModToTarget = (
  attacker: Ship,
  target: Pick<Ship | Ordnance, 'position'>,
  map?: SolarSystemMap,
): number =>
  hexDistance(getClosestApproachHex(attacker, target, map), target.position);

export const computeRangeMod = (
  attacker: Ship,
  target: Ship,
  map?: SolarSystemMap,
): number => computeRangeModToTarget(attacker, target, map);

export const computeVelocityModToTarget = (
  attacker: Ship,
  target: Pick<Ship | Ordnance, 'velocity'>,
): number => {
  const dq = Math.abs(attacker.velocity.dq - target.velocity.dq);
  const dr = Math.abs(attacker.velocity.dr - target.velocity.dr);
  const ds = Math.abs(
    -attacker.velocity.dq -
      attacker.velocity.dr -
      (-target.velocity.dq - target.velocity.dr),
  );
  const velDiff = Math.max(dq, dr, ds);

  return Math.max(0, velDiff - VELOCITY_MODIFIER_THRESHOLD);
};

// Compute velocity modifier: subtract 1 per hex of
// velocity difference above threshold. Velocity
// difference is the hex distance between their
// velocity vectors.
export const computeVelocityMod = (attacker: Ship, target: Ship): number =>
  computeVelocityModToTarget(attacker, target);

export const computeGroupRangeModToTarget = (
  attackers: Ship[],
  target: Pick<Ship | Ordnance, 'position'>,
  map?: SolarSystemMap,
): number => {
  if (attackers.length === 0) return 0;

  return Math.max(
    ...attackers.map((attacker) =>
      computeRangeModToTarget(attacker, target, map),
    ),
  );
};

export const computeGroupRangeMod = (
  attackers: Ship[],
  target: Ship,
  map?: SolarSystemMap,
): number => computeGroupRangeModToTarget(attackers, target, map);

// Counterattack range uses the current turn's engagement closest approach
// between the phasing attacker's movement path and each defender's current
// position — never a non-phasing defender's stale prior-turn movement trail.
export const computeCounterattackRangeMod = (
  counterattackers: Ship[],
  primaryAttacker: Ship,
  map?: SolarSystemMap,
): number => {
  if (counterattackers.length === 0) return 0;

  return Math.max(
    ...counterattackers.map((counterattacker) =>
      computeRangeModToTarget(primaryAttacker, counterattacker, map),
    ),
  );
};

export const computeGroupVelocityModToTarget = (
  attackers: Ship[],
  target: Pick<Ship | Ordnance, 'velocity'>,
): number => {
  if (attackers.length === 0) return 0;

  return Math.max(
    ...attackers.map((attacker) =>
      computeVelocityModToTarget(attacker, target),
    ),
  );
};

export const computeGroupVelocityMod = (
  attackers: Ship[],
  target: Ship,
): number => computeGroupVelocityModToTarget(attackers, target);

export const hasLineOfSightToTarget = (
  attacker: Ship,
  target: Pick<Ship | Ordnance, 'position'>,
  map: SolarSystemMap,
): boolean =>
  getTrackedPath(attacker).some((pathHex) =>
    hasHexLineOfSight(pathHex, target.position, map),
  );

export const hasLineOfSight = (
  attacker: Ship,
  target: Ship,
  map: SolarSystemMap,
): boolean => hasLineOfSightToTarget(attacker, target, map);

export const hasBaseLineOfSight = (
  baseCoord: { q: number; r: number },
  target: Pick<Ship | Ordnance, 'position'>,
  map: SolarSystemMap,
): boolean => hasHexLineOfSight(baseCoord, target.position, map);

export const computeBaseRangeMod = (
  baseCoord: { q: number; r: number },
  target: Pick<Ship | Ordnance, 'position'>,
): number => hexDistance(baseCoord, target.position);

export const computeBaseVelocityMod = (
  target: Pick<Ship | Ordnance, 'velocity'>,
): number => {
  const dq = Math.abs(target.velocity.dq);
  const dr = Math.abs(target.velocity.dr);
  const ds = Math.abs(-target.velocity.dq - target.velocity.dr);
  const velDiff = Math.max(dq, dr, ds);

  return Math.max(0, velDiff - VELOCITY_MODIFIER_THRESHOLD);
};

// A base only fires anti-nuke defense if a die roll of 6 can still score a hit
// at 2:1 odds (modifiedRoll >= 3 => rangeMod + velocityMod <= 3).
export const canBaseHitNuke = (
  baseCoord: { q: number; r: number },
  ord: Pick<Ordnance, 'position' | 'velocity'>,
  map: SolarSystemMap,
): boolean => {
  if (!hasBaseLineOfSight(baseCoord, ord, map)) {
    return false;
  }

  const rangeMod = computeBaseRangeMod(baseCoord, ord);
  const velocityMod = computeBaseVelocityMod(ord);

  return (
    lookupGunCombat(BASE_COMBAT_ODDS, 6 - rangeMod - velocityMod).type !==
    'none'
  );
};

export const getCounterattackers = (
  target: Ship,
  allShips: Ship[],
  alreadyCounterattacked?: ReadonlySet<ShipId>,
): Ship[] =>
  allShips.filter(
    (ship) =>
      ship.owner === target.owner &&
      canCounterattack(ship) &&
      !alreadyCounterattacked?.has(ship.id) &&
      hexEqual(ship.position, target.position) &&
      ship.velocity.dq === target.velocity.dq &&
      ship.velocity.dr === target.velocity.dr,
  );

// Look up result on the Gun Combat table.
export const lookupGunCombat = (
  odds: OddsRatio,
  modifiedRoll: number,
): DamageResult => {
  const col = ODDS_RATIOS.indexOf(odds);
  const row = clamp(modifiedRoll, 0, 6);
  const value = GUN_COMBAT_TABLE[row][col];

  if (value === 0) {
    return { type: 'none', disabledTurns: 0 };
  }

  if (value === 6) {
    return { type: 'eliminated', disabledTurns: 0 };
  }

  return { type: 'disabled', disabledTurns: value };
};

// Look up result on the Other Damage table
// (asteroids, mines, torpedoes, ramming).
// Each source type has its own damage column per
// the game rulebook.
export const lookupOtherDamage = (
  dieRoll: number,
  source: OtherDamageSource = 'torpedo',
): DamageResult => {
  const idx = clamp(dieRoll - 1, 0, 5);
  const value = OTHER_DAMAGE_TABLES[source][idx];

  if (value === 0) {
    return { type: 'none', disabledTurns: 0 };
  }

  if (value === 6) {
    return { type: 'eliminated', disabledTurns: 0 };
  }

  return { type: 'disabled', disabledTurns: value };
};

// Apply damage to a ship.
// Returns true if the ship was eliminated.
export const applyDamage = (
  ship: Ship,
  result: DamageResult,
  cause: string = 'unknown',
  killedBy: string | null = null,
): boolean => {
  if (result.type === 'none') return false;

  // killedBy may be a ShipId, OrdnanceId, or base label
  const killedByShipId = killedBy as ShipId | null;

  if (result.type === 'eliminated') {
    ship.lifecycle = 'destroyed';
    ship.deathCause = cause;
    ship.killedBy = killedByShipId;
    ship.velocity = { dq: 0, dr: 0 };

    return true;
  }

  // Cumulative disabled turns
  ship.damage.disabledTurns += result.disabledTurns;

  if (ship.damage.disabledTurns >= DAMAGE_ELIMINATION_THRESHOLD) {
    ship.lifecycle = 'destroyed';
    ship.deathCause = cause;
    ship.killedBy = killedByShipId;
    ship.velocity = { dq: 0, dr: 0 };

    return true;
  }

  return false;
};

// Roll a d6 (1-6). Uses crypto.getRandomValues if
// available, else Math.random.
export const rollD6 = (rng: () => number): number => Math.floor(rng() * 6) + 1;

const chooseCounterattackTarget = (attackers: Ship[]): Ship =>
  [...attackers].sort((a, b) => {
    const aStrength = SHIP_STATS[a.type]?.combat ?? 0;
    const bStrength = SHIP_STATS[b.type]?.combat ?? 0;

    if (bStrength !== aStrength) {
      return bStrength - aStrength;
    }

    if (b.damage.disabledTurns !== a.damage.disabledTurns) {
      return b.damage.disabledTurns - a.damage.disabledTurns;
    }

    // Codepoint compare, not localeCompare: this tie-break is an engine
    // determinism boundary and must not vary with runtime locale.
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  })[0];

// Resolve a single combat attack.
export const resolveCombat = (
  attackers: Ship[],
  target: Ship,
  allShips: Ship[],
  rng: () => number,
  map?: SolarSystemMap,
  declaredAttackStrength?: number | null,
  alreadyCounterattacked?: ReadonlySet<ShipId>,
): CombatResolution => {
  const maxAttackStrength = getCombatStrength(attackers);
  const attackStrength = getDeclaredCombatStrength(
    attackers,
    declaredAttackStrength,
  );
  const defendStrength = getCombatStrength([target]);
  const odds = computeOdds(attackStrength, defendStrength);

  // Use the worst applicable modifiers across the
  // attacking group.
  const primaryAttacker = chooseCounterattackTarget(attackers);
  const rangeMod = computeGroupRangeMod(attackers, target, map);
  const velocityMod = computeGroupVelocityMod(attackers, target);

  const dieRoll = rollD6(rng);
  const heroismAttacker = attackers.find((s) => s.heroismAvailable);
  const heroismBonus = heroismAttacker ? 1 : 0;
  if (heroismAttacker) {
    heroismAttacker.heroismAvailable = false;
  }
  const modifiedRoll = dieRoll - rangeMod - velocityMod + heroismBonus;
  const damageResult =
    maxAttackStrength > 0
      ? lookupGunCombat(odds, modifiedRoll)
      : { type: 'none' as const, disabledTurns: 0 };

  // Counterattack happens before attack damage is
  // implemented.
  const counterattackers = getCounterattackers(
    target,
    allShips,
    alreadyCounterattacked,
  );

  const counterattack: CombatResolution | null =
    counterattackers.length > 0
      ? (() => {
          const counterStrength = getCombatStrength(counterattackers);
          const counterOdds = computeOdds(counterStrength, maxAttackStrength);
          const counterRange = computeCounterattackRangeMod(
            counterattackers,
            primaryAttacker,
            map,
          );
          const counterVelMod = computeGroupVelocityMod(
            counterattackers,
            primaryAttacker,
          );
          const counterHeroismAttacker = counterattackers.find(
            (ship) => ship.heroismAvailable,
          );
          const counterHeroism = counterHeroismAttacker ? 1 : 0;
          if (counterHeroismAttacker) {
            counterHeroismAttacker.heroismAvailable = false;
          }
          const counterDie = rollD6(rng);
          const counterModified =
            counterDie - counterRange - counterVelMod + counterHeroism;
          const counterResult = lookupGunCombat(counterOdds, counterModified);

          return {
            attackerIds: counterattackers.map((ship) => ship.id),
            targetId: primaryAttacker.id,
            odds: counterOdds,
            attackStrength: counterStrength,
            defendStrength: maxAttackStrength,
            rangeMod: counterRange,
            velocityMod: counterVelMod,
            dieRoll: counterDie,
            modifiedRoll: counterModified,
            damageResult: counterResult,
            counterattack: null,
          };
        })()
      : null;

  if (counterattack) {
    applyDamage(
      primaryAttacker,
      counterattack.damageResult,
      'gun',
      counterattackers[0]?.id,
    );
  }

  applyDamage(target, damageResult, 'gun', primaryAttacker.id);

  // Heroism: true underdog attackers (full group strength < defender strength)
  // that achieve D2 or better earn a one-time +1 bonus.
  if (maxAttackStrength > 0 && maxAttackStrength < defendStrength) {
    const achievedD2OrBetter =
      damageResult.type === 'eliminated' ||
      (damageResult.type === 'disabled' && damageResult.disabledTurns >= 2);

    if (achievedD2OrBetter) {
      for (const attacker of attackers) {
        attacker.heroismAvailable = true;
      }
    }
  }

  return {
    attackerIds: attackers.map((s) => s.id),
    targetId: target.id,
    odds,
    attackStrength,
    defendStrength,
    rangeMod,
    velocityMod,
    dieRoll,
    modifiedRoll,
    damageResult,
    counterattack,
  };
};

// Resolve base defense fire.
// Bases fire at 2:1 odds against enemy ships in gravity
// hexes adjacent to the base. No range or velocity
// modifiers apply.
export const resolveBaseDefense = (
  state: {
    ships: Ship[];
    ordnance?: Ordnance[];
    destroyedBases?: HexKey[];
    players: { bases: HexKey[] }[];
  },
  activePlayer: number,
  map: SolarSystemMap,
  rng: () => number,
): CombatResult[] => {
  const results: CombatResult[] = [];
  const destroyedBases = new Set(state.destroyedBases ?? []);
  const ownedBases = state.players[activePlayer]?.bases ?? [];

  const enemyNukes =
    state.ordnance?.filter(
      (ord) =>
        ord.type === 'nuke' &&
        ord.owner !== activePlayer &&
        ord.lifecycle !== 'destroyed',
    ) ?? [];

  for (const key of ownedBases) {
    if (destroyedBases.has(key)) continue;

    const hex = map.hexes.get(key);

    if (!hex?.base) continue;

    if (!bodyHasGravity(hex.base.bodyName, map)) continue;

    const { bodyName } = hex.base;
    const baseCoord = parseHexKey(key);

    // Find enemy ships in the gravity hex directly above this base (dist === 0).
    for (const ship of state.ships) {
      if (ship.owner === activePlayer || ship.lifecycle !== 'active') {
        continue;
      }

      const shipHex = map.hexes.get(hexKey(ship.position));

      if (!shipHex?.gravity) continue;

      if (shipHex.gravity.bodyName !== bodyName) continue;

      const dist = hexDistance(ship.position, baseCoord);

      if (dist > BASE_FIRE_RANGE) continue;

      const odds = BASE_COMBAT_ODDS;
      const dieRoll = rollD6(rng);
      const modifiedRoll = dieRoll;
      const damageResult = lookupGunCombat(odds, modifiedRoll);

      applyDamage(ship, damageResult, 'baseDefense', `base:${key}`);

      results.push({
        attackerIds: [asShipId(`base:${key}`)],
        targetId: ship.id,
        targetType: 'ship',
        attackType: 'baseDefense',
        odds,
        attackStrength: 0,
        defendStrength: 0,
        rangeMod: 0,
        velocityMod: 0,
        dieRoll,
        modifiedRoll,
        damageType: damageResult.type,
        disabledTurns: damageResult.disabledTurns,
        counterattack: null,
      });
    }

    for (const ord of enemyNukes) {
      if (ord.lifecycle === 'destroyed') continue;

      if (!canBaseHitNuke(baseCoord, ord, map)) {
        continue;
      }

      const odds = BASE_COMBAT_ODDS;
      const rangeMod = computeBaseRangeMod(baseCoord, ord);
      const velocityMod = computeBaseVelocityMod(ord);
      const dieRoll = rollD6(rng);
      const modifiedRoll = dieRoll - rangeMod - velocityMod;
      const damageResult = lookupGunCombat(odds, modifiedRoll);
      const destroyed = damageResult.type !== 'none';

      if (destroyed) {
        ord.lifecycle = 'destroyed';
      }

      results.push({
        attackerIds: [asShipId(`base:${key}`)],
        targetId: ord.id,
        targetType: 'ordnance',
        attackType: 'baseDefense',
        odds,
        attackStrength: 0,
        defendStrength: 0,
        rangeMod,
        velocityMod,
        dieRoll,
        modifiedRoll,
        damageType: destroyed ? 'eliminated' : 'none',
        disabledTurns: 0,
        counterattack: null,
      });
    }
  }

  return results;
};
