import {
  computeGroupRangeMod,
  computeGroupVelocityMod,
  computeOdds,
  getCombatStrength,
  lookupGunCombat,
} from '../../combat';
import { type HexKey, hexDistance, hexKey, hexVecLength } from '../../hex';
import type { OrdnanceId, ShipId } from '../../ids';
import type {
  GameState,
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
  availableAttackers: readonly Ship[];
  shipRoles: ReadonlyMap<string, ShipRole>;
  minRollThreshold: number;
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

export const chooseCombatAttackGroupPlan = (
  input: CombatAttackGroupPlanInput,
): PlanDecision<CombatAttackGroupPlanAction> | null => {
  if (input.availableAttackers.length === 0) return null;

  if (input.targetType === 'ordnance') {
    return singlePlan(
      `combat-attack-group:${input.targetType}:${input.targetId}:all`,
      'defendAgainstOrdnance',
      {
        type: 'combatAttackGroup',
        targetId: input.targetId,
        targetType: input.targetType,
        attackerIds: input.availableAttackers.map((a) => a.id),
        attackStrength: null,
      },
      {
        reason: 'group available anti-ordnance fire',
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
  const available = nonPassenger.length > 0 ? nonPassenger : roleAvailable;
  const attackStrength = getCombatStrength([...available]);
  const defendStrength = getCombatStrength([enemyShip]);
  const rangeMod = computeGroupRangeMod([...available], enemyShip);
  const velMod = computeGroupVelocityMod([...available], enemyShip);
  const bestPossibleResult = lookupGunCombat(
    computeOdds(attackStrength, defendStrength),
    6 - rangeMod - velMod,
  );

  if (bestPossibleResult.type === 'none') return null;

  if (
    6 - rangeMod - velMod < input.minRollThreshold &&
    attackStrength <= defendStrength
  ) {
    return null;
  }

  if (
    nonPassenger.length === 0 &&
    available.some((attacker) => (attacker.passengersAboard ?? 0) > 0) &&
    enemyShip.damage.disabledTurns === 0 &&
    attackStrength <= defendStrength
  ) {
    return null;
  }

  const intent =
    input.availableAttackers.length - roleAvailable.length > 0
      ? 'screenObjectiveRunner'
      : 'attackThreat';

  return singlePlan(
    `combat-attack-group:${input.targetType}:${input.targetId}:${available
      .map((a) => a.id)
      .join('+')}`,
    intent,
    {
      type: 'combatAttackGroup',
      targetId: input.targetId,
      targetType: input.targetType,
      attackerIds: available.map((a) => a.id),
      attackStrength: null,
    },
    {
      reason:
        intent === 'screenObjectiveRunner'
          ? 'hold objective runner out of opportunistic attack'
          : 'group available attackers against target',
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
