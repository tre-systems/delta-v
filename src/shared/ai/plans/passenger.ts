import { canAttack, hasLineOfSight } from '../../combat';
import { hexAdd, hexDistance, hexEqual, hexVecLength } from '../../hex';
import { computeCourse } from '../../movement';
import type {
  AstrogationOrder,
  GameState,
  Ordnance,
  PlayerId,
  Ship,
  SolarSystemMap,
} from '../../types';
import { maxBy, minBy } from '../../util';
import {
  estimateTurnsToTargetLanding,
  findDirectionToward,
  planShortHorizonMovementToHex,
  selectCorrectiveInterceptBurn,
} from '../common';
import type { PassengerDoctrineContext } from '../doctrine';
import {
  chooseBestPlan,
  type PlanCandidate,
  type PlanDecision,
  planEvaluation,
  singlePlan,
} from '.';

// --- Types ---

export interface PassengerCombatPlanAction {
  type: 'skipCombat';
  carrierShipId: string;
  landingTurns: number | null;
  reason: 'preserveLandingLine' | 'avoidAttritionFinish';
}

export interface PostCarrierLossPursuitAction {
  type: 'astrogationOrder';
  shipId: Ship['id'];
  targetShipId: Ship['id'];
  interceptHex: { q: number; r: number };
  burn: number;
  overload: null;
}

export interface PassengerFuelSupportAction {
  type: 'astrogationOrder';
  shipId: Ship['id'];
  carrierShipId: Ship['id'];
  burn: number | null;
  overload: null;
}

export interface PassengerEscortFormationAction {
  type: 'astrogationOrder';
  shipId: Ship['id'];
  carrierShipId: Ship['id'];
  targetHex: { q: number; r: number };
  burn: number;
  overload: null;
}

export interface PassengerDeliveryApproachAction {
  type: 'astrogationOrder';
  shipId: Ship['id'];
  targetHex: { q: number; r: number };
  burn: number;
  overload: null;
}

export interface PassengerCarrierEscortTargetAction {
  type: 'navigationTargetOverride';
  shipId: Ship['id'];
  carrierShipId: Ship['id'];
  threatShipId: Ship['id'];
  targetHex: { q: number; r: number } | null;
  targetBody: '';
}

export interface PassengerPostCarrierLossTargetAction {
  type: 'navigationTargetOverride';
  shipId: Ship['id'];
  targetHex: null;
  targetBody: '';
}

export interface PassengerCarrierInterceptAction {
  type: 'astrogationOrder';
  shipId: Ship['id'];
  targetShipId: Ship['id'];
  interceptHex: { q: number; r: number };
  burn: number;
  overload: null;
}

const hasLivePassengerCarrier = (state: GameState): boolean =>
  state.ships.some(
    (ship) => ship.lifecycle === 'active' && (ship.passengersAboard ?? 0) > 0,
  );

const findPrimaryPassengerCarrier = (
  state: GameState,
  playerId: PlayerId,
): Ship | null =>
  maxBy(
    state.ships.filter(
      (candidate) =>
        candidate.owner === playerId &&
        candidate.lifecycle !== 'destroyed' &&
        (candidate.passengersAboard ?? 0) > 0,
    ),
    (candidate) => candidate.passengersAboard ?? 0,
  ) ?? null;

// --- Combat ---

