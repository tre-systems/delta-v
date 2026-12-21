import {
  canCounterattack,
  computeCounterattackRangeMod,
  computeGroupRangeMod,
  computeGroupRangeModToTarget,
  computeGroupVelocityMod,
  computeGroupVelocityModToTarget,
  computeOdds,
  computeRangeMod,
  computeRangeModToTarget,
  computeVelocityMod,
  computeVelocityModToTarget,
  getCombatStrength,
  getCounterattackers,
  lookupGunCombat,
  type OddsRatio,
} from '../../combat';
import { DAMAGE_ELIMINATION_THRESHOLD, SHIP_STATS } from '../../constants';
import { type HexKey, hexDistance, hexKey, hexVecLength } from '../../hex';
import type { OrdnanceId, ShipId } from '../../ids';
import type {
  GameState,
  Ordnance,
  OrdnanceLaunch,
  Ship,
  SolarSystemMap,
} from '../../types';
import { findNearestRefuelBase, findReachableRefuelBase } from '../common';
import type { ShipRole } from '../logistics';
import {
  chooseBestPlan,
  type PlanDecision,
  type PlanIntent,
  planEvaluation,
  singlePlan,
} from '.';

// --- Navigation plans ---

export interface ReachableRefuelTargetAction {
  type: 'navigationTargetOverride';
  shipId: Ship['id'];
  targetHex: { q: number; r: number };
  targetBody: string;
  seekingFuel: true;
}

export const chooseReachableRefuelTargetPlan = (
  state: GameState,
  ship: Ship,
  bases: readonly HexKey[],
  sharedBases: readonly string[],
  map: SolarSystemMap,
  currentTargetHex: { q: number; r: number },
  fuelForTrip: number,
  continuationFuel: number,
): PlanDecision<ReachableRefuelTargetAction> | null => {
  if (ship.fuel >= fuelForTrip + continuationFuel) return null;

  const reachableBase = findReachableRefuelBase(
    ship,
    [...bases],
    [...sharedBases],
    map,
    state.destroyedBases,
  );
  const basePos =
    reachableBase ??
    findNearestRefuelBase(ship.position, [...bases], [...sharedBases], map);

  if (!basePos) return null;

  const baseDist = hexDistance(ship.position, basePos);
  const distToTarget = hexDistance(ship.position, currentTargetHex);
  const speed = hexVecLength(ship.velocity);

  if (
    reachableBase == null &&
    !(baseDist < distToTarget && baseDist <= ship.fuel + speed + 2)
  ) {
    return null;
  }

  const baseBody = map.hexes.get(hexKey(basePos))?.base?.bodyName ?? '';

  return singlePlan(
    `reachable-refuel-target:${ship.id}:${baseBody}:${hexKey(basePos)}`,
    'refuelAtReachableBase',
    {
      type: 'navigationTargetOverride',
      shipId: ship.id,
      targetHex: basePos,
      targetBody: baseBody,
      seekingFuel: true,
    },
    {
      reason: 'ship diverts to a reachable refuel base',
      detail: `${ship.id} targets ${baseBody || hexKey(basePos)}`,
    },
  );
};

// --- Ordnance plans ---

export interface OrdnanceLaunchPlanAction {
  type: 'ordnanceLaunch';
  launch: OrdnanceLaunch;
}

export interface OrdnanceHoldPlanAction {
  type: 'ordnanceHold';
  shipId: Ship['id'];
  reason: 'preserveObjectiveRunner';
}

export interface OrdnanceRejectPlanAction {
  type: 'ordnanceReject';
  shipId: Ship['id'];
  ordnanceType: OrdnanceLaunch['ordnanceType'];
  reason: 'antiNukeReach';
}

export const ordnanceLaunchIntent = (
  ordnanceType: OrdnanceLaunch['ordnanceType'],
): PlanIntent => {
  if (ordnanceType === 'nuke') return 'launchNuke';
  if (ordnanceType === 'torpedo') return 'launchTorpedo';
  return 'deployMine';
};

export const chooseOrdnanceLaunchPlan = (
  launch: OrdnanceLaunch,
  priority: number,
): PlanDecision<OrdnanceLaunchPlanAction> =>
  singlePlan(
    `ordnance-launch:${launch.shipId}:${launch.ordnanceType}`,
    ordnanceLaunchIntent(launch.ordnanceType),
    { type: 'ordnanceLaunch', launch },
    { priority },
  );

