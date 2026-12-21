import {
  canAttack,
  computeRangeMod,
  computeRangeModToTarget,
  computeVelocityMod,
  computeVelocityModToTarget,
  hasLineOfSight,
  hasLineOfSightToTarget,
} from '../combat';
import { hexDistance } from '../hex';
import { combatTargetKey, type OrdnanceId, type ShipId } from '../ids';
import { deriveCapabilities } from '../scenario-capabilities';
import type {
  CombatAttack,
  GameState,
  PlayerId,
  Ship,
  SolarSystemMap,
} from '../types';
import { minBy } from '../util';
import { estimateTurnsToTargetLanding } from './common';
import { type AIDifficulty, resolveAIConfig } from './config';
import { buildAIDoctrineContext } from './doctrine';
import type { PlanDecision } from './plans';
import { choosePassengerCombatPlan } from './plans/passenger';
import {
  chooseCombatAttackGroupPlan,
  chooseCombatHoldFirePlan,
  chooseCombatTargetPlan,
} from './plans/tactical';

interface ScoredTarget {
  targetId: ShipId | OrdnanceId;
  targetType: 'ship' | 'ordnance';
  attackers: Ship[];
  score: number;
  passengerCarrier?: boolean;
  disabledTurns?: number;
}

export interface CombatPlanTrace {
  decision: PlanDecision<unknown>;
}

export type CombatPlanTraceCollector = (trace: CombatPlanTrace) => void;

const traceCombatPlan = <TAction>(
  tracePlan: CombatPlanTraceCollector | undefined,
  decision: PlanDecision<TAction> | null,
): boolean => {
  if (!decision) return false;

  tracePlan?.({ decision });

  return true;
};