export const choosePassengerCombatPlan = (
  state: GameState,
  playerId: PlayerId,
  map: SolarSystemMap,
  enemyShips: readonly Ship[],
  enemyOrdnance: readonly Ordnance[] = [],
  passengerContext?: PassengerDoctrineContext,
): PlanDecision<PassengerCombatPlanAction> | null => {
  const player = state.players[playerId];
  const isPassengerMission =
    passengerContext?.isPassengerMission ??
    state.scenarioRules.targetWinRequiresPassengers;

  if (!isPassengerMission || !player.targetBody) return null;

  const activeCarriers = state.ships.filter(
    (ship) =>
      ship.owner === playerId &&
      ship.lifecycle === 'active' &&
      (ship.passengersAboard ?? 0) > 0,
  );
  const candidates: PlanCandidate<PassengerCombatPlanAction>[] =
    activeCarriers.flatMap((ship) => {
      const landingTurns = estimateTurnsToTargetLanding(
        ship,
        player.targetBody,
        map,
        state.destroyedBases,
      );
      const underThreat = enemyShips.some(
        (enemy) => canAttack(enemy) && hasLineOfSight(enemy, ship, map),
      );
      if (landingTurns === null || landingTurns > 2 || underThreat) return [];

      return [
        {
          id: `preserve-landing-line:${ship.id}`,
          intent: 'preserveLandingLine' as const,
          action: {
            type: 'skipCombat' as const,
            carrierShipId: ship.id,
            landingTurns,
            reason: 'preserveLandingLine' as const,
          },
          evaluation: planEvaluation({
            feasible: true,
            objective: 100 - landingTurns,
            survival: 20,
            landing: 50 - landingTurns,
            fuel: ship.fuel,
            tempo: 2 - landingTurns,
            effort: landingTurns,
          }),
          diagnostics: [
            {
              reason: 'passenger carrier has a near-term landing line',
              detail: `${ship.id} can land in ${landingTurns} turn(s)`,
            },
          ],
        },
      ];
    });

  if (
    activeCarriers.length > 0 &&
    enemyShips.length > 0 &&
    enemyOrdnance.length === 0 &&
    enemyShips.every((enemy) => !canAttack(enemy))
  ) {
    candidates.push(
      ...activeCarriers.map((ship) => {
        const landingTurns = estimateTurnsToTargetLanding(
          ship,
          player.targetBody,
          map,
          state.destroyedBases,
        );
        return {
          id: `avoid-attrition-finish:${ship.id}`,
          intent: 'deliverPassengers' as const,
          action: {
            type: 'skipCombat' as const,
            carrierShipId: ship.id,
            landingTurns,
            reason: 'avoidAttritionFinish' as const,
          },
          evaluation: planEvaluation({
            feasible: true,
            objective: 70,
            survival: 10,
            landing: landingTurns == null ? 0 : Math.max(0, 20 - landingTurns),
            fuel: ship.fuel,
            tempo: landingTurns == null ? 0 : Math.max(0, 8 - landingTurns),
            effort: landingTurns ?? 10,
          }),
          diagnostics: [
            {
              reason: 'avoid ending passenger scenario by attrition',
              detail: `${ship.id} can keep pursuing passenger delivery`,
            },
          ],
        };
      }),
    );
  }

  return chooseBestPlan(candidates);
};

// --- Intercept & Pursuit ---

export const choosePassengerCarrierInterceptPlan = (
  state: GameState,
  ship: Ship,
  targetCarrier: Ship,
  map: SolarSystemMap,
): PlanDecision<PassengerCarrierInterceptAction> | null => {
  if (!state.scenarioRules.targetWinRequiresPassengers) return null;
  if (ship.lifecycle !== 'active') return null;
  if (ship.fuel <= 0 || hexVecLength(ship.velocity) !== 0) return null;
  if ((targetCarrier.passengersAboard ?? 0) <= 0) return null;
  if (hexDistance(ship.position, targetCarrier.position) <= 2) return null;

  const interceptHex = hexAdd(targetCarrier.position, targetCarrier.velocity);
  const selected = selectCorrectiveInterceptBurn(
    ship,
    interceptHex,
    map,
    state.destroyedBases,
  );
  if (!selected) return null;

  return singlePlan(
    `intercept-passenger-carrier:${ship.id}:${targetCarrier.id}`,
    'interceptPassengerCarrier',
    {
      type: 'astrogationOrder',
      shipId: ship.id,
      targetShipId: targetCarrier.id,
      interceptHex,
      burn: selected.direction,
      overload: null,
    },
    {
      reason: 'intercept enemy passenger carrier',
      detail: `${ship.id} closes on ${targetCarrier.id}`,
    },
  );
};