export const chooseOrdnanceHoldPlan = (
  shipId: Ship['id'],
  reason: OrdnanceHoldPlanAction['reason'],
): PlanDecision<OrdnanceHoldPlanAction> =>
  singlePlan(`ordnance-hold:${shipId}:${reason}`, 'screenObjectiveRunner', {
    type: 'ordnanceHold',
    shipId,
    reason,
  });

export const chooseOrdnanceRejectPlan = (
  action: OrdnanceRejectPlanAction,
  diagnostics: {
    reachSurvival: number;
    requiredReachProbability: number;
    turnsToIntercept: number;
  },
): PlanDecision<OrdnanceRejectPlanAction> =>
  singlePlan(
    `ordnance-reject:${action.shipId}:${action.ordnanceType}:${action.reason}`,
    ordnanceLaunchIntent(action.ordnanceType),
    action,
    {
      feasible: false,
      reason: 'reject nuke because anti-nuke reach odds are too strong',
      detail:
        `survival ${diagnostics.reachSurvival.toFixed(2)} < ` +
        `required ${diagnostics.requiredReachProbability.toFixed(2)} ` +
        `over ${diagnostics.turnsToIntercept} turn(s)`,
    },
  );

// --- Combat plans ---

export interface CombatTargetPlanInput {
  targetId: ShipId | OrdnanceId;
  targetType: 'ship' | 'ordnance';
  score: number;
  passengerCarrier?: boolean;
  disabledTurns?: number;
}

export interface CombatTargetPlanAction {
  type: 'combatTarget';
  targetId: ShipId | OrdnanceId;
  targetType: 'ship' | 'ordnance';
}

export interface CombatAttackGroupPlanInput {
  targetId: ShipId | OrdnanceId;
  targetType: 'ship' | 'ordnance';
  enemyShip: Ship | null;
  targetOrdnance?: Ordnance | null;
  availableAttackers: readonly Ship[];
  shipRoles: ReadonlyMap<string, ShipRole>;
  minRollThreshold: number;
  map?: SolarSystemMap;
  allShips?: readonly Ship[];
  evaluateCounterattackRisk?: boolean;
  hasOtherTargets?: boolean;
}

export interface CombatAttackGroupPlanAction {
  type: 'combatAttackGroup';
  targetId: ShipId | OrdnanceId;
  targetType: 'ship' | 'ordnance';
  attackerIds: Ship['id'][];
  attackStrength: null;
}

export interface CombatHoldFirePlanAction {
  type: 'combatHoldFire';
  targetId: ShipId | OrdnanceId;
  targetType: 'ship' | 'ordnance';
  reason: 'lowOdds' | 'protectPassengerCarrier';
}

const combatTargetIntent = (target: CombatTargetPlanInput): PlanIntent => {
  if (target.targetType === 'ordnance') return 'defendAgainstOrdnance';
  if (target.passengerCarrier) return 'interceptPassengerCarrier';
  if ((target.disabledTurns ?? 0) > 0) return 'finishAttrition';
  return 'attackThreat';
};

export const chooseCombatTargetPlan = (
  targets: readonly CombatTargetPlanInput[],
): PlanDecision<CombatTargetPlanAction> | null =>
  chooseBestPlan(
    targets.map((target) => {
      const intent = combatTargetIntent(target);
      return {
        id: `combat-target:${target.targetType}:${target.targetId}`,
        intent,
        action: {
          type: 'combatTarget' as const,
          targetId: target.targetId,
          targetType: target.targetType,
        },
        evaluation: planEvaluation({ feasible: true, combat: target.score }),
        diagnostics: [
          {
            reason:
              intent === 'interceptPassengerCarrier'
                ? 'target enemy passenger carrier'
                : intent === 'defendAgainstOrdnance'
                  ? 'target incoming ordnance'
                  : intent === 'finishAttrition'
                    ? 'finish disabled enemy'
                    : 'target combat threat',
            detail: `${target.targetType}:${target.targetId}`,
          },
        ],
      };
    }),
  );

const expectedGunDamage = (
  odds: OddsRatio,
  totalMod: number,
  targetDisabledTurns: number,
  heroismBonus = 0,
): number => {
  const remainingToKill = Math.max(
    1,
    DAMAGE_ELIMINATION_THRESHOLD - targetDisabledTurns,
  );
  let total = 0;

  for (let die = 1; die <= 6; die++) {
    const result = lookupGunCombat(odds, die - totalMod + heroismBonus);
    if (result.type === 'eliminated') {
      total += 6;
    } else if (result.type === 'disabled') {
      total +=
        result.disabledTurns >= remainingToKill ? 6 : result.disabledTurns;
    }
  }

  return total / 6;
};

