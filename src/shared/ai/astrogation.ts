import { canAttack, getCombatStrength } from '../combat';
import { isUnlimited, SHIP_STATS } from '../constants';
import {
  beginCombatPhase,
  processAstrogation,
  processCombat,
  processLogistics,
  processOrdnance,
  skipCombat,
  skipLogistics,
  skipOrdnance,
} from '../engine/game-engine';
import { isPlanetaryDefenseEnabled } from '../engine/util';
import { type HexKey, hexAdd, hexDistance, hexKey, hexVecLength } from '../hex';
import { bodyHasGravity, findBaseHexes } from '../map-data';
import { computeCourse, detectOrbit } from '../movement';
import { deriveCapabilities } from '../scenario-capabilities';
import type {
  AstrogationOrder,
  GameState,
  PlayerId,
  Ship,
  SolarSystemMap,
} from '../types';
import { maxBy, minBy } from '../util';
import { aiCombat } from './combat';
import {
  compactShipMotionKey,
  estimateFuelForTravelDistance,
  estimateMovementCostToHex,
  estimateRemainingCheckpointTourCost,
  estimateTurnsToTargetLanding,
  findNearestBase,
  findNearestRefuelBase,
  getHomeDefenseThreat,
  getInterceptContinuationPreference,
  pickNextCheckpoint,
  planShortHorizonMovementToHex,
  projectShipAfterCourse,
  scoreObjectiveHomeDefenseCourse,
  selectCorrectiveInterceptBurn,
} from './common';
import { type AIDifficulty, resolveAIConfig } from './config';
import {
  buildAIDoctrineContext,
  type PassengerDoctrineContext,
} from './doctrine';
import type { ShipRole } from './logistics';
import {
  aiLogistics,
  getPassengerTransferFormationOrders,
  getThreateningEnemies,
  scorePassengerCarrierEvasion,
  scorePassengerEscortCourse,
} from './logistics';
import { aiOrdnance } from './ordnance';
import {
  type PlanCandidate,
  type PlanDecision,
  type PlanIntent,
  planEvaluation,
} from './plans';
import {
  choosePassengerCarrierEscortTargetPlan,
  choosePassengerCarrierInterceptPlan,
  choosePassengerDeliveryApproachPlan,
  choosePassengerEscortFormationPlan,
  choosePassengerFuelSupportPlan,
  choosePassengerPostCarrierLossTargetPlan,
  choosePostCarrierLossPursuitPlan,
} from './plans/passenger';
import { chooseReachableRefuelTargetPlan } from './plans/tactical';
import { scoreCourse } from './scoring';

// Difficulty-aware constant RNG used exclusively inside the passenger-escort
// lookahead. Lookahead simulates one to two turns of ordnance/combat to
// score candidate orders; using the real match RNG would bake a single dice
// sequence into the score. A stable constant bias per difficulty reflects
// each tier's risk posture without random noise:
//   - easy: 0.4 — plan conservatively, assume the dice are slightly against you
//   - normal: 0.42 — still cautious, but willing to project modestly favorable lines
//   - hard: 0.7 — assume dice are favorable enough to commit to better openings
//
const LOOKAHEAD_BIAS_BY_DIFFICULTY: Readonly<Record<AIDifficulty, number>> = {
  easy: 0.4,
  normal: 0.42,
  hard: 0.7,
};

export interface AstrogationPlanTrace {
  shipId: Ship['id'];
  decision: PlanDecision<unknown>;
}

interface ScalarAstrogationPlanAction {
  type: 'astrogationOrder';
  shipId: Ship['id'];
  burn: number | null;
  overload: number | null;
  land: boolean;
}

interface ScalarAstrogationCandidateInput extends ScalarAstrogationPlanAction {
  score: number;
  fuelSpent: number;
  land: boolean;
}

interface SpecialAstrogationPlanAction extends ScalarAstrogationPlanAction {
  reason: 'emergencyEscort' | 'transferFormation';
}

export type AstrogationPlanTraceCollector = (
  trace: AstrogationPlanTrace,
) => void;

const traceAstrogationPlan = <TAction>(
  tracePlan: AstrogationPlanTraceCollector | undefined,
  shipId: Ship['id'],
  decision: PlanDecision<TAction> | null,
): boolean => {
  if (!decision) return false;

  tracePlan?.({ shipId, decision });

  return true;
};

const inferScalarAstrogationIntent = (
  checkpoints: readonly string[] | null,
  passengerEscortMission: boolean,
  ship: Ship,
  shipRole: ShipRole | undefined,
): PlanIntent => {
  if (checkpoints) return 'completeCheckpointRoute';
  if (passengerEscortMission && (ship.passengersAboard ?? 0) > 0) {
    return 'deliverPassengers';
  }
  if (shipRole === 'escort' || shipRole === 'screen') return 'escortCarrier';
  if (shipRole === 'race') return 'screenObjectiveRunner';

  return 'attackThreat';
};

const buildScalarAstrogationPlanDecision = (
  ship: Ship,
  burn: number | null,
  overload: number | null,
  land: boolean,
  rejectedCandidates: readonly ScalarAstrogationCandidateInput[],
  checkpoints: readonly string[] | null,
  passengerEscortMission: boolean,
  shipRole: ShipRole | undefined,
): PlanDecision<ScalarAstrogationPlanAction> => {
  const intent = inferScalarAstrogationIntent(
    checkpoints,
    passengerEscortMission,
    ship,
    shipRole,
  );
  const toCandidate = (
    candidate: ScalarAstrogationCandidateInput,
    idPrefix = 'scalar-astrogation',
  ): PlanCandidate<ScalarAstrogationPlanAction> => ({
    id: `${idPrefix}:${ship.id}:${candidate.burn ?? 'coast'}:${candidate.land ? 'land' : 'fly'}`,
    intent,
    action: {
      type: 'astrogationOrder',
      shipId: ship.id,
      burn: candidate.burn,
      overload: candidate.overload,
      land: candidate.land,
    },
    priority: candidate.score,
    evaluation: planEvaluation({
      feasible: true,
      objective:
        intent === 'deliverPassengers' || intent === 'completeCheckpointRoute'
          ? 20
          : 0,
      landing: candidate.land ? 25 : 0,
      fuel: ship.fuel - candidate.fuelSpent,
      combat: intent === 'attackThreat' ? 10 : 0,
      formation: intent === 'escortCarrier' ? 10 : 0,
      effort: candidate.fuelSpent,
    }),
    diagnostics: [
      {
        reason: 'selected by scalar astrogation course score',
        detail: `${ship.id} ${
          candidate.burn == null ? 'coasts' : `burns ${candidate.burn}`
        }`,
      },
    ],
  });

  return {
    chosen: toCandidate({
      type: 'astrogationOrder',
      shipId: ship.id,
      burn,
      overload,
      land,
      score: Number.POSITIVE_INFINITY,
      fuelSpent: burn == null ? 0 : 1,
    }),
    rejected: rejectedCandidates
      .filter(
        (candidate) =>
          candidate.burn !== burn ||
          candidate.overload !== overload ||
          candidate.land !== land,
      )
      .sort((left, right) => right.score - left.score)
      .slice(0, 3)
      .map((candidate) =>
        toCandidate(candidate, 'scalar-astrogation-rejected'),
      ),
  };
};

const buildSpecialAstrogationPlanDecision = (
  order: AstrogationOrder,
  reason: SpecialAstrogationPlanAction['reason'],
): PlanDecision<SpecialAstrogationPlanAction> => ({
  chosen: {
    id: `special-astrogation:${reason}:${order.shipId}`,
    intent:
      reason === 'emergencyEscort' ? 'escortCarrier' : 'transferPassengers',
    action: {
      type: 'astrogationOrder',
      shipId: order.shipId,
      burn: order.burn,
      overload: order.overload,
      land: order.land ?? false,
      reason,
    },
    evaluation: planEvaluation({
      feasible: true,
      objective: reason === 'transferFormation' ? 25 : 0,
      survival: reason === 'emergencyEscort' ? 35 : 0,
      formation: 30,
      effort: order.burn == null ? 0 : 1,
    }),
    diagnostics: [
      {
        reason:
          reason === 'emergencyEscort'
            ? 'emergency passenger escort formation'
            : 'shared burn keeps transfer pair in formation',
        detail: order.shipId,
      },
    ],
  },
  rejected: [],
});

const createLookaheadRng = (difficulty: AIDifficulty): (() => number) => {
  const bias = LOOKAHEAD_BIAS_BY_DIFFICULTY[difficulty];
  return () => bias;
};

const resolvePreferredLandingTarget = (
  bodyName: string,
  origin: { q: number; r: number },
  map: SolarSystemMap,
): { q: number; r: number } | null => {
  const bases = findBaseHexes(map, bodyName);

  if (bases.length > 0) {
    return (
      minBy(bases, (base) => hexDistance(origin, base)) ?? bases[0] ?? null
    );
  }

  return map.bodies.find((body) => body.name === bodyName)?.center ?? null;
};

// The 12 unique length-2 hex thrust pairs (burn, overload) in the exact
// first-occurrence order of the full 6x6 grid. All other pairs either
// duplicate an earlier pair (commutativity) or produce length 0/1 thrust
// strictly dominated by coasting or a 1-fuel burn.
const UNIQUE_OVERLOAD_DIRECTIONS: Readonly<Record<number, readonly number[]>> =
  {
    0: [0, 1, 5],
    1: [1, 2],
    2: [2, 3],
    3: [3, 4],
    4: [4, 5],
    5: [5],
  };

const scoreTargetLandingLookahead = (
  turnsToLanding: number | null,
  cfg: ReturnType<typeof resolveAIConfig>,
): number => {
  if (turnsToLanding === null || turnsToLanding === 0) {
    return 0;
  }

  if (turnsToLanding === 1) {
    return cfg.navTargetLandingBonus * 0.18 + cfg.navImminentLandingBonus;
  }

  if (turnsToLanding === 2) {
    return cfg.navTargetLandingBonus * 0.1;
  }

  return 0;
};

