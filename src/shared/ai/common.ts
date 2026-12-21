import { canAttack } from '../combat';
import {
  HEX_DIRECTIONS,
  type HexKey,
  hexAdd,
  hexDistance,
  hexVecLength,
  parseHexKey,
} from '../hex';
import { bodyHasGravity, findBaseHexes } from '../map-data';
import { computeCourse } from '../movement';
import { deriveCapabilities } from '../scenario-capabilities';
import type {
  CourseResult,
  GameState,
  PlayerId,
  Ship,
  SolarSystemMap,
} from '../types';
import { minBy } from '../util';
import type { AIDifficultyConfig } from './config';

export const findDirectionToward = (
  from: {
    q: number;
    r: number;
  },
  to: {
    q: number;
    r: number;
  },
): number => {
  const { dir } = HEX_DIRECTIONS.reduce(
    (best, dirVec, d) => {
      const dist = hexDistance(hexAdd(from, dirVec), to);
      return dist < best.dist ? { dir: d, dist } : best;
    },
    { dir: 0, dist: Infinity },
  );

  return dir;
};

export const findNearestBase = (
  shipPos: {
    q: number;
    r: number;
  },
  playerBases: HexKey[],
  _map: SolarSystemMap,
): {
  q: number;
  r: number;
} | null => {
  const nearest = minBy(playerBases, (baseKey) =>
    hexDistance(shipPos, parseHexKey(baseKey)),
  );

  return nearest ? parseHexKey(nearest) : null;
};

export const findNearestRefuelBase = (
  shipPos: {
    q: number;
    r: number;
  },
  playerBases: HexKey[],
  sharedBaseBodies: readonly string[],
  map: SolarSystemMap,
): {
  q: number;
  r: number;
} | null => {
  const candidateBases = [
    ...playerBases.map((baseKey) => parseHexKey(baseKey)),
    ...sharedBaseBodies.flatMap((bodyName) => findBaseHexes(map, bodyName)),
  ];
  const nearest = minBy(candidateBases, (base) => hexDistance(shipPos, base));

  return nearest ?? null;
};

// `findNearestRefuelBase` picks by raw hex distance, which lies when the
// ship has momentum carrying it away from the "closest" base — the picker
// commits to a target the ship physically cannot reach in a few turns
// without burning more fuel than it owns. This variant runs the bounded
// short-horizon planner (which threads through `computeCourse`, so it
// honours velocity and gravity) against each candidate and returns the
// closest base that has an actual reachable plan within the fuel the ship
// already has. Returns null when no candidate is reachable; callers can
// fall back to `findNearestRefuelBase` to keep moving rather than stall.
export const compactShipMotionKey = (ship: Ship): string => {
  let gdq = 0;
  let gdr = 0;
  const effects = ship.pendingGravityEffects;

  if (effects) {
    for (let i = 0; i < effects.length; i++) {
      const effect = effects[i];
      if (!effect.ignored) {
        const dir = HEX_DIRECTIONS[effect.direction];
        gdq += dir.dq;
        gdr += dir.dr;
      }
    }
  }

  return `${ship.position.q},${ship.position.r},${ship.velocity.dq},${ship.velocity.dr},${ship.fuel},${ship.lifecycle === 'landed' ? 1 : 0},${gdq},${gdr}`;
};