export const choosePostCarrierLossPursuitPlan = (
  state: GameState,
  ship: Ship,
  map: SolarSystemMap,
  enemyShips: readonly Ship[],
): PlanDecision<PostCarrierLossPursuitAction> | null => {
  if (!state.scenarioRules.targetWinRequiresPassengers) return null;
  if (hasLivePassengerCarrier(state)) return null;
  if (ship.lifecycle !== 'active') return null;
  if (ship.fuel <= 0 || hexVecLength(ship.velocity) !== 0) return null;

  const nearestEnemy = minBy(enemyShips, (enemy) =>
    hexDistance(ship.position, enemy.position),
  );
  if (!nearestEnemy || hexDistance(ship.position, nearestEnemy.position) <= 2) {
    return null;
  }

  const interceptHex = hexAdd(nearestEnemy.position, nearestEnemy.velocity);
  const selected = selectCorrectiveInterceptBurn(
    ship,
    interceptHex,
    map,
    state.destroyedBases,
  );
  if (!selected) return null;

  return singlePlan(
    `post-carrier-loss-pursuit:${ship.id}:${nearestEnemy.id}`,
    'postCarrierLossPursuit',
    {
      type: 'astrogationOrder',
      shipId: ship.id,
      targetShipId: nearestEnemy.id,
      interceptHex,
      burn: selected.direction,
      overload: null,
    },
    {
      reason: 'passenger objective is gone; pursue remaining ships',
      detail: `${ship.id} closes on ${nearestEnemy.id}`,
    },
  );
};

// --- Navigation overrides ---

export const choosePassengerCarrierEscortTargetPlan = (
  state: GameState,
  playerId: PlayerId,
  ship: Ship,
  primaryCarrier: Ship | null,
  enemyShips: readonly Ship[],
  passengerContext?: PassengerDoctrineContext,
): PlanDecision<PassengerCarrierEscortTargetAction> | null => {
  const player = state.players[playerId];
  const isPassengerMission =
    passengerContext?.isPassengerMission ??
    state.scenarioRules.targetWinRequiresPassengers;
  const carrier = passengerContext?.primaryCarrier ?? primaryCarrier;

  if (
    !isPassengerMission ||
    !player?.targetBody ||
    carrier == null ||
    ship.owner !== playerId ||
    ship.id === carrier.id ||
    !canAttack(ship) ||
    (ship.passengersAboard ?? 0) > 0
  ) {
    return null;
  }

  const nearestThreat =
    passengerContext?.activeThreat ??
    minBy(enemyShips.filter(canAttack), (enemy) =>
      hexDistance(carrier.position, enemy.position),
    );
  if (
    nearestThreat == null ||
    hexDistance(carrier.position, nearestThreat.position) > 5
  ) {
    return null;
  }

  const carrierCompromised =
    carrier.damage.disabledTurns > 0 ||
    carrier.control !== 'own' ||
    carrier.lifecycle !== 'active';
  const rendezvousHex = carrierCompromised
    ? hexAdd(carrier.position, carrier.velocity)
    : null;

  return singlePlan(
    `passenger-carrier-escort-target:${ship.id}:${carrier.id}`,
    'escortCarrier',
    {
      type: 'navigationTargetOverride',
      shipId: ship.id,
      carrierShipId: carrier.id,
      threatShipId: nearestThreat.id,
      targetHex: rendezvousHex,
      targetBody: '',
    },
    {
      reason: carrierCompromised
        ? 'escort regroups with compromised passenger carrier'
        : 'escort drops objective navigation to protect carrier',
      detail:
        rendezvousHex == null
          ? `${ship.id} screens ${carrier.id} from ${nearestThreat.id}`
          : `${ship.id} targets ${rendezvousHex.q},${rendezvousHex.r} for ${carrier.id}`,
    },
  );
};