const scoreObjectiveRaceLine = (
  currentLandingTurns: number | null,
  nextLandingTurns: number | null,
  enemyLandingTurns: number | null,
  cfg: ReturnType<typeof resolveAIConfig>,
): number => {
  let score = 0;
  const nearFinish =
    currentLandingTurns === 1 ||
    currentLandingTurns === 2 ||
    nextLandingTurns === 1 ||
    nextLandingTurns === 2 ||
    enemyLandingTurns === 1 ||
    enemyLandingTurns === 2;

  if (!nearFinish) {
    return 0;
  }

  if (
    currentLandingTurns !== null &&
    currentLandingTurns <= 2 &&
    nextLandingTurns === null
  ) {
    score -= cfg.navTargetLandingBonus * 0.3;
  }

  if (
    currentLandingTurns === 1 &&
    nextLandingTurns !== 0 &&
    nextLandingTurns !== 1
  ) {
    score -= cfg.navTargetLandingBonus * 0.4;
  }

  if (currentLandingTurns === 2 && nextLandingTurns === 1) {
    score += cfg.navImminentLandingBonus * 0.95;
  }

  if (
    currentLandingTurns === 2 &&
    nextLandingTurns !== null &&
    nextLandingTurns > 2
  ) {
    score -= cfg.navImminentLandingBonus * 0.8;
  }

  if (
    nextLandingTurns === 1 &&
    (enemyLandingTurns == null || enemyLandingTurns > 1)
  ) {
    score += cfg.navImminentLandingBonus * 0.6;
  }

  if (
    enemyLandingTurns === 1 &&
    nextLandingTurns !== null &&
    nextLandingTurns > 1
  ) {
    score -= cfg.navImminentLandingBonus * 0.3;
  }

  return score;
};

const scoreRaceRoleCourse = (
  ship: Ship,
  course: ReturnType<typeof computeCourse>,
  targetHex: { q: number; r: number } | null,
  targetBody: string,
  enemyShips: Ship[],
  cfg: ReturnType<typeof resolveAIConfig>,
): number => {
  if (targetHex == null) {
    return 0;
  }

  const currentDist = hexDistance(ship.position, targetHex);
  const newDist = hexDistance(course.destination, targetHex);
  const nextDist = hexDistance(
    {
      q: course.destination.q + course.newVelocity.dq,
      r: course.destination.r + course.newVelocity.dr,
    },
    targetHex,
  );
  const speed = hexVecLength(course.newVelocity);
  let score =
    (currentDist - newDist) * cfg.navDistWeight * cfg.multiplier * 0.75 +
    (currentDist - nextDist) * cfg.navFinalApproachWeight * cfg.multiplier;

  if (course.outcome === 'landing' && course.landedAt === targetBody) {
    score += cfg.navTargetLandingBonus * 0.4;
  }

  if (newDist <= 3 && speed > 1) {
    score -= (speed - 1) * cfg.navTargetLandingBonus * 0.12;
  }

  const nearestEnemyDist = Math.min(
    ...enemyShips
      .filter(canAttack)
      .map((enemy) => hexDistance(course.destination, enemy.position)),
    Number.POSITIVE_INFINITY,
  );

  if (nearestEnemyDist <= 2 && course.outcome !== 'landing') {
    score -= (3 - nearestEnemyDist) * 45;
  }

  return score;
};

const scoreRaceEscortRoleCourse = (
  ship: Ship,
  course: ReturnType<typeof computeCourse>,
  raceShip: Ship | null,
  enemyShips: Ship[],
  role: ShipRole | undefined,
): number => {
  if (
    raceShip == null ||
    ship.id === raceShip.id ||
    (role !== 'escort' && role !== 'screen') ||
    !canAttack(ship)
  ) {
    return 0;
  }

  const currentRaceDist = hexDistance(ship.position, raceShip.position);
  const newRaceDist = hexDistance(course.destination, raceShip.position);
  const threateningEnemies = getThreateningEnemies(enemyShips);
  const primaryThreat = minBy(threateningEnemies, (enemy) =>
    hexDistance(raceShip.position, enemy.position),
  );
  let score =
    (currentRaceDist - newRaceDist) * 18 -
    Math.max(0, newRaceDist - 3) * 24 +
    (newRaceDist <= 2 ? 28 : 0);

  if (primaryThreat == null) {
    return score;
  }

  const threatToRaceDist = hexDistance(
    primaryThreat.position,
    raceShip.position,
  );
  const currentThreatDist = hexDistance(ship.position, primaryThreat.position);
  const newThreatDist = hexDistance(course.destination, primaryThreat.position);

  if (threatToRaceDist <= 7) {
    score += (currentThreatDist - newThreatDist) * 26;

    if (newThreatDist <= 2) {
      score += 48;
    }
  } else if (role === 'screen' && newThreatDist <= 2) {
    score -= 60;
  }

  return score;
};

const BOUNDED_MAP_CONTINUATION_DEPTH = 4;

const isInsideMapBounds = (
  position: { q: number; r: number },
  map: SolarSystemMap,
): boolean => {
  const { minQ, maxQ, minR, maxR } = map.bounds;

  return (
    position.q >= minQ &&
    position.q <= maxQ &&
    position.r >= minR &&
    position.r <= maxR
  );
};

const hasInMapContinuation = (
  ship: Ship,
  map: SolarSystemMap,
  destroyedBases: GameState['destroyedBases'],
  depth: number,
  memo: Map<string, boolean>,
): boolean => {
  if (depth <= 0) {
    return true;
  }

  const key = `${compactShipMotionKey(ship)}|${depth}`;
  const cached = memo.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const directions = [null, 0, 1, 2, 3, 4, 5] as const;

  for (const burn of directions) {
    if (burn !== null && ship.fuel <= 0) {
      continue;
    }

    const course = computeCourse(ship, burn, map, { destroyedBases });

    if (course.outcome === 'crash') {
      continue;
    }

    if (course.outcome === 'landing') {
      memo.set(key, true);
      return true;
    }

    if (!isInsideMapBounds(course.destination, map)) {
      continue;
    }

    const projectedShip = projectShipAfterCourse(ship, course);

    if (
      hasInMapContinuation(projectedShip, map, destroyedBases, depth - 1, memo)
    ) {
      memo.set(key, true);
      return true;
    }
  }

  memo.set(key, false);
  return false;
};

const scoreBoundedMapContinuation = (
  ship: Ship,
  course: ReturnType<typeof computeCourse>,
  map: SolarSystemMap,
  destroyedBases: GameState['destroyedBases'],
  cfg: ReturnType<typeof resolveAIConfig>,
  memo: Map<string, boolean>,
): number => {
  if (course.outcome === 'landing') {
    return 0;
  }

  if (!isInsideMapBounds(course.destination, map)) {
    return -cfg.navTargetLandingBonus * cfg.multiplier * 4;
  }

  const projectedShip = projectShipAfterCourse(ship, course);

  return hasInMapContinuation(
    projectedShip,
    map,
    destroyedBases,
    BOUNDED_MAP_CONTINUATION_DEPTH,
    memo,
  )
    ? 0
    : -cfg.navTargetLandingBonus * cfg.multiplier * 3;
};

const scoreCheckpointRammingAvoidance = (
  course: ReturnType<typeof computeCourse>,
  enemyShips: Ship[],
  cfg: ReturnType<typeof resolveAIConfig>,
): number => {
  if (course.outcome === 'landing') {
    return 0;
  }

  const activeEnemyAtDestination = enemyShips.some(
    (enemy) =>
      enemy.lifecycle === 'active' &&
      enemy.position.q === course.destination.q &&
      enemy.position.r === course.destination.r,
  );

  return activeEnemyAtDestination
    ? -cfg.navTargetLandingBonus * cfg.multiplier * 3
    : 0;
};

const pickFuelAwareCheckpointTarget = (
  player: GameState['players'][PlayerId],
  checkpoints: readonly string[],
  ship: Ship,
  map: SolarSystemMap,
  sharedBases: readonly string[],
  destroyedBases: GameState['destroyedBases'],
): string | null => {
  const nextBody = pickNextCheckpoint(player, checkpoints, map, ship.position);

  if (!nextBody) {
    return null;
  }

  const visitedBodies = new Set(player.visitedBodies ?? []);
  const nextCenter = map.bodies.find((body) => body.name === nextBody)?.center;
  const nextHasRefuelBase =
    nextBody === player.homeBody || sharedBases.includes(nextBody);

  if (!nextCenter || nextHasRefuelBase) {
    return nextBody;
  }

  const nextCheckpointCost = estimateMovementCostToHex(
    ship,
    nextCenter,
    map,
    destroyedBases,
    4,
  );
  const fuelForTrip = nextCheckpointCost.estimatedFuelCost;
  const continuationBase = findNearestRefuelBase(
    nextCenter,
    player.bases,
    sharedBases,
    map,
  );
  const continuationFuel =
    continuationBase == null
      ? Number.POSITIVE_INFINITY
      : estimateFuelForTravelDistance(
          hexDistance(nextCenter, continuationBase),
        );

  if (ship.fuel >= fuelForTrip + continuationFuel) {
    return nextBody;
  }

  const fuelBaseCandidates = checkpoints.filter(
    (body) =>
      !visitedBodies.has(body) &&
      body !== nextBody &&
      (body === player.homeBody || sharedBases.includes(body)),
  );

  if (fuelBaseCandidates.length === 0) {
    return nextBody;
  }

  const bestFuelCandidate = minBy(fuelBaseCandidates, (body) => {
    const center = map.bodies.find(
      (candidate) => candidate.name === body,
    )?.center;

    if (!center) {
      return Number.POSITIVE_INFINITY;
    }

    const directCost = estimateMovementCostToHex(
      ship,
      center,
      map,
      destroyedBases,
      4,
    );

    if (!directCost.reachableWithinFuel) {
      return Number.POSITIVE_INFINITY;
    }

    const remainingTourCost = estimateRemainingCheckpointTourCost(
      {
        ...player,
        visitedBodies: [...visitedBodies, body],
      },
      checkpoints,
      map,
      center,
    );

    return directCost.score + remainingTourCost * 40;
  });

  return bestFuelCandidate ?? nextBody;
};