export const findReachableRefuelBase = (
  ship: Ship,
  playerBases: HexKey[],
  sharedBaseBodies: readonly string[],
  map: SolarSystemMap,
  destroyedBases: GameState['destroyedBases'],
  maxTurns = 3,
): {
  q: number;
  r: number;
} | null => {
  const candidateBases = [
    ...playerBases.map((baseKey) => parseHexKey(baseKey)),
    ...sharedBaseBodies.flatMap((bodyName) => findBaseHexes(map, bodyName)),
  ];
  if (candidateBases.length === 0) return null;

  // Deduplicate and sort by hex distance so ties favour geometrically closer bases.
  const seenBases = new Set<string>();
  const ordered: Array<{ q: number; r: number; initialDist: number }> = [];
  for (const base of candidateBases) {
    const baseKey = `${base.q},${base.r}`;
    if (seenBases.has(baseKey)) continue;
    seenBases.add(baseKey);
    ordered.push({
      q: base.q,
      r: base.r,
      initialDist: hexDistance(ship.position, base),
    });
  }
  ordered.sort((a, b) => a.initialDist - b.initialDist);

  const bestPerBase: Array<{
    cost: number;
    finalDistance: number;
    fuelSpent: number;
  } | null> = ordered.map(() => null);

  // Single multi-target BFS: the reachable course tree depends only on the ship,
  // not on which base we evaluate, collapsing up to 25 per-base BFS calls into 1.
  const directions = [null, 0, 1, 2, 3, 4, 5] as const;
  const queue: Array<{
    ship: Ship;
    turns: number;
    fuelSpent: number;
  }> = [{ ship, turns: 0, fuelSpent: 0 }];
  let head = 0;
  const seen = new Set<string>();

  while (head < queue.length) {
    const current = queue[head++];
    if (current.turns >= maxTurns) continue;

    for (const burn of directions) {
      if (burn !== null && current.ship.fuel <= 0) continue;

      const course = computeCourse(current.ship, burn, map, {
        destroyedBases,
      });

      if (course.outcome === 'crash') continue;

      const projectedShip = projectShipAfterCourse(current.ship, course);
      const turns = current.turns + 1;
      const fuelSpent = current.fuelSpent + course.fuelSpent;
      const speed =
        Math.abs(course.newVelocity.dq) + Math.abs(course.newVelocity.dr);

      if (fuelSpent <= ship.fuel) {
        for (let i = 0; i < ordered.length; i++) {
          const base = ordered[i];
          const finalDistance = hexDistance(course.destination, base);
          if (finalDistance >= base.initialDist) continue;
          const cost = finalDistance * 100 + turns * 8 + speed * 4 + fuelSpent;
          const prev = bestPerBase[i];
          if (prev === null || cost < prev.cost) {
            bestPerBase[i] = { cost, finalDistance, fuelSpent };
          }
        }
      }

      if (turns < maxTurns) {
        const key = compactShipMotionKey(projectedShip);
        if (!seen.has(key)) {
          seen.add(key);
          queue.push({ ship: projectedShip, turns, fuelSpent });
        }
      }
    }
  }

  let bestIdx = -1;
  let bestFinalDist = Number.POSITIVE_INFINITY;
  let bestFuelSpent = Number.POSITIVE_INFINITY;

  for (let i = 0; i < ordered.length; i++) {
    const plan = bestPerBase[i];
    if (plan === null) continue;
    if (
      bestIdx === -1 ||
      plan.finalDistance < bestFinalDist ||
      (plan.finalDistance === bestFinalDist && plan.fuelSpent < bestFuelSpent)
    ) {
      bestIdx = i;
      bestFinalDist = plan.finalDistance;
      bestFuelSpent = plan.fuelSpent;
    }
  }

  return bestIdx === -1
    ? null
    : { q: ordered[bestIdx].q, r: ordered[bestIdx].r };
};

export const estimateFuelForTravelDistance = (
  distance: number,
  currentSpeed = 0,
): number => Math.ceil((distance * 2) / 3) + currentSpeed + 1;

export interface ShortHorizonMovementPlan {
  firstBurn: number | null;
  turns: number;
  finalDistance: number;
  finalSpeed: number;
  fuelSpent: number;
}

export interface MovementCostToHex {
  firstBurn: number | null;
  planned: boolean;
  turns: number;
  finalDistance: number;
  finalSpeed: number;
  fuelSpent: number;
  estimatedFuelCost: number;
  score: number;
  reachableWithinFuel: boolean;
}