export const choosePassengerPostCarrierLossTargetPlan = (
  state: GameState,
  playerId: PlayerId,
  ship: Ship,
  primaryCarrier: Ship | null,
  passengerContext?: PassengerDoctrineContext,
): PlanDecision<PassengerPostCarrierLossTargetAction> | null => {
  const player = state.players[playerId];
  const isPassengerMission =
    passengerContext?.isPassengerMission ??
    state.scenarioRules.targetWinRequiresPassengers;
  const carrier = passengerContext?.primaryCarrier ?? primaryCarrier;

  if (
    !isPassengerMission ||
    !player?.targetBody ||
    carrier != null ||
    ship.owner !== playerId ||
    !canAttack(ship) ||
    (ship.passengersAboard ?? 0) > 0
  ) {
    return null;
  }

  return singlePlan(
    `passenger-post-carrier-loss-target:${ship.id}`,
    'postCarrierLossPursuit',
    {
      type: 'navigationTargetOverride',
      shipId: ship.id,
      targetHex: null,
      targetBody: '',
    },
    {
      reason: 'passenger carrier is gone; release ship to pursue',
      detail: `${ship.id} drops passenger objective navigation`,
    },
  );
};

// --- Support & Formation ---

export const choosePassengerFuelSupportPlan = (
  state: GameState,
  playerId: PlayerId,
  ship: Ship,
  plannedOrders: readonly AstrogationOrder[],
  map: SolarSystemMap,
  passengerContext?: PassengerDoctrineContext,
): PlanDecision<PassengerFuelSupportAction> | null => {
  const player = state.players[playerId];
  const isPassengerMission =
    passengerContext?.isPassengerMission ??
    state.scenarioRules.targetWinRequiresPassengers;

  if (
    !isPassengerMission ||
    !player?.targetBody ||
    ship.type !== 'tanker' ||
    ship.lifecycle === 'destroyed' ||
    ship.damage.disabledTurns > 0
  ) {
    return null;
  }

  const primaryCarrier =
    passengerContext?.primaryCarrier ??
    findPrimaryPassengerCarrier(state, playerId);
  if (primaryCarrier == null || primaryCarrier.id === ship.id) return null;

  const carrierOrder = plannedOrders.find(
    (order) => order.shipId === primaryCarrier.id,
  );
  if (!carrierOrder) return null;

  const carrierCourse = computeCourse(primaryCarrier, carrierOrder.burn, map, {
    ...(carrierOrder.overload !== null
      ? { overload: carrierOrder.overload }
      : {}),
    ...(carrierOrder.land ? { land: true } : {}),
    destroyedBases: state.destroyedBases,
  });
  if (carrierCourse.outcome === 'crash') return null;

  if (
    hexEqual(primaryCarrier.position, ship.position) &&
    primaryCarrier.velocity.dq === ship.velocity.dq &&
    primaryCarrier.velocity.dr === ship.velocity.dr
  ) {
    const mirroredCourse = computeCourse(ship, carrierOrder.burn, map, {
      destroyedBases: state.destroyedBases,
    });
    if (mirroredCourse.outcome === 'crash') return null;

    return singlePlan(
      `passenger-fuel-support:${ship.id}:${primaryCarrier.id}`,
      'supportPassengerCarrier',
      {
        type: 'astrogationOrder',
        shipId: ship.id,
        carrierShipId: primaryCarrier.id,
        burn: carrierOrder.burn,
        overload: null,
      },
      {
        reason: 'tanker mirrors passenger carrier for fuel support',
        detail: `${ship.id} follows ${primaryCarrier.id}`,
      },
    );
  }

  if (carrierCourse.outcome === 'landing') return null;

  const targetHex = carrierCourse.destination;
  const plan = planShortHorizonMovementToHex(
    ship,
    targetHex,
    map,
    state.destroyedBases,
  );
  const burn = plan?.firstBurn ?? findDirectionToward(ship.position, targetHex);
  if (burn === null) return null;

  const course = computeCourse(ship, burn, map, {
    destroyedBases: state.destroyedBases,
  });
  if (
    course.outcome === 'crash' ||
    hexDistance(course.destination, targetHex) >=
      hexDistance(ship.position, targetHex)
  ) {
    return null;
  }

  return singlePlan(
    `passenger-fuel-support-regroup:${ship.id}:${primaryCarrier.id}`,
    'supportPassengerCarrier',
    {
      type: 'astrogationOrder',
      shipId: ship.id,
      carrierShipId: primaryCarrier.id,
      burn,
      overload: null,
    },
    {
      reason: 'detached tanker regroups with passenger carrier',
      detail: `${ship.id} closes on ${primaryCarrier.id}`,
    },
  );
};