export const aiCombat = (
  state: GameState,
  playerId: PlayerId,
  map: SolarSystemMap,
  difficulty: AIDifficulty = 'normal',
  tracePlan?: CombatPlanTraceCollector,
): CombatAttack[] => {
  const caps = deriveCapabilities(state.scenarioRules);

  if (!caps.combatEnabled) return [];

  const cfg = resolveAIConfig(
    difficulty,
    state.scenarioRules?.aiConfigOverrides as
      | Parameters<typeof resolveAIConfig>[1]
      | undefined,
  );
  const myShips = state.ships.filter(
    (ship) =>
      ship.owner === playerId &&
      ship.lifecycle !== 'destroyed' &&
      canAttack(ship),
  );

  if (myShips.length === 0) return [];

  const enemyShips = state.ships.filter(
    (ship) =>
      ship.owner !== playerId &&
      ship.lifecycle !== 'destroyed' &&
      ship.detected,
  );
  const player = state.players[playerId];
  const opponentId: PlayerId = playerId === 0 ? 1 : 0;
  const opponent = state.players[opponentId];
  const targetHex = player.targetBody
    ? (map.bodies.find((body) => body.name === player.targetBody)?.center ??
      null)
    : null;
  const homeHex = player.homeBody
    ? (map.bodies.find((body) => body.name === player.homeBody)?.center ?? null)
    : null;
  const singleShipObjectiveDuel =
    !caps.isCheckpointRace &&
    !caps.targetWinRequiresPassengers &&
    targetHex != null &&
    homeHex != null &&
    myShips.length === 1 &&
    enemyShips.filter(canAttack).length === 1;
  const myBestObjectiveDistance =
    !singleShipObjectiveDuel || targetHex == null
      ? null
      : Math.min(
          ...myShips.map((ship) => hexDistance(ship.position, targetHex)),
        );
  const myLandingTurns =
    singleShipObjectiveDuel && player.targetBody && myShips.length === 1
      ? estimateTurnsToTargetLanding(
          myShips[0],
          player.targetBody,
          map,
          state.destroyedBases,
        )
      : null;
  const enemyLandingTurns =
    singleShipObjectiveDuel &&
    opponent?.targetBody &&
    enemyShips.filter(canAttack).length === 1
      ? estimateTurnsToTargetLanding(
          enemyShips.filter(canAttack)[0],
          opponent.targetBody,
          map,
          state.destroyedBases,
        )
      : null;
  const enemyNukes = state.ordnance.filter(
    (ordnance) =>
      ordnance.owner !== playerId &&
      ordnance.lifecycle !== 'destroyed' &&
      ordnance.type === 'nuke',
  );
  const shouldPreserveLandingLine =
    singleShipObjectiveDuel && myLandingTurns === 1 && enemyLandingTurns !== 0;
  const doctrine = buildAIDoctrineContext(state, playerId, map, enemyShips);
  const passengerCombatPlan = doctrine.passenger.isPassengerMission
    ? choosePassengerCombatPlan(
        state,
        playerId,
        map,
        enemyShips,
        enemyNukes,
        doctrine.passenger,
      )
    : null;
  const shipRoles = doctrine.shipRoles;
  const primaryPassengerCarrier = doctrine.passenger.primaryCarrier;

  if (enemyShips.length === 0 && enemyNukes.length === 0) {
    return [];
  }

  if (
    shouldPreserveLandingLine ||
    passengerCombatPlan?.chosen.action.type === 'skipCombat'
  ) {
    return [];
  }

  const scored: ScoredTarget[] = [];

  for (const enemy of enemyShips) {
    if (enemy.lifecycle === 'landed') continue;

    // In hidden-identity escape scenarios, Enforcers ignore revealed decoys
    // and hold fire on a heavily disabled fugitive when an Enforcer is already
    // positioned to board and capture it for a decisive victory.
    if (caps.hiddenIdentityInspection && !player.escapeWins) {
      if (enemy.identity?.revealed && !enemy.identity.hasFugitives) {
        continue;
      }
      if (
        enemy.identity?.revealed &&
        enemy.identity.hasFugitives &&
        enemy.damage.disabledTurns >= 2 &&
        myShips.some(
          (ally) =>
            hexDistance(ally.position, enemy.position) <= 2 &&
            hexDistance(
              { q: ally.velocity.dq, r: ally.velocity.dr },
              { q: enemy.velocity.dq, r: enemy.velocity.dr },
            ) <= 1,
        )
      ) {
        continue;
      }
    }

    if (
      singleShipObjectiveDuel &&
      homeHex != null &&
      myBestObjectiveDistance != null
    ) {
      if (
        myLandingTurns === 1 &&
        (enemyLandingTurns == null || enemyLandingTurns > 1)
      ) {
        continue;
      }
      const predictedEnemy = {
        q: enemy.position.q + enemy.velocity.dq,
        r: enemy.position.r + enemy.velocity.dr,
      };
      const enemyPressureDistance = Math.min(
        hexDistance(enemy.position, homeHex),
        hexDistance(predictedEnemy, homeHex),
      );
      const enemyObjectiveDistance = targetHex
        ? Math.min(
            hexDistance(enemy.position, targetHex),
            hexDistance(predictedEnemy, targetHex),
          )
        : Number.POSITIVE_INFINITY;
      const enemyClosingOnObjective =
        enemyObjectiveDistance <= 2 ||
        (enemyObjectiveDistance <= 5 &&
          enemyObjectiveDistance + 3 < myBestObjectiveDistance);
      const isStrategicThreat =
        enemyPressureDistance <= 4 ||
        enemyPressureDistance + 5 < myBestObjectiveDistance ||
        enemyClosingOnObjective;

      if (!isStrategicThreat) {
        continue;
      }
    }

    const attackersForTarget = myShips.filter((attacker) =>
      hasLineOfSight(attacker, enemy, map),
    );

    if (attackersForTarget.length === 0) continue;

    // Score each target using its best available LOS attacker rather than the
    // worst group modifier so close ships aren't buried behind distant allies.
    const bestAttacker = minBy(
      attackersForTarget,
      (attacker) =>
        computeRangeMod(attacker, enemy, map) +
        computeVelocityMod(attacker, enemy),
    );
    const bestDist = bestAttacker
      ? hexDistance(bestAttacker.position, enemy.position)
      : 0;
    const totalMod = bestAttacker
      ? computeRangeMod(bestAttacker, enemy, map) +
        computeVelocityMod(bestAttacker, enemy)
      : 0;
    const passengerObjectiveTargetBonus =
      caps.targetWinRequiresPassengers && (enemy.passengersAboard ?? 0) > 0
        ? 80
        : 0;
    const revealedFugitiveBonus =
      caps.hiddenIdentityInspection &&
      !player.escapeWins &&
      enemy.identity?.revealed &&
      enemy.identity.hasFugitives
        ? 60
        : 0;
    const passengerCarrierThreatBonus =
      caps.targetWinRequiresPassengers &&
      primaryPassengerCarrier != null &&
      canAttack(enemy) &&
      hasLineOfSight(enemy, primaryPassengerCarrier, map)
        ? Math.max(
            0,
            70 -
              hexDistance(enemy.position, primaryPassengerCarrier.position) * 8,
          )
        : 0;
    const score =
      passengerObjectiveTargetBonus +
      revealedFugitiveBonus -
      bestDist * cfg.targetDistPenalty -
      totalMod * cfg.targetModPenalty +
      enemy.damage.disabledTurns * cfg.targetDisabledBonus +
      passengerCarrierThreatBonus;

    scored.push({
      targetId: enemy.id,
      targetType: 'ship',
      attackers: attackersForTarget,
      score,
      passengerCarrier:
        caps.targetWinRequiresPassengers && (enemy.passengersAboard ?? 0) > 0,
      disabledTurns: enemy.damage.disabledTurns,
    });
  }

  for (const nuke of enemyNukes) {
    const attackersForTarget = myShips.filter((attacker) =>
      hasLineOfSightToTarget(attacker, nuke, map),
    );

    if (attackersForTarget.length === 0) continue;

    const bestAttacker = minBy(
      attackersForTarget,
      (attacker) =>
        computeRangeModToTarget(attacker, nuke, map) +
        computeVelocityModToTarget(attacker, nuke),
    );
    const bestDist = bestAttacker
      ? hexDistance(bestAttacker.position, nuke.position)
      : 0;
    const totalMod = bestAttacker
      ? computeRangeModToTarget(bestAttacker, nuke, map) +
        computeVelocityModToTarget(bestAttacker, nuke)
      : 0;
    const ownShips = state.ships.filter(
      (ship) => ship.owner === playerId && ship.lifecycle !== 'destroyed',
    );
    const closestOwn = minBy(ownShips, (ship) =>
      hexDistance(ship.position, nuke.position),
    );
    const threat = closestOwn
      ? Math.max(
          0,
          cfg.nukeThreatRange - hexDistance(closestOwn.position, nuke.position),
        )
      : 0;
    const score =
      cfg.nukeThreatBase +
      threat * cfg.nukeThreatWeight -
      bestDist * cfg.targetDistPenalty -
      totalMod * cfg.targetModPenalty;

    scored.push({
      targetId: nuke.id,
      targetType: 'ordnance',
      attackers: attackersForTarget,
      score,
    });
  }

  if (scored.length === 0) return [];

  const targetPlan = chooseCombatTargetPlan(scored);

  if (!targetPlan) return [];

  traceCombatPlan(tracePlan, targetPlan);

  const scoredByKey = new Map(
    scored.map((target) => [
      combatTargetKey(target.targetType, target.targetId),
      target,
    ]),
  );
  const orderedTargets = [targetPlan.chosen, ...targetPlan.rejected]
    .map((candidate) =>
      scoredByKey.get(
        combatTargetKey(candidate.action.targetType, candidate.action.targetId),
      ),
    )
    .filter((target): target is ScoredTarget => target != null);

  const attacks: CombatAttack[] = [];
  const committedAttackers = new Set<string>();
  const committedTargets = new Set<string>();
  const minRollThreshold = cfg.minRollThreshold;

  for (const target of orderedTargets) {
    const targetKey = combatTargetKey(target.targetType, target.targetId);

    if (committedTargets.has(targetKey)) continue;

    const availableAttackers = target.attackers.filter(
      (attacker) => !committedAttackers.has(attacker.id),
    );

    if (availableAttackers.length === 0) continue;

    if (target.targetType === 'ship') {
      const enemy = enemyShips.find((ship) => ship.id === target.targetId);

      if (!enemy) continue;

      const hasOtherTargets = orderedTargets.some(
        (other) =>
          !committedTargets.has(
            combatTargetKey(other.targetType, other.targetId),
          ) && combatTargetKey(other.targetType, other.targetId) !== targetKey,
      );
      const attackGroupPlan = chooseCombatAttackGroupPlan({
        targetId: target.targetId,
        targetType: target.targetType,
        enemyShip: enemy,
        availableAttackers,
        shipRoles,
        minRollThreshold,
        map,
        allShips: state.ships,
        evaluateCounterattackRisk: difficulty === 'hard',
        hasOtherTargets,
      });

      if (!attackGroupPlan) {
        const holdFirePlan = chooseCombatHoldFirePlan(
          {
            targetId: target.targetId,
            targetType: target.targetType,
            enemyShip: enemy,
            availableAttackers,
            shipRoles,
            minRollThreshold,
          },
          availableAttackers.some(
            (attacker) => (attacker.passengersAboard ?? 0) > 0,
          )
            ? 'protectPassengerCarrier'
            : 'lowOdds',
        );
        traceCombatPlan(tracePlan, holdFirePlan);
        continue;
      }

      traceCombatPlan(tracePlan, attackGroupPlan);

      attacks.push({
        attackerIds: attackGroupPlan.chosen.action.attackerIds,
        targetId: attackGroupPlan.chosen.action.targetId,
        targetType: attackGroupPlan.chosen.action.targetType,
        attackStrength: attackGroupPlan.chosen.action.attackStrength,
      });
      for (const attackerId of attackGroupPlan.chosen.action.attackerIds) {
        committedAttackers.add(attackerId);
      }
    } else {
      const nukeTarget = enemyNukes.find((ord) => ord.id === target.targetId);
      const attackGroupPlan = chooseCombatAttackGroupPlan({
        targetId: target.targetId,
        targetType: target.targetType,
        enemyShip: null,
        targetOrdnance: nukeTarget ?? null,
        availableAttackers,
        shipRoles,
        minRollThreshold,
        map,
      });

      if (!attackGroupPlan) continue;

      traceCombatPlan(tracePlan, attackGroupPlan);

      attacks.push({
        attackerIds: attackGroupPlan.chosen.action.attackerIds,
        targetId: attackGroupPlan.chosen.action.targetId,
        targetType: attackGroupPlan.chosen.action.targetType,
        attackStrength: attackGroupPlan.chosen.action.attackStrength,
      });
      for (const attackerId of attackGroupPlan.chosen.action.attackerIds) {
        committedAttackers.add(attackerId);
      }
    }

    committedTargets.add(targetKey);

    if (cfg.singleAttackOnly) break;
  }

  return attacks;
};