export const planShortHorizonMovementToHex = (
  ship: Ship,
  targetHex: { q: number; r: number },
  map: SolarSystemMap,
  destroyedBases: GameState['destroyedBases'],
  maxTurns = 3,
): ShortHorizonMovementPlan | null => {
  const initialDistance = hexDistance(ship.position, targetHex);
  const directions = [null, 0, 1, 2, 3, 4, 5] as const;
  const queue: Array<{
    ship: Ship;
    firstBurn: number | null;
    turns: number;
    fuelSpent: number;
  }> = [{ ship, firstBurn: null, turns: 0, fuelSpent: 0 }];
  let head = 0;
  const seen = new Set<string>([compactShipMotionKey(ship)]);
  let bestPlan: ShortHorizonMovementPlan | null = null;
  let bestCost = Number.POSITIVE_INFINITY;

  while (head < queue.length) {
    const current = queue[head++];
    if (current.turns >= maxTurns) continue;

    for (const burn of directions) {
      if (burn !== null && current.ship.fuel <= 0) continue;

      const course = computeCourse(current.ship, burn, map, {
        destroyedBases,
      });

      if (course.outcome === 'crash') continue;

      const projectedShip = projectShipAfterCourse(current.ship, course);
      const turns = current.turns + 1;
      const firstBurn = current.turns === 0 ? burn : current.firstBurn;
      const fuelSpent = current.fuelSpent + course.fuelSpent;
      const finalDistance = hexDistance(course.destination, targetHex);
      const speed =
        Math.abs(course.newVelocity.dq) + Math.abs(course.newVelocity.dr);
      const cost = finalDistance * 100 + turns * 8 + speed * 4 + fuelSpent;

      if (finalDistance < initialDistance && cost < bestCost) {
        bestCost = cost;
        bestPlan = {
          firstBurn,
          turns,
          finalDistance,
          finalSpeed: speed,
          fuelSpent,
        };
      }

      if (turns < maxTurns) {
        const key = compactShipMotionKey(projectedShip);
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push({
          ship: projectedShip,
          firstBurn,
          turns,
          fuelSpent,
        });
      }
    }
  }

  return bestPlan;
};

export const estimateMovementCostToHex = (
  ship: Ship,
  targetHex: { q: number; r: number },
  map: SolarSystemMap,
  destroyedBases: GameState['destroyedBases'],
  maxTurns = 4,
): MovementCostToHex => {
  const directDistance = hexDistance(ship.position, targetHex);
  const directSpeed = hexVecLength(ship.velocity);
  const heuristicFuelCost = estimateFuelForTravelDistance(
    directDistance,
    directSpeed,
  );
  const fallback: MovementCostToHex = {
    firstBurn: null,
    planned: false,
    turns: Math.max(
      1,
      Math.ceil(directDistance / Math.max(1, directSpeed + 1)),
    ),
    finalDistance: directDistance,
    finalSpeed: directSpeed,
    fuelSpent: 0,
    estimatedFuelCost: heuristicFuelCost,
    score: directDistance * 85 + directSpeed * 16 + heuristicFuelCost * 45,
    reachableWithinFuel: heuristicFuelCost <= ship.fuel,
  };
  const plan = planShortHorizonMovementToHex(
    ship,
    targetHex,
    map,
    destroyedBases,
    maxTurns,
  );

  if (plan == null) {
    return fallback;
  }

  const remainingFuelCost =
    plan.finalDistance === 0 && plan.finalSpeed === 0
      ? 0
      : estimateFuelForTravelDistance(plan.finalDistance, plan.finalSpeed);
  const estimatedFuelCost = plan.fuelSpent + remainingFuelCost;

  return {
    firstBurn: plan.firstBurn,
    planned: true,
    turns: plan.turns,
    finalDistance: plan.finalDistance,
    finalSpeed: plan.finalSpeed,
    fuelSpent: plan.fuelSpent,
    estimatedFuelCost,
    score:
      plan.turns * 35 +
      plan.finalDistance * 85 +
      plan.finalSpeed * 16 +
      estimatedFuelCost * 45,
    reachableWithinFuel: estimatedFuelCost <= ship.fuel,
  };
};