export const choosePassengerEscortFormationPlan = (
  state: GameState,
  ship: Ship,
  primaryCarrier: Ship | null,
  enemyShips: readonly Ship[],
  map: SolarSystemMap,
): PlanDecision<PassengerEscortFormationAction> | null => {
  if (
    primaryCarrier == null ||
    ship.id === primaryCarrier.id ||
    ship.owner !== primaryCarrier.owner ||
    ship.lifecycle !== 'active' ||
    ship.fuel <= 0 ||
    !canAttack(ship) ||
    (ship.passengersAboard ?? 0) > 0 ||
    hexVecLength(ship.velocity) !== 0
  ) {
    return null;
  }

  const closeThreat = enemyShips.some(
    (enemy) =>
      enemy.lifecycle !== 'destroyed' &&
      canAttack(enemy) &&
      hexDistance(ship.position, enemy.position) <= 2,
  );
  if (closeThreat || hexDistance(ship.position, primaryCarrier.position) <= 3) {
    return null;
  }

  const targetHex = hexAdd(primaryCarrier.position, primaryCarrier.velocity);
  const plan = planShortHorizonMovementToHex(
    ship,
    targetHex,
    map,
    state.destroyedBases,
  );
  const burn = plan?.firstBurn ?? findDirectionToward(ship.position, targetHex);
  if (burn == null) return null;

  const course = computeCourse(ship, burn, map, {
    destroyedBases: state.destroyedBases,
  });
  if (
    course.outcome === 'crash' ||
    hexDistance(course.destination, targetHex) >=
      hexDistance(ship.position, targetHex)
  ) {
    return null;
  }

  return singlePlan(
    `passenger-escort-formation:${ship.id}:${primaryCarrier.id}`,
    'escortCarrier',
    {
      type: 'astrogationOrder',
      shipId: ship.id,
      carrierShipId: primaryCarrier.id,
      targetHex,
      burn,
      overload: null,
    },
    {
      reason: 'idle passenger escort regroups toward carrier formation',
      detail: `${ship.id} closes on ${primaryCarrier.id}`,
    },
  );
};

export const choosePassengerDeliveryApproachPlan = (
  state: GameState,
  ship: Ship,
  primaryCarrier: Ship | null,
  targetHex: { q: number; r: number } | null,
  map: SolarSystemMap,
): PlanDecision<PassengerDeliveryApproachAction> | null => {
  if (
    primaryCarrier == null ||
    targetHex == null ||
    ship.id !== primaryCarrier.id ||
    ship.lifecycle !== 'active' ||
    ship.fuel <= 0 ||
    hexVecLength(ship.velocity) !== 0
  ) {
    return null;
  }

  const plan = planShortHorizonMovementToHex(
    ship,
    targetHex,
    map,
    state.destroyedBases,
  );
  if (plan?.firstBurn === null || plan?.firstBurn === undefined) return null;

  const course = computeCourse(ship, plan.firstBurn, map, {
    destroyedBases: state.destroyedBases,
  });
  if (course.outcome === 'crash') return null;

  return singlePlan(
    `passenger-delivery-approach:${ship.id}`,
    'deliverPassengers',
    {
      type: 'astrogationOrder',
      shipId: ship.id,
      targetHex,
      burn: plan.firstBurn,
      overload: null,
    },
    {
      reason: 'stationary passenger carrier starts target approach',
      detail: `${ship.id} burns toward ${targetHex.q},${targetHex.r}`,
    },
  );
};