const getPassengerEmergencyEscortOrders = (
  state: GameState,
  playerId: PlayerId,
  map: SolarSystemMap,
  targetHex: { q: number; r: number } | null,
  targetBody: string,
  escapeWins: boolean,
  enemyShips: Ship[],
  difficulty: AIDifficulty,
  enemyEscaping: boolean,
  enemyHasPassengerObjective: boolean,
  passengerContext: PassengerDoctrineContext,
  // The lookahead no longer consumes the outer match RNG — it uses a
  // difficulty-biased constant via `createLookaheadRng` instead (easy 0.4,
  // normal 0.42, hard 0.7). We accept the parameter for API parity with the
  // enclosing `aiAstrogation` signature, but intentionally don't pass it
  // into the simulation. Underscore-prefixed so lint flags any future
  // misuse.
  _rng: () => number,
): Map<string, AstrogationOrder> => {
  if (!passengerContext.isPassengerMission) {
    return new Map();
  }

  const passengerShipRoles = passengerContext.shipRoles;
  const primaryCarrier = passengerContext.primaryCarrier;

  if (primaryCarrier == null) {
    return new Map();
  }

  const primaryThreat =
    passengerContext.activeThreat ??
    minBy(getThreateningEnemies(enemyShips), (enemy) =>
      hexDistance(primaryCarrier.position, enemy.position),
    );

  if (
    primaryThreat == null ||
    hexDistance(primaryCarrier.position, primaryThreat.position) > 2
  ) {
    return new Map();
  }

  const escort = maxBy(
    state.ships.filter((ship) => {
      const role = passengerShipRoles.get(ship.id);

      return (
        ship.owner === playerId &&
        ship.id !== primaryCarrier.id &&
        ship.lifecycle !== 'destroyed' &&
        canAttack(ship) &&
        (role === 'escort' || role === 'screen')
      );
    }),
    (ship) =>
      getCombatStrength([ship]) * 10 -
      hexDistance(ship.position, primaryCarrier.position),
  );

  if (!escort) {
    return new Map();
  }

  // Difficulty-aware RNG bias for lookahead. The lookahead simulates one or
  // two future turns' ordnance/combat to score candidate orders; using the
  // outer match RNG would bake one particular dice sequence into the score
  // and make the AI's expected-value reasoning brittle. A constant mid-bias
  // (easy < normal < hard) keeps the lookahead stable and mirrors each
  // difficulty's risk posture — easy AI anticipates slightly unfavourable
  // rolls, hard AI slightly favourable.
  const lookaheadRng = createLookaheadRng(difficulty);

  const evaluateCandidateOutcome = (
    carrierOrder: AstrogationOrder,
    escortOrder: AstrogationOrder,
  ): number => {
    let simulated = structuredClone(state);
    const myOrders = simulated.ships
      .filter((ship) => ship.owner === playerId)
      .map((ship) => {
        if (ship.id === carrierOrder.shipId) {
          return carrierOrder;
        }

        if (ship.id === escortOrder.shipId) {
          return escortOrder;
        }

        return {
          shipId: ship.id,
          burn: null,
          overload: null,
        };
      });
    const firstResult = processAstrogation(
      simulated,
      playerId,
      myOrders,
      map,
      lookaheadRng,
    );

    if ('error' in firstResult) {
      return -Infinity;
    }
    simulated = firstResult.state;

    while (
      simulated.phase !== 'gameOver' &&
      simulated.turnNumber <= state.turnNumber + 1
    ) {
      if (
        simulated.phase === 'astrogation' &&
        simulated.activePlayer === playerId &&
        simulated.turnNumber > state.turnNumber
      ) {
        break;
      }

      const actor = simulated.activePlayer;

      if (simulated.phase === 'astrogation') {
        const orders = aiAstrogation(
          simulated,
          actor,
          map,
          difficulty,
          lookaheadRng,
        );
        const result = processAstrogation(
          simulated,
          actor,
          orders,
          map,
          lookaheadRng,
        );

        if ('error' in result) {
          return -Infinity;
        }
        simulated = result.state;
        continue;
      }

      if (simulated.phase === 'ordnance') {
        const launches = aiOrdnance(
          simulated,
          actor,
          map,
          difficulty,
          lookaheadRng,
        );
        const result =
          launches.length > 0
            ? processOrdnance(simulated, actor, launches, map, lookaheadRng)
            : skipOrdnance(simulated, actor, map, lookaheadRng);

        if ('error' in result) {
          return -Infinity;
        }
        simulated = result.state;
        continue;
      }

      if (simulated.phase === 'logistics') {
        const transfers = aiLogistics(simulated, actor, map, difficulty);
        const result =
          transfers.length > 0
            ? processLogistics(simulated, actor, transfers, map)
            : skipLogistics(simulated, actor, map);

        if ('error' in result) {
          return -Infinity;
        }
        simulated = result.state;
        continue;
      }

      if (simulated.phase === 'combat') {
        const preResult = beginCombatPhase(simulated, actor, map, lookaheadRng);

        if ('error' in preResult) {
          return -Infinity;
        }
        simulated = preResult.state;
        if (simulated.phase !== 'combat') {
          continue;
        }

        const attacks = aiCombat(simulated, actor, map, difficulty);
        const result =
          attacks.length > 0
            ? processCombat(simulated, actor, attacks, map, lookaheadRng)
            : skipCombat(simulated, actor, map, lookaheadRng);

        if ('error' in result) {
          return -Infinity;
        }
        simulated = result.state;
        continue;
      }

      break;
    }

    const simulatedCarrier = simulated.ships.find(
      (ship) => ship.id === primaryCarrier.id,
    );

    if (!simulatedCarrier) {
      return -Infinity;
    }

    if (
      (simulated.outcome !== null && simulated.outcome.winner !== playerId) ||
      simulatedCarrier.lifecycle === 'destroyed'
    ) {
      return -10_000;
    }

    if (simulatedCarrier.damage.disabledTurns > 0) {
      const disabledDrift = computeCourse(simulatedCarrier, null, map, {
        destroyedBases: simulated.destroyedBases,
      });

      if (disabledDrift.outcome === 'crash') {
        return -9_000;
      }
    }

    const distToTarget =
      targetHex == null ? 0 : hexDistance(simulatedCarrier.position, targetHex);

    return (
      (simulatedCarrier.passengersAboard ?? 0) * 5 -
      simulatedCarrier.damage.disabledTurns * 180 -
      distToTarget * 10 +
      (simulated.phase === 'gameOver' && simulated.outcome?.winner === playerId
        ? 5_000
        : 0)
    );
  };

  const cfg = resolveAIConfig(
    difficulty,
    state.scenarioRules?.aiConfigOverrides as
      | Parameters<typeof resolveAIConfig>[1]
      | undefined,
  );
  const carrierBurns = [0, 1, 2, 3, 4, 5] as const;
  const escortBurns = [null, 0, 1, 2, 3, 4, 5] as const;
  const combatEnabled = deriveCapabilities(state.scenarioRules).combatEnabled;
  const escortStats = SHIP_STATS[escort.type];
  const candidatePairs: Array<{
    carrierOrder: AstrogationOrder;
    escortOrder: AstrogationOrder;
    heuristicScore: number;
  }> = [];

  for (const carrierBurn of carrierBurns) {
    const carrierCourse = computeCourse(primaryCarrier, carrierBurn, map, {
      destroyedBases: state.destroyedBases,
    });

    if (carrierCourse.outcome === 'crash') {
      continue;
    }

    const projectedCarrier = projectShipAfterCourse(
      primaryCarrier,
      carrierCourse,
    );
    const disabledDriftCourse =
      carrierCourse.outcome === 'normal' &&
      carrierCourse.enteredGravityEffects.length > 0
        ? computeCourse(
            {
              ...primaryCarrier,
              position: carrierCourse.destination,
              velocity: carrierCourse.newVelocity,
              pendingGravityEffects: carrierCourse.enteredGravityEffects,
              damage: { ...primaryCarrier.damage, disabledTurns: 1 },
            },
            null,
            map,
            { destroyedBases: state.destroyedBases },
          )
        : null;
    const disabledDriftCrashPenalty =
      disabledDriftCourse?.outcome === 'crash' ? -1_400 : 0;
    const carrierBaseScore =
      scoreCourse({
        ship: primaryCarrier,
        course: carrierCourse,
        targetHex,
        targetBody,
        escapeWins,
        escapeEdge: state.scenarioRules.escapeEdge ?? 'any',
        enemyShips,
        cfg,
        map,
        isRace: false,
        enemyEscaping,
        enemyHasPassengerObjective,
        shipIndex: 0,
      }) +
      scorePassengerCarrierEvasion(primaryCarrier, carrierCourse, enemyShips) +
      disabledDriftCrashPenalty;

    for (const escortBurn of escortBurns) {
      const escortOverloads: readonly (number | null)[] =
        escortBurn != null &&
        difficulty !== 'easy' &&
        escortStats?.canOverload &&
        escort.fuel >= 2 &&
        !escort.overloadUsed &&
        combatEnabled
          ? [null, ...(UNIQUE_OVERLOAD_DIRECTIONS[escortBurn] ?? [])]
          : [null];

      for (const escortOverload of escortOverloads) {
        const escortCourse = computeCourse(escort, escortBurn, map, {
          ...(escortOverload != null ? { overload: escortOverload } : {}),
          destroyedBases: state.destroyedBases,
        });

        if (escortCourse.outcome === 'crash') {
          continue;
        }

        const spacing = hexDistance(
          carrierCourse.destination,
          escortCourse.destination,
        );
        const heuristicScore =
          carrierBaseScore +
          scoreCourse({
            ship: escort,
            course: escortCourse,
            targetHex: null,
            targetBody: '',
            escapeWins: false,
            escapeEdge: state.scenarioRules.escapeEdge ?? 'any',
            enemyShips,
            cfg,
            map,
            isRace: false,
            enemyEscaping,
            enemyHasPassengerObjective,
            shipIndex: 1,
          }) +
          scorePassengerEscortCourse(
            escort,
            escortCourse,
            projectedCarrier,
            enemyShips,
          ) +
          (spacing === 0 ? 220 : spacing === 1 ? 40 : -spacing * 30);

        candidatePairs.push({
          carrierOrder: {
            shipId: primaryCarrier.id,
            burn: carrierBurn,
            overload: null,
          },
          escortOrder: {
            shipId: escort.id,
            burn: escortBurn,
            overload: escortOverload,
          },
          heuristicScore,
        });
      }
    }
  }

  // Prune to top-K heuristic carrier×escort pairs before running the full
  // 2-turn lookahead simulation so worst-case turn latency stays bounded.
  const MAX_EMERGENCY_ESCORT_SIMULATIONS = 10;
  candidatePairs.sort((a, b) => b.heuristicScore - a.heuristicScore);
  const topPairs = candidatePairs.slice(0, MAX_EMERGENCY_ESCORT_SIMULATIONS);

  let bestScore = -Infinity;
  let bestCarrierOrder: AstrogationOrder | null = null;
  let bestEscortOrder: AstrogationOrder | null = null;

  for (const pair of topPairs) {
    const score =
      pair.heuristicScore +
      evaluateCandidateOutcome(pair.carrierOrder, pair.escortOrder);

    if (score > bestScore) {
      bestScore = score;
      bestCarrierOrder = pair.carrierOrder;
      bestEscortOrder = pair.escortOrder;
    }
  }

  if (bestCarrierOrder == null || bestEscortOrder == null) {
    return new Map();
  }

  return new Map([
    [bestCarrierOrder.shipId, bestCarrierOrder],
    [bestEscortOrder.shipId, bestEscortOrder],
  ]);
};