const GRAND_TOUR_CHECKPOINT_SET = new Set([
  'Sol',
  'Mercury',
  'Venus',
  'Terra',
  'Mars',
]);

const GRAND_TOUR_ROUTE_BY_HOME: Record<string, readonly string[]> = {
  Terra: ['Mercury', 'Sol', 'Venus', 'Mars', 'Terra'],
  Mars: ['Venus', 'Sol', 'Mercury', 'Terra', 'Mars'],
};

const resolveGrandTourRoute = (
  player: {
    homeBody: string;
  },
  checkpoints: readonly string[],
): readonly string[] | null => {
  if (
    checkpoints.length !== GRAND_TOUR_CHECKPOINT_SET.size ||
    checkpoints.some((body) => !GRAND_TOUR_CHECKPOINT_SET.has(body))
  ) {
    return null;
  }

  return GRAND_TOUR_ROUTE_BY_HOME[player.homeBody] ?? null;
};

export const pickNextCheckpoint = (
  player: {
    visitedBodies?: string[];
    homeBody: string;
  },
  checkpoints: readonly string[],
  map: SolarSystemMap,
  shipPos?: {
    q: number;
    r: number;
  },
): string | null => {
  const visited = new Set(player.visitedBodies ?? []);
  const unvisited = checkpoints.filter((body) => !visited.has(body));
  const scriptedGrandTourRoute = resolveGrandTourRoute(player, checkpoints);

  if (unvisited.length === 0) return player.homeBody;
  if (scriptedGrandTourRoute) {
    const nextWaypoint = scriptedGrandTourRoute.find(
      (body) => !visited.has(body),
    );
    if (nextWaypoint) {
      return nextWaypoint;
    }
    return player.homeBody;
  }

  if (!shipPos) return unvisited[0];

  const bodyCenters = new Map(
    map.bodies.map((body) => [body.name, body.center] as const),
  );
  const homeCenter = bodyCenters.get(player.homeBody);
  const routeBodies = unvisited.filter((body) => bodyCenters.has(body));

  const getRemainingTourCost = createRemainingTourCostEstimator(
    routeBodies,
    bodyCenters,
    homeCenter,
  );

  if (!homeCenter || routeBodies.length === 0) {
    return unvisited.reduce((best, name) => {
      const body = bodyCenters.get(name);
      const bestBody = bodyCenters.get(best);

      if (!body) return best;

      return hexDistance(shipPos, body) <
        hexDistance(shipPos, bestBody ?? shipPos)
        ? name
        : best;
    }, unvisited[0]);
  }

  let bestBody = routeBodies[0];
  let bestCost = Number.POSITIVE_INFINITY;
  let bestDirectDist = Number.POSITIVE_INFINITY;
  const fullMask = (1 << routeBodies.length) - 1;

  for (let i = 0; i < routeBodies.length; i++) {
    const nextBody = routeBodies[i];
    const nextCenter = bodyCenters.get(nextBody);

    if (!nextCenter) {
      continue;
    }

    const directDist = hexDistance(shipPos, nextCenter);
    const totalCost =
      directDist + getRemainingTourCost(nextBody, fullMask ^ (1 << i));

    if (
      totalCost < bestCost ||
      (totalCost === bestCost && directDist < bestDirectDist)
    ) {
      bestBody = nextBody;
      bestCost = totalCost;
      bestDirectDist = directDist;
    }
  }

  return bestBody;
};