const choosePrimaryCounterattackTarget = (attackers: readonly Ship[]): Ship =>
  [...attackers].sort((a, b) => {
    const aStrength = SHIP_STATS[a.type]?.combat ?? 0;
    const bStrength = SHIP_STATS[b.type]?.combat ?? 0;
    if (bStrength !== aStrength) return bStrength - aStrength;
    if (b.damage.disabledTurns !== a.damage.disabledTurns) {
      return b.damage.disabledTurns - a.damage.disabledTurns;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  })[0];

const selectBestOrdnanceAttackers = (
  attackers: readonly Ship[],
  nuke: Ordnance | null | undefined,
  map?: SolarSystemMap,
): Ship[] => {
  if (!nuke || attackers.length <= 1) {
    return [...attackers];
  }

  // Anti-nuke uses fixed 2:1 odds and worst group mod, so a single closest
  // attacker (with lowest range+velocity mod) has the highest hit chance and
  // leaves other ships free for other targets.
  const sorted = [...attackers].sort((a, b) => {
    const modA =
      computeRangeModToTarget(a, nuke, map) +
      computeVelocityModToTarget(a, nuke);
    const modB =
      computeRangeModToTarget(b, nuke, map) +
      computeVelocityModToTarget(b, nuke);
    if (modA !== modB) return modA - modB;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const best = sorted[0];
  const mod =
    computeGroupRangeModToTarget([best], nuke, map) +
    computeGroupVelocityModToTarget([best], nuke);
  if (lookupGunCombat('2:1', 6 - mod).type === 'none') {
    return [];
  }

  return [best];
};

export const chooseCombatAttackGroupPlan = (
  input: CombatAttackGroupPlanInput,
): PlanDecision<CombatAttackGroupPlanAction> | null => {
  if (input.availableAttackers.length === 0) return null;

  if (input.targetType === 'ordnance') {
    const chosen = selectBestOrdnanceAttackers(
      input.availableAttackers,
      input.targetOrdnance,
      input.map,
    );
    if (chosen.length === 0) return null;

    return singlePlan(
      `combat-attack-group:${input.targetType}:${input.targetId}:${chosen
        .map((a) => a.id)
        .join('+')}`,
      'defendAgainstOrdnance',
      {
        type: 'combatAttackGroup',
        targetId: input.targetId,
        targetType: input.targetType,
        attackerIds: chosen.map((a) => a.id),
        attackStrength: null,
      },
      {
        reason: 'select best anti-ordnance fire',
        detail: `${input.targetType}:${input.targetId}`,
      },
    );
  }

  const enemyShip = input.enemyShip;
  if (!enemyShip) return null;

  const roleDisciplined = input.availableAttackers.filter(
    (attacker) =>
      input.shipRoles.get(attacker.id) !== 'race' ||
      hexDistance(attacker.position, enemyShip.position) <= 2,
  );
  const roleAvailable =
    roleDisciplined.length > 0 ? roleDisciplined : input.availableAttackers;
  const nonPassenger = roleAvailable.filter(
    (attacker) => (attacker.passengersAboard ?? 0) === 0,
  );
  const pool = nonPassenger.length > 0 ? nonPassenger : roleAvailable;
  const defendStrength = getCombatStrength([enemyShip]);
  const counterattackers = input.allShips
    ? getCounterattackers(enemyShip, [...input.allShips])
    : canCounterattack(enemyShip)
      ? [enemyShip]
      : [];
  const counterStrength = getCombatStrength(counterattackers);
  const evaluateCounter = input.evaluateCounterattackRisk !== false;

  // Sort eligible LOS attackers by individual (rangeMod + velocityMod) ascending
  // so prefix subsets 1..k avoid having a distant ship ruin a close ship's shot.
  const sorted = [...pool].sort((a, b) => {
    const modA =
      computeRangeMod(a, enemyShip, input.map) +
      computeVelocityMod(a, enemyShip);
    const modB =
      computeRangeMod(b, enemyShip, input.map) +
      computeVelocityMod(b, enemyShip);
    if (modA !== modB) return modA - modB;
    const strDiff = getCombatStrength([b]) - getCombatStrength([a]);
    if (strDiff !== 0) return strDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  let bestSubset: Ship[] | null = null;
  let bestNetValue = -Infinity;

  for (let k = 1; k <= sorted.length; k++) {
    const prefix = sorted.slice(0, k);
    const attackStrength = getCombatStrength(prefix);
    if (attackStrength <= 0) continue;

    const rangeMod = computeGroupRangeMod(prefix, enemyShip, input.map);
    const velMod = computeGroupVelocityMod(prefix, enemyShip);
    const totalMod = rangeMod + velMod;
    const odds = computeOdds(attackStrength, defendStrength);
    const heroismBonus = prefix.some((ship) => ship.heroismAvailable) ? 1 : 0;
    const bestPossibleResult = lookupGunCombat(
      odds,
      6 - totalMod + heroismBonus,
    );

    if (bestPossibleResult.type === 'none') continue;

    if (
      6 - totalMod < input.minRollThreshold &&
      attackStrength <= defendStrength
    ) {
      continue;
    }

    if (
      nonPassenger.length === 0 &&
      prefix.some((attacker) => (attacker.passengersAboard ?? 0) > 0) &&
      enemyShip.damage.disabledTurns === 0 &&
      attackStrength <= defendStrength
    ) {
      continue;
    }

    const expectedDealt = expectedGunDamage(
      odds,
      totalMod,
      enemyShip.damage.disabledTurns,
      heroismBonus,
    );
    if (expectedDealt <= 0) continue;

    let expectedCounter = 0;
    if (evaluateCounter && counterattackers.length > 0 && counterStrength > 0) {
      const primaryAttacker = choosePrimaryCounterattackTarget(prefix);
      const counterOdds = computeOdds(counterStrength, attackStrength);
      const counterMod =
        computeCounterattackRangeMod(
          counterattackers,
          primaryAttacker,
          input.map,
        ) + computeGroupVelocityMod(counterattackers, primaryAttacker);
      const counterHeroism = counterattackers.some((s) => s.heroismAvailable)
        ? 1
        : 0;
      expectedCounter = expectedGunDamage(
        counterOdds,
        counterMod,
        primaryAttacker.damage.disabledTurns,
        counterHeroism,
      );
    }

    // Small per-extra-ship opportunity cost when other targets exist keeps
    // redundant ships uncommitted so they can fire at closer targets. When only
    // one target is available, concentrate equal-mod attackers freely.
    const extraShipCost = input.hasOtherTargets
      ? (k - 1) * 0.08
      : -(k - 1) * 1e-4;
    const netValue = expectedDealt - expectedCounter * 0.45 - extraShipCost;

    if (netValue > bestNetValue + 1e-9) {
      bestNetValue = netValue;
      bestSubset = prefix;
    }
  }

  if (!bestSubset) return null;

  const intent =
    input.availableAttackers.length - roleAvailable.length > 0
      ? 'screenObjectiveRunner'
      : 'attackThreat';

  return singlePlan(
    `combat-attack-group:${input.targetType}:${input.targetId}:${bestSubset
      .map((a) => a.id)
      .join('+')}`,
    intent,
    {
      type: 'combatAttackGroup',
      targetId: input.targetId,
      targetType: input.targetType,
      attackerIds: bestSubset.map((a) => a.id),
      attackStrength: null,
    },
    {
      reason:
        intent === 'screenObjectiveRunner'
          ? 'hold objective runner out of opportunistic attack'
          : 'select highest-value attacker subset against target',
      detail: `${input.targetType}:${input.targetId}`,
    },
  );
};

export const chooseCombatHoldFirePlan = (
  input: CombatAttackGroupPlanInput,
  reason: CombatHoldFirePlanAction['reason'],
): PlanDecision<CombatHoldFirePlanAction> =>
  singlePlan(
    `combat-hold-fire:${input.targetType}:${input.targetId}:${reason}`,
    reason === 'protectPassengerCarrier' ? 'deliverPassengers' : 'attackThreat',
    {
      type: 'combatHoldFire',
      targetId: input.targetId,
      targetType: input.targetType,
      reason,
    },
    {
      reason:
        reason === 'protectPassengerCarrier'
          ? 'hold passenger carrier out of unfavorable combat'
          : 'hold fire because attack odds are below threshold',
      detail: `${input.targetType}:${input.targetId}`,
    },
  );