export const aiAstrogation = (
  state: GameState,
  playerId: PlayerId,
  map: SolarSystemMap,
  difficulty: AIDifficulty,
  // rng is required — no default. The AI's passenger-escort lookahead
  // simulates ordnance and combat internally, so the caller must supply
  // the same RNG used for the outer turn resolution so simulation stays
  // deterministic with production play and replay. Forgetting is a compile
  // error, which is the point: a production call that accidentally relied
  // on `Math.random` would silently desync from the authoritative engine.
  rng: () => number,
  tracePlan?: AstrogationPlanTraceCollector,
): AstrogationOrder[] => {
  const cfg = resolveAIConfig(
    difficulty,
    state.scenarioRules?.aiConfigOverrides as
      | Parameters<typeof resolveAIConfig>[1]
      | undefined,
  );
  const orders: AstrogationOrder[] = [];
  const { targetBody, escapeWins } = state.players[playerId];
  const player = state.players[playerId];
  const opponentId: PlayerId = playerId === 0 ? 1 : 0;
  const enemyEscaping = state.players[opponentId]?.escapeWins === true;
  const enemyHasTargetObjective = !!state.players[opponentId]?.targetBody;
  const enemyHasPassengerObjective =
    enemyHasTargetObjective &&
    state.ships.some(
      (ship) =>
        ship.owner === opponentId &&
        ship.lifecycle !== 'destroyed' &&
        (ship.passengersAboard ?? 0) > 0,
    );
  const defaultTargetHex: {
    q: number;
    r: number;
  } | null = targetBody
    ? (map.bodies.find((body) => body.name === targetBody)?.center ?? null)
    : null;
  const caps = deriveCapabilities(state.scenarioRules);
  const checkpoints = caps.isCheckpointRace ? caps.checkpointBodies : null;
  const enemyShips = state.ships.filter(
    (ship) => ship.owner !== playerId && ship.lifecycle !== 'destroyed',
  );
  const doctrine = buildAIDoctrineContext(state, playerId, map, enemyShips);
  const passengerEscortMission = doctrine.passenger.isPassengerMission;
  const myCombatShips = state.ships.filter(
    (ship) =>
      ship.owner === playerId &&
      ship.lifecycle !== 'destroyed' &&
      ship.baseStatus !== 'emplaced' &&
      canAttack(ship),
  );
  const enemyCombatShips = enemyShips.filter(canAttack);
  const enemyOrdnanceHazardHexes =
    difficulty !== 'easy'
      ? state.ordnance
          .filter(
            (ord) => ord.owner !== playerId && ord.lifecycle !== 'destroyed',
          )
          .map((ord) => ({
            type: ord.type,
            current: ord.position,
            next: hexAdd(ord.position, ord.velocity),
          }))
      : [];
  const ownBases = new Set(player.bases);
  const enemyBaseDefenseHexes =
    difficulty !== 'easy' &&
    caps.combatEnabled &&
    isPlanetaryDefenseEnabled(state)
      ? new Set(
          state.players[playerId === 0 ? 1 : 0].bases.filter(
            (key) => !ownBases.has(key) && !state.destroyedBases.includes(key),
          ),
        )
      : new Set<string>();
  const objectiveRaceOpponent =
    !caps.isCheckpointRace &&
    !caps.targetWinRequiresPassengers &&
    player.targetBody &&
    player.homeBody &&
    myCombatShips.length === 1 &&
    enemyCombatShips.length === 1
      ? enemyCombatShips[0]
      : null;
  const objectiveRaceOpponentTargetBody =
    objectiveRaceOpponent != null
      ? (state.players[objectiveRaceOpponent.owner]?.targetBody ?? '')
      : '';
  const homeDefenseThreat =
    !escapeWins && !passengerEscortMission
      ? getHomeDefenseThreat(state, playerId, map, enemyShips)
      : null;
  const homeDefenseHex =
    homeDefenseThreat != null
      ? (map.bodies.find((body) => body.name === player.homeBody)?.center ??
        null)
      : null;
  const primaryPassengerCarrier = doctrine.passenger.primaryCarrier;
  const turnShipRoles = doctrine.shipRoles;
  const raceRoleShipId = [...turnShipRoles.entries()].find(
    ([, role]) => role === 'race',
  )?.[0];
  const raceRoleShip =
    raceRoleShipId != null
      ? (state.ships.find((candidate) => candidate.id === raceRoleShipId) ??
        null)
      : null;
  const primaryPassengerThreatDist =
    doctrine.passenger.activeThreatDistance ?? Number.POSITIVE_INFINITY;
  const passengerTransferFormationOrders = getPassengerTransferFormationOrders(
    state,
    playerId,
    map,
    defaultTargetHex,
    targetBody,
    escapeWins,
    enemyShips,
    cfg,
    difficulty,
    !!checkpoints,
    enemyEscaping,
    enemyHasPassengerObjective,
  );
  const passengerEmergencyEscortOrders = getPassengerEmergencyEscortOrders(
    state,
    playerId,
    map,
    defaultTargetHex,
    targetBody,
    escapeWins,
    enemyShips,
    difficulty,
    enemyEscaping,
    enemyHasPassengerObjective,
    doctrine.passenger,
    rng,
  );
  let shipIdx = 0;

  for (const ship of state.ships) {
    if (ship.owner !== playerId) continue;
    if (ship.lifecycle === 'destroyed') continue;
    if (ship.baseStatus === 'emplaced') continue;

    if (ship.control === 'surrendered') {
      continue;
    }

    if (ship.damage.disabledTurns > 0) {
      orders.push({
        shipId: ship.id,
        burn: null,
        overload: null,
      });
      continue;
    }

    let tracedAstrogationPlan = false;
    const emergencyOrder = passengerEmergencyEscortOrders.get(ship.id);

    if (emergencyOrder) {
      traceAstrogationPlan(
        tracePlan,
        ship.id,
        buildSpecialAstrogationPlanDecision(emergencyOrder, 'emergencyEscort'),
      );
      orders.push(emergencyOrder);
      shipIdx++;
      continue;
    }

    const formationOrder = passengerTransferFormationOrders.get(ship.id);

    if (formationOrder) {
      traceAstrogationPlan(
        tracePlan,
        ship.id,
        buildSpecialAstrogationPlanDecision(
          formationOrder,
          'transferFormation',
        ),
      );
      orders.push(formationOrder);
      shipIdx++;
      continue;
    }

    const fuelSupportPlan = choosePassengerFuelSupportPlan(
      state,
      playerId,
      ship,
      orders,
      map,
      doctrine.passenger,
    );

    if (fuelSupportPlan) {
      traceAstrogationPlan(tracePlan, ship.id, fuelSupportPlan);
      const action = fuelSupportPlan.chosen.action;
      orders.push({
        shipId: action.shipId,
        burn: action.burn,
        overload: action.overload,
      });
      shipIdx++;
      continue;
    }

    let shipTargetHex = defaultTargetHex;
    let shipTargetBody = targetBody;
    let seekingFuel = false;
    const shipRole = turnShipRoles.get(ship.id);

    if (shipTargetBody) {
      shipTargetHex = resolvePreferredLandingTarget(
        shipTargetBody,
        ship.position,
        map,
      );
    }

    // Captured fugitive ships in escape scenarios fly back to the nearest
    // Enforcer base to land for a decisive Enforcer victory!
    if (
      caps.hiddenIdentityInspection &&
      ship.control === 'captured' &&
      player.bases.length > 0
    ) {
      const returnBase = findNearestBase(ship.position, player.bases, map);
      if (returnBase) {
        shipTargetHex = returnBase;
        shipTargetBody =
          map.hexes.get(hexKey(returnBase))?.base?.bodyName ?? '';
      }
    }

    const postCarrierLossTargetPlan = passengerEscortMission
      ? choosePassengerPostCarrierLossTargetPlan(
          state,
          playerId,
          ship,
          primaryPassengerCarrier,
          doctrine.passenger,
        )
      : null;

    if (postCarrierLossTargetPlan) {
      tracedAstrogationPlan =
        traceAstrogationPlan(tracePlan, ship.id, postCarrierLossTargetPlan) ||
        tracedAstrogationPlan;
      shipTargetHex = postCarrierLossTargetPlan.chosen.action.targetHex;
      shipTargetBody = postCarrierLossTargetPlan.chosen.action.targetBody;
    }

    const carrierEscortTargetPlan = passengerEscortMission
      ? choosePassengerCarrierEscortTargetPlan(
          state,
          playerId,
          ship,
          primaryPassengerCarrier,
          enemyShips,
          doctrine.passenger,
        )
      : null;

    if (carrierEscortTargetPlan) {
      tracedAstrogationPlan =
        traceAstrogationPlan(tracePlan, ship.id, carrierEscortTargetPlan) ||
        tracedAstrogationPlan;
      shipTargetHex = carrierEscortTargetPlan.chosen.action.targetHex;
      shipTargetBody = carrierEscortTargetPlan.chosen.action.targetBody;
    }

    if (checkpoints && player.visitedBodies) {
      const nextBody =
        pickFuelAwareCheckpointTarget(
          player,
          checkpoints,
          ship,
          map,
          caps.sharedBases,
          state.destroyedBases,
        ) ?? '';
      shipTargetBody = nextBody;
      shipTargetHex = nextBody
        ? resolvePreferredLandingTarget(nextBody, ship.position, map)
        : null;

      if (shipTargetHex && ship.lifecycle !== 'landed') {
        const distToTarget = hexDistance(ship.position, shipTargetHex);
        const speed = hexVecLength(ship.velocity);
        // Measure velocity moving away from target plus braking reserve for
        // speed >= 2. Treating speed 0 and speed 1 identically (0 reserve)
        // prevents burning from speed 0 to speed 1 toward the checkpoint from
        // inflating fuelForTrip and flipping seekingFuel on and off.
        const velAwayFromTarget = Math.max(
          0,
          hexDistance(hexAdd(ship.position, ship.velocity), shipTargetHex) -
            distToTarget,
        );
        const brakingReserve = speed >= 2 ? speed : 0;
        const fuelForTrip = estimateFuelForTravelDistance(
          distToTarget,
          Math.max(velAwayFromTarget, brakingReserve),
        );
        const targetHasRefuelBase =
          nextBody === player.homeBody || caps.sharedBases.includes(nextBody);
        if (targetHasRefuelBase && ship.fuel <= fuelForTrip + 2) {
          seekingFuel = true;
        }
        const continuationFuel =
          targetHasRefuelBase || shipTargetHex == null
            ? 0
            : (() => {
                const continuationBase = findNearestRefuelBase(
                  shipTargetHex,
                  player.bases,
                  caps.sharedBases,
                  map,
                );

                if (!continuationBase) {
                  return Number.POSITIVE_INFINITY;
                }

                return estimateFuelForTravelDistance(
                  hexDistance(shipTargetHex, continuationBase),
                );
              })();
        const standingBaseBody = map.hexes.get(hexKey(ship.position))?.base
          ?.bodyName;
        const standingOnRefuelBase =
          standingBaseBody != null &&
          (standingBaseBody === player.homeBody ||
            caps.sharedBases.includes(standingBaseBody));

        if (
          standingOnRefuelBase &&
          ship.fuel <= fuelForTrip + continuationFuel + 4
        ) {
          shipTargetBody = standingBaseBody;
          shipTargetHex = ship.position;
          seekingFuel = true;
        }

        if (ship.fuel < fuelForTrip + continuationFuel) {
          const refuelPlan = chooseReachableRefuelTargetPlan(
            state,
            ship,
            player.bases,
            caps.sharedBases,
            map,
            shipTargetHex,
            fuelForTrip,
            continuationFuel,
          );

          if (refuelPlan) {
            tracedAstrogationPlan =
              traceAstrogationPlan(tracePlan, ship.id, refuelPlan) ||
              tracedAstrogationPlan;
            shipTargetHex = refuelPlan.chosen.action.targetHex;
            shipTargetBody = refuelPlan.chosen.action.targetBody;
            seekingFuel = refuelPlan.chosen.action.seekingFuel;
          }
        }

        const orbitBody = detectOrbit(ship, map);
        const orbitCenter = orbitBody
          ? resolvePreferredLandingTarget(orbitBody, ship.position, map)
          : null;
        const orbitHasRefuelBase =
          orbitBody != null &&
          (orbitBody === player.homeBody ||
            caps.sharedBases.includes(orbitBody));

        if (
          orbitBody &&
          orbitCenter &&
          orbitHasRefuelBase &&
          ship.fuel <= fuelForTrip + continuationFuel + 1
        ) {
          shipTargetBody = orbitBody;
          shipTargetHex = orbitCenter;
          seekingFuel = true;
        }
      }
    }

    // Low-fuel refuel retreats in combat scenarios so warships don't fly dry
    // and drift off-map / stall. Skip ships that have unlimited fuel (Torch),
    // are landed, are carrying passengers, or are already close to winning on
    // their target body.
    if (
      !checkpoints &&
      !escapeWins &&
      !passengerEscortMission &&
      !seekingFuel &&
      ship.lifecycle !== 'landed' &&
      ship.control === 'own' &&
      !isUnlimited(ship.fuel) &&
      ship.fuel > 0 &&
      ship.fuel <= 5 &&
      player.bases.length > 0 &&
      (ship.passengersAboard ?? 0) === 0
    ) {
      const closeToObjectiveWin =
        shipTargetHex != null &&
        shipTargetBody !== '' &&
        hexDistance(ship.position, shipTargetHex) <= ship.fuel + 2;
      const inCloseCombat = enemyShips.some(
        (enemy) =>
          canAttack(enemy) && hexDistance(ship.position, enemy.position) <= 3,
      );
      if (!closeToObjectiveWin && (ship.fuel <= 3 || !inCloseCombat)) {
        const refuelPlan = chooseReachableRefuelTargetPlan(
          state,
          ship,
          player.bases,
          caps.sharedBases,
          map,
          shipTargetHex ?? ship.position,
          ship.fuel + 1,
          1,
        );
        if (refuelPlan) {
          tracedAstrogationPlan =
            traceAstrogationPlan(tracePlan, ship.id, refuelPlan) ||
            tracedAstrogationPlan;
          shipTargetHex = refuelPlan.chosen.action.targetHex;
          shipTargetBody = refuelPlan.chosen.action.targetBody;
          seekingFuel = refuelPlan.chosen.action.seekingFuel;
        }
      }
    }

    const allCheckpointsVisited = checkpoints
      ? checkpoints.every((body) => player.visitedBodies?.includes(body))
      : false;
    const needsLandingAtTarget =
      !checkpoints ||
      seekingFuel ||
      allCheckpointsVisited ||
      (shipTargetBody !== '' && !bodyHasGravity(shipTargetBody, map));

    let bestBurn: number | null = null;
    let bestOverload: number | null = null;
    let bestLand = false;
    let bestScore = -Infinity;
    let bestInterceptTiebreak = -Infinity;
    let bestFuelSpent = Number.POSITIVE_INFINITY;
    const stats = SHIP_STATS[ship.type];
    const canBurnFuel = ship.fuel > 0;
    const currentOrbitBody = detectOrbit(ship, map);
    const currentBaseBody = map.hexes.get(hexKey(ship.position))?.base
      ?.bodyName;
    const interceptingEnemy =
      (enemyEscaping ||
        enemyHasPassengerObjective ||
        enemyHasTargetObjective) &&
      !escapeWins &&
      shipTargetHex == null;
    const nearbyEnemy = enemyShips.some(
      (enemy) => hexDistance(ship.position, enemy.position) <= 4,
    );
    const objectiveDriveDiscipline =
      shipTargetHex != null && !passengerEscortMission && !checkpoints;
    const allowsCorrectiveBurnLookahead =
      !!checkpoints ||
      shipTargetHex != null ||
      passengerEscortMission ||
      interceptingEnemy ||
      escapeWins;
    const canOverload =
      difficulty !== 'easy' &&
      stats?.canOverload &&
      ship.fuel >= 2 &&
      !ship.overloadUsed &&
      deriveCapabilities(state.scenarioRules).combatEnabled &&
      (!objectiveDriveDiscipline || nearbyEnemy) &&
      !(
        passengerEscortMission &&
        primaryPassengerCarrier != null &&
        ship.id !== primaryPassengerCarrier.id &&
        canAttack(ship) &&
        (ship.passengersAboard ?? 0) === 0 &&
        primaryPassengerThreatDist > 5
      );
    type BurnOption = {
      burn: number | null;
      overload: number | null;
      land?: boolean;
      weakGravityChoices?: Record<HexKey, boolean>;
    };
    const directions = [0, 1, 2, 3, 4, 5] as const;
    const currentHex = map.hexes.get(hexKey(ship.position));
    const canBrakeToLandOnBase =
      ship.lifecycle !== 'landed' &&
      hexVecLength(ship.velocity) === 1 &&
      currentHex?.base != null &&
      currentHex.gravity?.bodyName === currentHex.base.bodyName;
    const inOrbit = detectOrbit(ship, map) !== null || canBrakeToLandOnBase;
    const options: BurnOption[] = [
      { burn: null, overload: null },
      ...(canBurnFuel
        ? directions.flatMap((direction) => [
            { burn: direction, overload: null },
            ...(canOverload
              ? (UNIQUE_OVERLOAD_DIRECTIONS[direction] ?? []).map(
                  (overload) => ({
                    burn: direction,
                    overload: overload as number | null,
                  }),
                )
              : []),
          ])
        : []),
      ...(canBurnFuel && shipTargetBody
        ? directions.map((direction) => ({
            burn: direction,
            overload: null,
            land: true,
          }))
        : []),
      // Add a single landing option when in orbit.
      // Burn direction is irrelevant for landing, so
      // one candidate suffices.
      ...(inOrbit ? [{ burn: 0, overload: null, land: true }] : []),
    ];
    let bestWeakGrav: Record<string, boolean> | undefined;
    // Max-survival fallback: if every burn triggers a future drift-crash
    // lookahead rejection, never default to coasting into an immediate crash —
    // pick the non-crashing option that survives the most turns.
    let fallbackBurn: number | null = null;
    let fallbackOverload: number | null = null;
    let fallbackSurvivalTurns = -1;
    let fallbackScore = -Infinity;
    const scalarCandidates: ScalarAstrogationCandidateInput[] = [];
    const inMapContinuationMemo = new Map<string, boolean>();
    const landingTurnsCache = new Map<string, number | null>();
    const getCachedLandingTurns = (
      candidateShip: Ship,
      candidateCourse: ReturnType<typeof computeCourse>,
      body: string,
      maxAdditionalTurns: number,
    ): number | null => {
      if (candidateCourse.outcome === 'landing') {
        return candidateCourse.landedAt === body ? 0 : null;
      }
      const projected = projectShipAfterCourse(candidateShip, candidateCourse);
      const cacheKey = `${compactShipMotionKey(projected)}|${body}|${maxAdditionalTurns}`;
      if (landingTurnsCache.has(cacheKey)) {
        return landingTurnsCache.get(cacheKey) ?? null;
      }
      // If we already solved depth 3 for this exact projected state, reuse it for depth 2.
      if (maxAdditionalTurns === 2) {
        const depth3Key = `${compactShipMotionKey(projected)}|${body}|3`;
        if (landingTurnsCache.has(depth3Key)) {
          const depth3 = landingTurnsCache.get(depth3Key) ?? null;
          const result = depth3 !== null && depth3 <= 2 ? depth3 : null;
          landingTurnsCache.set(cacheKey, result);
          return result;
        }
      }
      const result = estimateTurnsToTargetLanding(
        projected,
        body,
        map,
        state.destroyedBases,
        maxAdditionalTurns,
      );
      landingTurnsCache.set(cacheKey, result);
      return result;
    };
    const useObjectiveRaceLine =
      difficulty !== 'easy' &&
      objectiveRaceOpponent != null &&
      objectiveRaceOpponentTargetBody !== '' &&
      ship.id === myCombatShips[0]?.id &&
      shipTargetBody !== '' &&
      !seekingFuel;
    const objectiveRaceCurrentLandingTurns = useObjectiveRaceLine
      ? estimateTurnsToTargetLanding(
          ship,
          shipTargetBody,
          map,
          state.destroyedBases,
          3,
        )
      : null;
    const objectiveRaceEnemyLandingTurns =
      useObjectiveRaceLine && objectiveRaceOpponent != null
        ? estimateTurnsToTargetLanding(
            objectiveRaceOpponent,
            objectiveRaceOpponentTargetBody,
            map,
            state.destroyedBases,
            3,
          )
        : null;

    for (const opt of options) {
      const courseOpts = {
        ...(opt.overload !== null ? { overload: opt.overload } : {}),
        ...(opt.land ? { land: true } : {}),
        destroyedBases: state.destroyedBases,
      };
      const course = computeCourse(ship, opt.burn, map, courseOpts);

      if (course.outcome === 'crash') continue;
      if (opt.land && course.outcome !== 'landing') continue;

      let gravityRiskPenalty = 0;
      const fuelAfterCourse = ship.fuel - course.fuelSpent;

      if (course.outcome !== 'landing') {
        const simShip = projectShipAfterCourse(ship, course);
        const driftCourse = computeCourse(simShip, null, map, {
          destroyedBases: state.destroyedBases,
        });

        if (driftCourse.outcome === 'crash') {
          let survivalTurns = 1;
          let canSurvive = false;

          if (allowsCorrectiveBurnLookahead && fuelAfterCourse > 0) {
            for (let d2 = 0; d2 < 6; d2++) {
              const escapeResult = computeCourse(simShip, d2, map, {
                destroyedBases: state.destroyedBases,
              });

              if (escapeResult.outcome === 'crash') continue;
              survivalTurns = Math.max(survivalTurns, 2);

              if (escapeResult.outcome !== 'landing' && fuelAfterCourse > 1) {
                const sim2 = projectShipAfterCourse(simShip, escapeResult);
                const drift2 = computeCourse(sim2, null, map, {
                  destroyedBases: state.destroyedBases,
                });

                if (drift2.outcome === 'crash') {
                  let canSurvive2 = false;
                  for (let d3 = 0; d3 < 6; d3++) {
                    const esc2 = computeCourse(sim2, d3, map, {
                      destroyedBases: state.destroyedBases,
                    });

                    if (esc2.outcome !== 'crash') {
                      canSurvive2 = true;
                      break;
                    }
                  }

                  if (!canSurvive2) continue;
                }
              }
              survivalTurns = 3;
              canSurvive = true;
              break;
            }
          }

          if (!canSurvive) {
            const candidateFallbackScore = scoreCourse({
              ship,
              course,
              targetHex: shipTargetHex,
              targetBody: shipTargetBody,
              escapeWins,
              escapeEdge: caps.escapeEdge,
              enemyShips,
              cfg,
              map,
              isRace: !!checkpoints,
              needsLanding: needsLandingAtTarget,
              enemyEscaping,
              enemyHasPassengerObjective,
              enemyHasTargetObjective,
              hiddenIdentityInspection: caps.hiddenIdentityInspection,
              shipIndex: shipIdx,
            });
            if (
              survivalTurns > fallbackSurvivalTurns ||
              (survivalTurns === fallbackSurvivalTurns &&
                candidateFallbackScore > fallbackScore)
            ) {
              fallbackSurvivalTurns = survivalTurns;
              fallbackScore = candidateFallbackScore;
              fallbackBurn = opt.burn;
              fallbackOverload = opt.overload;
            }
            continue;
          }
          gravityRiskPenalty = interceptingEnemy ? 0 : cfg.gravityRiskPenalty;
        }
      }

      let score =
        scoreCourse({
          ship,
          course,
          targetHex: shipTargetHex,
          targetBody: shipTargetBody,
          escapeWins,
          escapeEdge: caps.escapeEdge,
          enemyShips,
          cfg,
          map,
          isRace: !!checkpoints,
          needsLanding: needsLandingAtTarget,
          enemyEscaping,
          enemyHasPassengerObjective,
          enemyHasTargetObjective,
          hiddenIdentityInspection: caps.hiddenIdentityInspection,
          shipIndex: shipIdx,
        }) + gravityRiskPenalty;

      if (
        homeDefenseThreat != null &&
        homeDefenseHex != null &&
        canAttack(ship)
      ) {
        score += scoreObjectiveHomeDefenseCourse(
          ship,
          course,
          homeDefenseThreat,
          homeDefenseHex,
        );
      }

      if (
        currentOrbitBody &&
        shipTargetBody &&
        currentOrbitBody === shipTargetBody &&
        course.outcome !== 'landing'
      ) {
        score -= cfg.navImminentLandingBonus * 2;
      }

      if (
        seekingFuel &&
        currentOrbitBody &&
        (currentOrbitBody === player.homeBody ||
          caps.sharedBases.includes(currentOrbitBody)) &&
        course.outcome !== 'landing'
      ) {
        score -= cfg.fuelSeekLandingBonus;
      }

      if (
        seekingFuel &&
        currentBaseBody &&
        (currentBaseBody === player.homeBody ||
          caps.sharedBases.includes(currentBaseBody))
      ) {
        const distFromCurrentBase = hexDistance(
          course.destination,
          ship.position,
        );

        score -= distFromCurrentBase * 180;
        score -= hexVecLength(course.newVelocity) * 60;

        if (
          course.outcome === 'landing' &&
          course.landedAt === currentBaseBody
        ) {
          score += cfg.fuelSeekLandingBonus;
        }
      }

      let comparisonCourse = course;

      if (passengerEscortMission) {
        score += scorePassengerCarrierEvasion(ship, course, enemyShips);
        if (shipRole === 'escort' || shipRole === 'screen') {
          score += scorePassengerEscortCourse(
            ship,
            course,
            primaryPassengerCarrier,
            enemyShips,
          );
        }
      } else if (shipRole === 'race' && !checkpoints) {
        score += scoreRaceRoleCourse(
          ship,
          course,
          shipTargetHex,
          shipTargetBody,
          enemyShips,
          cfg,
        );
      } else {
        score += scoreRaceEscortRoleCourse(
          ship,
          course,
          raceRoleShip,
          enemyShips,
          shipRole,
        );
      }

      if (seekingFuel && course.outcome === 'landing') {
        score += cfg.fuelSeekLandingBonus;
      }

      if (seekingFuel && shipTargetHex != null) {
        const currentDist = hexDistance(ship.position, shipTargetHex);
        const newDist = hexDistance(course.destination, shipTargetHex);
        const currentSpeed = hexVecLength(ship.velocity);
        const newSpeed = hexVecLength(course.newVelocity);
        // Treat speed 0 and speed 1 identically in fuel-margin delta so
        // braking from speed 1 to speed 0 never outscores moving toward the
        // refuel base at speed 1 (breaks speed-0 <-> speed-1 oscillation).
        const currentFuelMargin =
          ship.fuel -
          estimateFuelForTravelDistance(
            currentDist,
            currentSpeed >= 2 ? currentSpeed : 0,
          );
        const newFuelMargin =
          fuelAfterCourse -
          estimateFuelForTravelDistance(newDist, newSpeed >= 2 ? newSpeed : 0);

        score += (newFuelMargin - currentFuelMargin) * 70;
        score += (currentDist - newDist) * 45;

        if (
          fuelAfterCourse <= 1 &&
          course.outcome !== 'landing' &&
          !(currentSpeed === 0 && opt.burn !== null && fuelAfterCourse === 1)
        ) {
          score -= 420;
        }

        // Break stationary stalls off-base (e.g. sitting at (-7, 4) with v=0
        // outside Venus (-7, 5) where every direct burn costs fuel without
        // reducing distance or entering orbit).
        if (
          currentSpeed === 0 &&
          ship.lifecycle !== 'landed' &&
          currentDist > 0 &&
          opt.burn === null
        ) {
          score -= 220;
        }

        if (newDist <= 2 && course.outcome !== 'landing') {
          if (newSpeed > 1) {
            score -= (newSpeed - 1) * 110;
          } else if (newDist === 0 && newSpeed <= 1) {
            // Only reward entering the refuel base hex when the ship will
            // actually be landable next turn (stationary or in orbit), never
            // when diving radially into the planet's gravity well.
            const canLandNextTurn =
              newSpeed === 0 ||
              detectOrbit(projectShipAfterCourse(ship, course), map) != null;
            if (canLandNextTurn) {
              score += cfg.navImminentLandingBonus;
            }
          }
        }
      }

      if (
        checkpoints &&
        !seekingFuel &&
        shipTargetHex != null &&
        ship.lifecycle !== 'landed' &&
        course.outcome !== 'landing'
      ) {
        const currentDist = hexDistance(ship.position, shipTargetHex);
        const newDist = hexDistance(course.destination, shipTargetHex);
        const currentSpeed = hexVecLength(ship.velocity);
        const newSpeed = hexVecLength(course.newVelocity);

        if (currentSpeed === 0 && currentDist <= 3) {
          score += (currentDist - newDist) * cfg.navTargetLandingBonus * 0.25;

          if (opt.burn === null) {
            score -= cfg.navStayLandedPenalty * cfg.multiplier * 10;
          }
        }

        if (currentDist <= 2 && newDist < currentDist && newSpeed <= 1) {
          score += cfg.navImminentLandingBonus * cfg.multiplier;
        }
      }

      if (checkpoints && !escapeWins && !seekingFuel) {
        score += scoreBoundedMapContinuation(
          ship,
          course,
          map,
          state.destroyedBases,
          cfg,
          inMapContinuationMemo,
        );
        score += scoreCheckpointRammingAvoidance(course, enemyShips, cfg);
      }

      if (
        passengerEscortMission &&
        !seekingFuel &&
        primaryPassengerCarrier != null &&
        ship.id === primaryPassengerCarrier.id &&
        (ship.passengersAboard ?? 0) > 0
      ) {
        score += scoreBoundedMapContinuation(
          ship,
          course,
          map,
          state.destroyedBases,
          cfg,
          inMapContinuationMemo,
        );
      }

      const needsObjectiveRaceNextTurns =
        useObjectiveRaceLine &&
        (opt.overload !== null ||
          objectiveRaceCurrentLandingTurns !== null ||
          objectiveRaceEnemyLandingTurns !== null ||
          course.outcome === 'landing');
      const objectiveRaceDepth =
        objectiveRaceCurrentLandingTurns === null &&
        objectiveRaceEnemyLandingTurns === null
          ? 2
          : 3;
      const objectiveRaceNextLandingTurns = needsObjectiveRaceNextTurns
        ? getCachedLandingTurns(
            ship,
            course,
            shipTargetBody,
            objectiveRaceDepth,
          )
        : null;

      if (
        difficulty !== 'easy' &&
        shipTargetBody &&
        !checkpoints &&
        !passengerEscortMission &&
        !seekingFuel &&
        shipTargetHex != null &&
        hexDistance(ship.position, shipTargetHex) <= 6
      ) {
        const lookaheadTurns = needsObjectiveRaceNextTurns
          ? objectiveRaceNextLandingTurns !== null &&
            objectiveRaceNextLandingTurns <= 2
            ? objectiveRaceNextLandingTurns
            : null
          : getCachedLandingTurns(ship, course, shipTargetBody, 2);
        score += scoreTargetLandingLookahead(lookaheadTurns, cfg);
      }

      if (needsObjectiveRaceNextTurns) {
        score += scoreObjectiveRaceLine(
          objectiveRaceCurrentLandingTurns,
          objectiveRaceNextLandingTurns,
          objectiveRaceEnemyLandingTurns,
          cfg,
        );
      }

      if (
        shipTargetBody &&
        course.outcome === 'landing' &&
        course.landedAt !== shipTargetBody &&
        !seekingFuel
      ) {
        score -= cfg.navTargetLandingBonus;
      }

      if (checkpoints && player.visitedBodies) {
        const destinationHex = map.hexes.get(hexKey(course.destination));
        const destinationBodyName =
          destinationHex?.base?.bodyName ?? destinationHex?.gravity?.bodyName;

        if (
          destinationBodyName &&
          destinationBodyName !== shipTargetBody &&
          player.visitedBodies.includes(destinationBodyName)
        ) {
          score -= cfg.navTargetLandingBonus;

          if (course.outcome === 'landing') {
            score -= cfg.navTargetLandingBonus;
          }
        }
      }

      if (
        course.outcome === 'normal' &&
        hexVecLength(course.newVelocity) === 0 &&
        canBurnFuel &&
        !seekingFuel &&
        enemyCombatShips.length > 0
      ) {
        // A stationary combat ship is an easy ram target and cannot evade if
        // disabled. Penalise the resolved result, not just a no-burn coast,
        // because gravity can cancel an otherwise active-looking order.
        score -= cfg.combatStayLandedPenalty * cfg.multiplier;
      }

      if (opt.burn === null) {
        if (!interceptingEnemy) {
          // Coast bonus / penalty. The legacy unconditional bonus
          // (combined with the fuel-spent tie-break at line ~1465)
          // produces fleet-scale fuel stalls: a stationary fueled ship
          // ties any productive burn on raw score, then wins the
          // tie-break by spending zero fuel. To break that, reward
          // coast only when it's actually correct (fuel tight, drift
          // closes the gap, or there's nothing to chase) and *penalise*
          // it when there's a real target or live enemies and the
          // coast doesn't progress. Penalty magnitude exceeds the
          // legacy +0.5 drift bonus and the navigation tie threshold so
          // a productive burn wins the choice deterministically.
          const fuelTight = ship.fuel <= 4 || seekingFuel;
          const driftClosesDistance =
            shipTargetHex != null &&
            hexDistance(course.destination, shipTargetHex) <
              hexDistance(ship.position, shipTargetHex);
          const hasPursuitTargets =
            passengerEscortMission && primaryPassengerCarrier == null
              ? enemyShips.length > 0
              : enemyCombatShips.length > 0 ||
                (shipTargetHex == null && enemyShips.length > 0);
          const nothingToDo = shipTargetHex == null && !hasPursuitTargets;
          const stationary =
            hexVecLength(ship.velocity) === 0 &&
            hexVecLength(course.newVelocity) === 0;

          if (fuelTight || driftClosesDistance || nothingToDo) {
            score += cfg.fuelDriftBonus;
          } else if (stationary && canBurnFuel) {
            // Penalty has to clear the fuel-spent tie-break (~0) plus
            // any spurious closing/positioning ties; the legacy
            // scoreNavigation stay-landed penalty doesn't apply here
            // because fleetAction-style ships have no targetHex.
            score -= 10 * cfg.multiplier;
          }
        }
      } else if (opt.overload !== null) {
        const overloadPenalty =
          cfg.fuelOverloadPenalty +
          (shipTargetHex != null ? (checkpoints ? 8 : 4) : 0) +
          (passengerEscortMission ? 2 : 0);
        score -= overloadPenalty * cfg.multiplier;
      }

      let bestLocalWG: Record<string, boolean> | undefined;

      if (
        difficulty !== 'easy' &&
        course.enteredGravityEffects.some(
          (effect) => effect.strength === 'weak',
        )
      ) {
        const weakHexes = course.enteredGravityEffects.filter(
          (effect) => effect.strength === 'weak',
        );

        for (const weakGravity of weakHexes) {
          const weakGravityChoices: Record<string, boolean> = {
            [hexKey(weakGravity.hex)]: true,
          };
          const altCourse = computeCourse(ship, opt.burn, map, {
            ...courseOpts,
            weakGravityChoices,
          });

          if (altCourse.outcome === 'crash') continue;

          if (altCourse.outcome !== 'landing') {
            const simShip2 = projectShipAfterCourse(ship, altCourse);
            const nextAlt = computeCourse(simShip2, null, map, {
              destroyedBases: state.destroyedBases,
            });

            if (nextAlt.outcome === 'crash') continue;
          }

          const altScore = scoreCourse({
            ship,
            course: altCourse,
            targetHex: shipTargetHex,
            targetBody: shipTargetBody,
            escapeWins,
            escapeEdge: caps.escapeEdge,
            enemyShips,
            cfg,
            map,
            isRace: !!checkpoints,
            needsLanding: needsLandingAtTarget,
            enemyEscaping,
            enemyHasPassengerObjective,
            enemyHasTargetObjective,
            hiddenIdentityInspection: caps.hiddenIdentityInspection,
            shipIndex: shipIdx,
          });
          const altDefenseScore =
            homeDefenseThreat != null &&
            homeDefenseHex != null &&
            canAttack(ship)
              ? scoreObjectiveHomeDefenseCourse(
                  ship,
                  altCourse,
                  homeDefenseThreat,
                  homeDefenseHex,
                )
              : 0;
          const altLandingLookaheadScore =
            shipTargetBody &&
            !checkpoints &&
            !passengerEscortMission &&
            !seekingFuel &&
            shipTargetHex != null &&
            hexDistance(ship.position, shipTargetHex) <= 6
              ? scoreTargetLandingLookahead(
                  getCachedLandingTurns(ship, altCourse, shipTargetBody, 2),
                  cfg,
                )
              : 0;

          if (altScore + altDefenseScore + altLandingLookaheadScore > score) {
            score = altScore + altDefenseScore + altLandingLookaheadScore;
            bestLocalWG = weakGravityChoices;
            comparisonCourse = altCourse;
          }
        }
      }

      const interceptPreference = interceptingEnemy
        ? getInterceptContinuationPreference(
            ship,
            comparisonCourse,
            enemyShips,
            shipIdx,
            cfg,
            map,
            state.destroyedBases,
          )
        : { bonus: 0, tiebreak: -Infinity };

      score += interceptPreference.bonus;

      // Dodge incoming enemy torpedoes, nukes, and mines on Hard (and lightly
      // on Normal). Easy ignores ordnance trajectories.
      if (enemyOrdnanceHazardHexes.length > 0 && course.outcome !== 'landing') {
        const dodgeScale = difficulty === 'hard' ? 1.0 : 0.35;
        for (const hazard of enemyOrdnanceHazardHexes) {
          const basePenalty = hazard.type === 'nuke' ? 420 : 280;
          const destHitCurrent = hexDistance(
            course.destination,
            hazard.current,
          );
          const destHitNext = hexDistance(course.destination, hazard.next);
          if (destHitNext === 0 || destHitCurrent === 0) {
            score -= basePenalty * dodgeScale;
          } else if (
            hazard.type === 'nuke' &&
            (destHitNext === 1 || destHitCurrent === 1)
          ) {
            score -= basePenalty * 0.55 * dodgeScale;
          } else if (
            course.path.some(
              (hex) =>
                hexDistance(hex, hazard.current) === 0 ||
                hexDistance(hex, hazard.next) === 0,
            )
          ) {
            score -= basePenalty * 0.75 * dodgeScale;
          }
        }
      }

      // Prefer non-base hexes over ending a turn non-landed on an active enemy
      // planetary base hex (BASE_FIRE_RANGE = 0, automatic 2:1 base defense
      // fire), especially when drifting would crash into the planet if disabled.
      // Keep the penalty mild enough that fleets never stall outside a base.
      if (
        enemyBaseDefenseHexes.size > 0 &&
        course.outcome !== 'landing' &&
        enemyBaseDefenseHexes.has(hexKey(course.destination)) &&
        !SHIP_STATS[ship.type]?.operatesWhileDisabled
      ) {
        const baseScale = difficulty === 'hard' ? 1.0 : 0.35;
        const simAfter = projectShipAfterCourse(ship, course);
        const driftAfter = computeCourse(simAfter, null, map, {
          destroyedBases: state.destroyedBases,
        });
        score -= (driftAfter.outcome === 'crash' ? 280 : 90) * baseScale;
      }
      const interceptTiebreak = interceptPreference.tiebreak;
      scalarCandidates.push({
        type: 'astrogationOrder',
        shipId: ship.id,
        burn: opt.burn,
        overload: opt.overload,
        land: opt.land ?? false,
        score,
        fuelSpent: comparisonCourse.fuelSpent,
      });

      if (
        score > bestScore + 1e-9 ||
        (Math.abs(score - bestScore) <= 1e-9 &&
          (interceptTiebreak > bestInterceptTiebreak + 1e-9 ||
            (Math.abs(interceptTiebreak - bestInterceptTiebreak) <= 1e-9 &&
              comparisonCourse.fuelSpent < bestFuelSpent)))
      ) {
        bestScore = score;
        bestBurn = opt.burn;
        bestOverload = opt.overload;
        bestLand = opt.land ?? false;
        bestWeakGrav = bestLocalWG;
        bestInterceptTiebreak = interceptTiebreak;
        bestFuelSpent = comparisonCourse.fuelSpent;
      }
    }

    if (bestScore === -Infinity && fallbackSurvivalTurns >= 1) {
      bestBurn = fallbackBurn;
      bestOverload = fallbackOverload;
    }

    const allowEasyRandomBurn =
      cfg.easyRandomBurnProbability > 0 && state.turnNumber > 1;

    if (
      allowEasyRandomBurn &&
      rng() < cfg.easyRandomBurnProbability &&
      canBurnFuel
    ) {
      // Pick a suboptimal safe course (already verified non-crashing with
      // 1-turn drift survival) instead of a blind random direction into
      // planets or Sol.
      const safeNonOverload = scalarCandidates
        .filter((c) => c.overload === null && !c.land)
        .sort((a, b) => b.score - a.score);
      const suboptimalSafe = safeNonOverload.slice(1);
      if (suboptimalSafe.length > 0) {
        const pick = suboptimalSafe[Math.floor(rng() * suboptimalSafe.length)];
        bestBurn = pick.burn;
        bestOverload = null;
        bestLand = false;
      }
    }

    const passengerDeliveryApproach =
      passengerEscortMission && bestBurn === null && !bestLand && canBurnFuel
        ? choosePassengerDeliveryApproachPlan(
            state,
            ship,
            primaryPassengerCarrier,
            shipTargetHex,
            map,
          )
        : null;

    if (passengerDeliveryApproach) {
      tracedAstrogationPlan =
        traceAstrogationPlan(tracePlan, ship.id, passengerDeliveryApproach) ||
        tracedAstrogationPlan;
      bestBurn = passengerDeliveryApproach.chosen.action.burn;
      bestOverload = passengerDeliveryApproach.chosen.action.overload;
      bestWeakGrav = undefined;
    }

    const passengerEscortFormation =
      passengerEscortMission &&
      (shipRole === 'escort' || shipRole === 'screen') &&
      bestBurn === null &&
      !bestLand &&
      canBurnFuel
        ? choosePassengerEscortFormationPlan(
            state,
            ship,
            primaryPassengerCarrier,
            enemyShips,
            map,
          )
        : null;

    if (passengerEscortFormation) {
      tracedAstrogationPlan =
        traceAstrogationPlan(tracePlan, ship.id, passengerEscortFormation) ||
        tracedAstrogationPlan;
      bestBurn = passengerEscortFormation.chosen.action.burn;
      bestOverload = passengerEscortFormation.chosen.action.overload;
      bestWeakGrav = undefined;
    }

    if (
      checkpoints &&
      ship.lifecycle === 'active' &&
      hexVecLength(ship.velocity) === 0 &&
      canBurnFuel &&
      bestBurn === null &&
      !bestLand &&
      shipTargetHex != null
    ) {
      const plan = planShortHorizonMovementToHex(
        ship,
        shipTargetHex,
        map,
        state.destroyedBases,
      );

      if (plan?.firstBurn !== null && plan?.firstBurn !== undefined) {
        // Verify the short-horizon burn survives 1-turn lookahead (either
        // coasting or a corrective burn next turn avoids crashing) so we
        // never plunge radially into a planet surface like Venus or Sol.
        const plannedCourse = computeCourse(ship, plan.firstBurn, map, {
          destroyedBases: state.destroyedBases,
        });
        let plannedSafe = plannedCourse.outcome !== 'crash';
        if (plannedSafe && plannedCourse.outcome !== 'landing') {
          const nextSim = projectShipAfterCourse(ship, plannedCourse);
          const nextDrift = computeCourse(nextSim, null, map, {
            destroyedBases: state.destroyedBases,
          });
          if (nextDrift.outcome === 'crash') {
            plannedSafe =
              nextSim.fuel > 0 &&
              directions.some(
                (d2) =>
                  computeCourse(nextSim, d2, map, {
                    destroyedBases: state.destroyedBases,
                  }).outcome !== 'crash',
              );
          }
        }
        if (plannedSafe) {
          bestBurn = plan.firstBurn;
          bestOverload = null;
          bestWeakGrav = undefined;
        } else {
          // Fall back to the highest-scoring non-null burn already verified
          // by the main lookahead loop.
          const bestSafeMove = scalarCandidates
            .filter((c) => c.burn !== null && c.overload === null && !c.land)
            .sort((a, b) => b.score - a.score)[0];
          if (bestSafeMove) {
            bestBurn = bestSafeMove.burn;
            bestOverload = null;
            bestWeakGrav = undefined;
          }
        }
      }
    }

    if (
      !checkpoints &&
      (!passengerEscortMission || primaryPassengerCarrier == null) &&
      !escapeWins &&
      shipTargetHex == null &&
      ship.lifecycle === 'active' &&
      hexVecLength(ship.velocity) === 0 &&
      canBurnFuel &&
      bestBurn === null &&
      !bestLand
    ) {
      const postCarrierLossPursuit = choosePostCarrierLossPursuitPlan(
        state,
        ship,
        map,
        enemyShips,
      );
      const pursuitTargets = postCarrierLossPursuit
        ? []
        : passengerEscortMission && primaryPassengerCarrier == null
          ? enemyShips
          : enemyCombatShips.length > 0
            ? enemyCombatShips
            : enemyShips;
      const nearestCombatEnemy = minBy(pursuitTargets, (enemy) =>
        hexDistance(ship.position, enemy.position),
      );
      const passengerCarrierIntercept =
        nearestCombatEnemy != null &&
        (nearestCombatEnemy.passengersAboard ?? 0) > 0
          ? choosePassengerCarrierInterceptPlan(
              state,
              ship,
              nearestCombatEnemy,
              map,
            )
          : null;

      if (postCarrierLossPursuit) {
        tracedAstrogationPlan =
          traceAstrogationPlan(tracePlan, ship.id, postCarrierLossPursuit) ||
          tracedAstrogationPlan;
        bestBurn = postCarrierLossPursuit.chosen.action.burn;
        bestOverload = postCarrierLossPursuit.chosen.action.overload;
        bestWeakGrav = undefined;
      } else if (passengerCarrierIntercept) {
        tracedAstrogationPlan =
          traceAstrogationPlan(tracePlan, ship.id, passengerCarrierIntercept) ||
          tracedAstrogationPlan;
        bestBurn = passengerCarrierIntercept.chosen.action.burn;
        bestOverload = passengerCarrierIntercept.chosen.action.overload;
        bestWeakGrav = undefined;
      } else if (
        nearestCombatEnemy != null &&
        hexDistance(ship.position, nearestCombatEnemy.position) > 2
      ) {
        const interceptHex = hexAdd(
          nearestCombatEnemy.position,
          nearestCombatEnemy.velocity,
        );
        const selected = selectCorrectiveInterceptBurn(
          ship,
          interceptHex,
          map,
          state.destroyedBases,
          true,
        );
        if (selected) {
          bestBurn = selected.direction;
          bestOverload = null;
          bestWeakGrav = undefined;
        }
      }
    }

    if (!tracedAstrogationPlan) {
      traceAstrogationPlan(
        tracePlan,
        ship.id,
        buildScalarAstrogationPlanDecision(
          ship,
          bestBurn,
          bestOverload,
          bestLand,
          scalarCandidates,
          checkpoints,
          passengerEscortMission,
          shipRole,
        ),
      );
    }

    orders.push({
      shipId: ship.id,
      burn: bestBurn,
      overload: bestOverload,
      weakGravityChoices: bestWeakGrav ?? undefined,
      land: bestLand || undefined,
    });
    shipIdx++;
  }

  return orders;
};