const createRemainingTourCostEstimator = (
  routeBodies: readonly string[],
  bodyCenters: ReadonlyMap<string, { q: number; r: number }>,
  homeCenter: { q: number; r: number } | undefined,
): ((fromBody: string, remainingMask: number) => number) => {
  const memo = new Map<string, number>();
  const getRemainingTourCost = (
    fromBody: string,
    remainingMask: number,
  ): number => {
    const cacheKey = `${fromBody}|${remainingMask}`;
    const cached = memo.get(cacheKey);

    if (cached != null) {
      return cached;
    }

    const fromCenter = bodyCenters.get(fromBody);

    if (!fromCenter || !homeCenter) {
      return Number.POSITIVE_INFINITY;
    }

    if (remainingMask === 0) {
      const finalLeg = hexDistance(fromCenter, homeCenter);

      memo.set(cacheKey, finalLeg);
      return finalLeg;
    }

    let bestCost = Number.POSITIVE_INFINITY;

    for (let i = 0; i < routeBodies.length; i++) {
      if ((remainingMask & (1 << i)) === 0) {
        continue;
      }

      const nextBody = routeBodies[i];
      const nextCenter = bodyCenters.get(nextBody);

      if (!nextCenter) {
        continue;
      }

      const candidateCost =
        hexDistance(fromCenter, nextCenter) +
        getRemainingTourCost(nextBody, remainingMask ^ (1 << i));

      if (candidateCost < bestCost) {
        bestCost = candidateCost;
      }
    }

    memo.set(cacheKey, bestCost);
    return bestCost;
  };

  return getRemainingTourCost;
};

export const estimateRemainingCheckpointTourCost = (
  player: {
    visitedBodies?: string[];
    homeBody: string;
  },
  checkpoints: readonly string[],
  map: SolarSystemMap,
  shipPos?: {
    q: number;
    r: number;
  },
): number => {
  if (!shipPos) {
    return Number.POSITIVE_INFINITY;
  }

  const visited = new Set(player.visitedBodies ?? []);
  const unvisited = checkpoints.filter((body) => !visited.has(body));
  const bodyCenters = new Map(
    map.bodies.map((body) => [body.name, body.center] as const),
  );
  const homeCenter = bodyCenters.get(player.homeBody);

  if (!homeCenter) {
    return Number.POSITIVE_INFINITY;
  }

  if (unvisited.length === 0) {
    return hexDistance(shipPos, homeCenter);
  }

  const routeBodies = unvisited.filter((body) => bodyCenters.has(body));

  if (routeBodies.length === 0) {
    return Number.POSITIVE_INFINITY;
  }

  const getRemainingTourCost = createRemainingTourCostEstimator(
    routeBodies,
    bodyCenters,
    homeCenter,
  );
  const fullMask = (1 << routeBodies.length) - 1;
  let bestCost = Number.POSITIVE_INFINITY;

  for (let i = 0; i < routeBodies.length; i++) {
    const nextBody = routeBodies[i];
    const nextCenter = bodyCenters.get(nextBody);

    if (!nextCenter) {
      continue;
    }

    const candidateCost =
      hexDistance(shipPos, nextCenter) +
      getRemainingTourCost(nextBody, fullMask ^ (1 << i));

    if (candidateCost < bestCost) {
      bestCost = candidateCost;
    }
  }

  return bestCost;
};

export const projectShipAfterCourse = (
  ship: Ship,
  course: CourseResult,
): Ship => ({
  ...ship,
  position: course.destination,
  velocity: course.newVelocity,
  fuel: Math.max(0, ship.fuel - course.fuelSpent),
  pendingGravityEffects: course.enteredGravityEffects,
  lifecycle: course.outcome === 'landing' ? 'landed' : 'active',
});

export const estimateTurnsToTargetLanding = (
  ship: Ship,
  targetBody: string,
  map: SolarSystemMap,
  destroyedBases: HexKey[],
  maxAdditionalTurns = 2,
): number | null => {
  if (!targetBody) {
    return null;
  }

  const targetBases = findBaseHexes(map, targetBody);
  const targetCenter =
    map.bodies.find((body) => body.name === targetBody)?.center ?? null;
  const targetHexes =
    targetBases.length > 0 ? targetBases : targetCenter ? [targetCenter] : [];
  if (targetHexes.length === 0) {
    return null;
  }

  const minDistToTargetHex = (pos: { q: number; r: number }): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < targetHexes.length; i++) {
      const dist = hexDistance(pos, targetHexes[i]);
      if (dist < best) best = dist;
    }
    return best;
  };

  const targetHasGravity = bodyHasGravity(targetBody, map);
  const directions = [null, 0, 1, 2, 3, 4, 5] as const;
  const queue: Array<{ ship: Ship; turns: number }> = [{ ship, turns: 0 }];
  let head = 0;
  const seen = new Set<string>([compactShipMotionKey(ship)]);

  while (head < queue.length) {
    const current = queue[head++];

    if (current.turns >= maxAdditionalTurns) {
      continue;
    }

    const remainingTurns = maxAdditionalTurns - current.turns;
    const distToTarget = minDistToTargetHex(current.ship.position);
    let pendingGravCount = 0;
    const pendingEffects = current.ship.pendingGravityEffects;
    if (pendingEffects) {
      for (let i = 0; i < pendingEffects.length; i++) {
        if (!pendingEffects[i].ignored) pendingGravCount++;
      }
    }
    const currentSpeed = hexVecLength(current.ship.velocity);

    // Exact reachability pruning:
    // - On a gravity body, landing requires starting within 2 hexes of a base
    //   (orbit/braking landing). Thus at remainingTurns === 1, dist > 2 cannot land;
    //   at remainingTurns === 2, the ship must be able to reach dist <= 2 in 1 move;
    //   at remainingTurns === 3, bound the 2-move reach including burn + gravity.
    // - On a gravity-free body (Ceres), normal landing can reach dist <= speed + 1 + grav.
    if (targetHasGravity) {
      if (remainingTurns === 1 && distToTarget > 2) {
        continue;
      }
      const maxStep1 = currentSpeed + 1 + pendingGravCount;
      if (remainingTurns === 2 && distToTarget > maxStep1 + 2) {
        continue;
      }
      if (
        remainingTurns === 3 &&
        distToTarget > maxStep1 + (maxStep1 + 3) + 2
      ) {
        continue;
      }
    } else if (
      remainingTurns === 1 &&
      distToTarget > currentSpeed + 1 + pendingGravCount + 1
    ) {
      continue;
    }

    const canAttemptLand =
      current.ship.lifecycle === 'active' &&
      current.ship.fuel > 0 &&
      current.ship.damage.disabledTurns === 0 &&
      distToTarget <= 2;
    const nextTurns = current.turns + 1;

    // On a gravity body at remainingTurns === 1, landing requires dist <= 2.
    // If the ship is already landed it can't hop directly to another base;
    // otherwise try land=true first (and skip land=false unless stationary on
    // base or braking on gravity hex, which checkLanding also accepts).
    if (
      remainingTurns === 1 &&
      targetHasGravity &&
      current.ship.lifecycle === 'landed'
    ) {
      continue;
    }

    for (const burn of directions) {
      if (burn !== null && current.ship.fuel <= 0) {
        continue;
      }

      const landOptions =
        remainingTurns === 1 && targetHasGravity && canAttemptLand
          ? ([true, false] as const)
          : canAttemptLand
            ? ([false, true] as const)
            : ([false] as const);

      for (const land of landOptions) {
        const nextCourse = computeCourse(current.ship, burn, map, {
          land,
          destroyedBases,
        });

        if (nextCourse.outcome === 'crash') {
          continue;
        }

        if (
          nextCourse.outcome === 'landing' &&
          nextCourse.landedAt === targetBody
        ) {
          return nextTurns;
        }

        if (nextTurns < maxAdditionalTurns) {
          const projected = projectShipAfterCourse(current.ship, nextCourse);
          const key = compactShipMotionKey(projected);
          if (!seen.has(key)) {
            seen.add(key);
            queue.push({
              ship: projected,
              turns: nextTurns,
            });
          }
        }
      }
    }
  }

  return null;
};

const isSingleShipObjectiveDuel = (state: GameState): boolean => {
  const caps = deriveCapabilities(state.scenarioRules);
  if (caps.isCheckpointRace || caps.targetWinRequiresPassengers) {
    return false;
  }

  return state.players.every((player, playerId) => {
    if (!player.targetBody || !player.homeBody) {
      return false;
    }

    const activeCombatShips = state.ships.filter(
      (ship) =>
        ship.owner === playerId &&
        ship.lifecycle !== 'destroyed' &&
        ship.baseStatus !== 'emplaced' &&
        canAttack(ship),
    );

    return activeCombatShips.length === 1;
  });
};

export const getHomeDefenseThreat = (
  state: GameState,
  playerId: PlayerId,
  map: SolarSystemMap,
  enemyShips: Ship[],
): Ship | null => {
  const HOME_DEFENSE_EMERGENCY_RANGE = 4;
  const HOME_DEFENSE_MIN_OBJECTIVE_ADVANTAGE = 5;

  if (!isSingleShipObjectiveDuel(state)) {
    return null;
  }

  const player = state.players[playerId];
  const homeHex = map.bodies.find(
    (body) => body.name === player.homeBody,
  )?.center;
  const targetHex = map.bodies.find(
    (body) => body.name === player.targetBody,
  )?.center;

  if (!homeHex || !targetHex) {
    return null;
  }

  const myCombatShips = state.ships.filter(
    (ship) =>
      ship.owner === playerId &&
      ship.lifecycle !== 'destroyed' &&
      ship.baseStatus !== 'emplaced' &&
      canAttack(ship),
  );
  const enemyCombatShips = enemyShips.filter(canAttack);

  if (myCombatShips.length === 0 || enemyCombatShips.length === 0) {
    return null;
  }

  const myBestObjectiveDistance = Math.min(
    ...myCombatShips.map((ship) =>
      hexDistance(hexAdd(ship.position, ship.velocity), targetHex),
    ),
  );
  const threat = minBy(enemyCombatShips, (enemy) =>
    hexDistance(hexAdd(enemy.position, enemy.velocity), homeHex),
  );

  if (!threat) {
    return null;
  }

  const threatDistance = hexDistance(
    hexAdd(threat.position, threat.velocity),
    homeHex,
  );

  return threatDistance <= HOME_DEFENSE_EMERGENCY_RANGE &&
    threatDistance + HOME_DEFENSE_MIN_OBJECTIVE_ADVANTAGE <
      myBestObjectiveDistance
    ? threat
    : null;
};

export const scoreObjectiveHomeDefenseCourse = (
  ship: Ship,
  course: CourseResult,
  threat: Ship,
  homeHex: { q: number; r: number },
): number => {
  const predictedThreat = hexAdd(threat.position, threat.velocity);
  const currentInterceptDistance = hexDistance(
    hexAdd(ship.position, ship.velocity),
    predictedThreat,
  );
  const nextInterceptDistance = hexDistance(
    hexAdd(course.destination, course.newVelocity),
    predictedThreat,
  );
  const threatToHomeDistance = hexDistance(predictedThreat, homeHex);
  let score = (currentInterceptDistance - nextInterceptDistance) * 18;

  if (threatToHomeDistance <= 10) {
    score += Math.max(0, 8 - nextInterceptDistance) * 8;
  }

  return score;
};

const getInterceptFocusTargets = (enemyShips: Ship[]): Ship[] => {
  const revealedFugitives = enemyShips.filter(
    (enemy) => enemy.identity?.revealed && enemy.identity.hasFugitives,
  );

  return revealedFugitives.length > 0 ? revealedFugitives : enemyShips;
};

export const getInterceptContinuationPreference = (
  ship: Ship,
  course: CourseResult,
  enemyShips: Ship[],
  shipIndex: number,
  cfg: AIDifficultyConfig,
  map: SolarSystemMap,
  destroyedBases: GameState['destroyedBases'],
): { bonus: number; tiebreak: number } => {
  if (enemyShips.length === 0) {
    return { bonus: 0, tiebreak: -Infinity };
  }

  const focusTargets = getInterceptFocusTargets(enemyShips);
  const assignedTarget =
    cfg.distributeInterceptTargets && focusTargets.length > 1
      ? focusTargets[shipIndex % focusTargets.length]
      : (minBy(focusTargets, (enemy) =>
          hexDistance(course.destination, enemy.position),
        ) ?? focusTargets[0]);

  if (!assignedTarget) {
    return { bonus: 0, tiebreak: -Infinity };
  }

  const predictedTargetPosition = hexAdd(
    assignedTarget.position,
    assignedTarget.velocity,
  );
  const targetVelocity = {
    q: assignedTarget.velocity.dq,
    r: assignedTarget.velocity.dr,
  };
  const simulatedShip = projectShipAfterCourse(ship, course);
  const currentDistance = hexDistance(
    course.destination,
    predictedTargetPosition,
  );
  const currentVelocityDelta = hexDistance(
    {
      q: course.newVelocity.dq,
      r: course.newVelocity.dr,
    },
    targetVelocity,
  );
  let bestFutureDistance = currentDistance;
  let bestVelocityDelta = currentVelocityDelta;

  for (const burn of [null, 0, 1, 2, 3, 4, 5] as const) {
    const followUp = computeCourse(simulatedShip, burn, map, {
      destroyedBases,
    });

    if (followUp.outcome === 'crash') {
      continue;
    }

    const futureDistance = hexDistance(
      followUp.destination,
      predictedTargetPosition,
    );
    const velocityDelta = hexDistance(
      {
        q: followUp.newVelocity.dq,
        r: followUp.newVelocity.dr,
      },
      targetVelocity,
    );

    if (
      futureDistance < bestFutureDistance ||
      (futureDistance === bestFutureDistance &&
        velocityDelta < bestVelocityDelta)
    ) {
      bestFutureDistance = futureDistance;
      bestVelocityDelta = velocityDelta;
    }
  }

  return {
    bonus:
      (currentDistance - bestFutureDistance) * 4 +
      (currentVelocityDelta - bestVelocityDelta),
    tiebreak: -bestFutureDistance * 20 - bestVelocityDelta,
  };
};

// Choose a single non-crashing corrective burn toward `interceptHex` for a
// stationary or off-line ship: prefers the short-horizon planner's first burn
// (or direct heading), falling back to the closest non-crashing 1-turn burn.
export const selectCorrectiveInterceptBurn = (
  ship: Ship,
  interceptHex: { q: number; r: number },
  map: SolarSystemMap,
  destroyedBases: HexKey[],
  useProjectedFallback = false,
): { direction: number; course: CourseResult } | null => {
  const plan = planShortHorizonMovementToHex(
    ship,
    interceptHex,
    map,
    destroyedBases,
  );
  const correctiveBurn =
    plan?.firstBurn ?? findDirectionToward(ship.position, interceptHex);
  const correctiveCourse = computeCourse(ship, correctiveBurn, map, {
    destroyedBases,
  });

  if (correctiveCourse.outcome !== 'crash') {
    return { direction: correctiveBurn, course: correctiveCourse };
  }

  const measure = (
    pos: { q: number; r: number },
    vel: { dq: number; dr: number },
  ) =>
    useProjectedFallback
      ? Math.min(
          hexDistance(pos, interceptHex),
          hexDistance(hexAdd(pos, vel), interceptHex),
        )
      : hexDistance(pos, interceptHex);

  const currentBest = measure(ship.position, ship.velocity);

  return (
    minBy(
      ([0, 1, 2, 3, 4, 5] as const)
        .map((direction) => ({
          direction,
          course: computeCourse(ship, direction, map, { destroyedBases }),
        }))
        .filter(
          ({ course }) =>
            course.outcome !== 'crash' &&
            measure(course.destination, course.newVelocity) < currentBest,
        ),
      ({ course }) => measure(course.destination, course.newVelocity),
    ) ?? null
  );
};
