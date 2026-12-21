// Decomposed AI scoring strategies for course
// evaluation. Each function scores one concern
// independently — the combiner adds them.

import { must } from '../assert';
import { canAttack, getCombatStrength } from '../combat';
import { hexAdd, hexDistance, hexVecLength } from '../hex';
import { applyPendingGravityEffects } from '../movement';
import type { CourseResult, Ship, SolarSystemMap } from '../types';
import { minBy } from '../util';
import type { AIDifficultyConfig } from './config';

const ESCAPE_MARGIN = 4;

// Distinct West / Center-West / East lateral corridors for multi-ship northern
// escape (avoids stacking all 3 Pilgrim transports on one hex and routes cleanly
// around Jupiter's gravity well centered at q = -1, r = -18).
const ESCAPE_NORTH_LANE_Q: readonly number[] = [-9, -5, 5];

const getEscapeDistance = (
  pos: { q: number; r: number },
  bounds: SolarSystemMap['bounds'],
  escapeEdge: 'any' | 'north',
): number => {
  if (escapeEdge === 'north') {
    return pos.r - (bounds.minR - ESCAPE_MARGIN);
  }

  return Math.min(
    pos.q - (bounds.minQ - ESCAPE_MARGIN),
    bounds.maxQ + ESCAPE_MARGIN - pos.q,
    pos.r - (bounds.minR - ESCAPE_MARGIN),
    bounds.maxR + ESCAPE_MARGIN - pos.r,
  );
};

// --- Individual scoring strategies ---

// Push escape ships toward the scenario's actual escape edge, routing around
// large gravity wells (Jupiter/Sol) and fanning out across 3 lateral lanes.
export const scoreEscape = (
  ship: Ship,
  course: CourseResult,
  cfg: AIDifficultyConfig,
  map?: SolarSystemMap,
  escapeEdge: 'any' | 'north' = 'any',
  shipIndex = 0,
  enemyShips: readonly Ship[] = [],
): number => {
  const mult = cfg.multiplier;
  let score = 0;

  if (map) {
    const currentEscapeDist = getEscapeDistance(
      ship.position,
      map.bounds,
      escapeEdge,
    );
    const newEscapeDist = getEscapeDistance(
      course.destination,
      map.bounds,
      escapeEdge,
    );
    const driftEscapeDist = getEscapeDistance(
      hexAdd(course.destination, course.newVelocity),
      map.bounds,
      escapeEdge,
    );

    score +=
      (currentEscapeDist - newEscapeDist) * cfg.escapeDistWeight * mult * 4;
    score +=
      (newEscapeDist - driftEscapeDist) * cfg.escapeSpeedWeight * mult * 3;

    if (escapeEdge === 'north' && course.newVelocity.dr > 0) {
      score -= course.newVelocity.dr * cfg.escapeSpeedWeight * mult * 4;
    }

    // Explicit large-body (Jupiter / Sol) gravity-well avoidance so escaping
    // ships curve around Jupiter instead of plunging into its gravity rings.
    if (course.outcome !== 'crash') {
      const nextPos = applyPendingGravityEffects(
        hexAdd(course.destination, course.newVelocity),
        course.enteredGravityEffects,
      );
      for (const body of map.bodies) {
        if (body.surfaceRadius < 2) continue;
        const safeRing = body.surfaceRadius + 2;
        const destDist = hexDistance(course.destination, body.center);
        const nextDist = hexDistance(nextPos, body.center);
        if (destDist <= safeRing) {
          score -= (safeRing + 1 - destDist) * 140 * mult;
        }
        if (nextDist <= safeRing) {
          score -= (safeRing + 1 - nextDist) * 180 * mult;
        }
      }
    }

    // Deterministic West / Center / East lane bias while south of Jupiter so
    // the 3 Pilgrim transports fan out instead of stacking on one hex.
    if (escapeEdge === 'north' && ship.position.r > -20) {
      const targetLaneQ =
        ESCAPE_NORTH_LANE_Q[shipIndex % ESCAPE_NORTH_LANE_Q.length];
      const currentLaneDist = Math.abs(ship.position.q - targetLaneQ);
      const nextLaneDist = Math.abs(course.destination.q - targetLaneQ);
      const driftLaneDist = Math.abs(
        course.destination.q + course.newVelocity.dq - targetLaneQ,
      );
      score += (currentLaneDist - nextLaneDist) * 26 * mult;
      score += (nextLaneDist - driftLaneDist) * 14 * mult;
    }

    // Avoid flying right onto armed Enforcers when a safer escape burn exists.
    for (const enemy of enemyShips) {
      if (!canAttack(enemy)) continue;
      const dist = hexDistance(course.destination, enemy.position);
      if (dist <= 2) {
        score -= (3 - dist) * 35 * mult;
      }
    }
  } else {
    const distFromCenter = hexDistance(course.destination, { q: 0, r: 0 });
    score += distFromCenter * cfg.escapeDistWeight * mult;
    const speed = hexVecLength(course.newVelocity);
    score += speed * cfg.escapeSpeedWeight * mult;
  }

  // Never stay landed when trying to escape
  if (
    ship.lifecycle === 'landed' &&
    course.destination.q === ship.position.q &&
    course.destination.r === ship.position.r
  ) {
    score -= cfg.escapeLandedPenalty * mult;
  }
  return score;
};

// Navigate toward a target body/hex.
export const scoreNavigation = (
  ship: Ship,
  course: CourseResult,
  targetHex: { q: number; r: number },
  targetBody: string,
  cfg: AIDifficultyConfig,
  isRace = false,
  needsLanding = true,
): number => {
  const mult = cfg.multiplier;
  let score = 0;
  const currentDist = hexDistance(ship.position, targetHex);
  const newDist = hexDistance(course.destination, targetHex);
  const currentProjectedDist = hexDistance(
    hexAdd(ship.position, ship.velocity),
    targetHex,
  );
  const nextTurnDist = hexDistance(
    hexAdd(course.destination, course.newVelocity),
    targetHex,
  );
  // Reward getting closer to target
  score += (currentDist - newDist) * cfg.navDistWeight * mult;
  // Bonus for landing on target body (not home!)
  if (
    targetBody &&
    course.outcome === 'landing' &&
    course.landedAt === targetBody
  ) {
    score += cfg.navTargetLandingBonus;
  } else if (course.outcome === 'landing' && !targetBody) {
    // Fuel-seeking: landing at any base is great
    score += cfg.navBaseLandingBonus;
  } else if (course.outcome === 'landing') {
    score -= cfg.navWrongBodyPenalty * mult;
  }

  // Heavy penalty for staying landed at home
  if (
    ship.lifecycle === 'landed' &&
    course.destination.q === ship.position.q &&
    course.destination.r === ship.position.r
  ) {
    score -= cfg.navStayLandedPenalty * mult;
  }

  if (
    ship.lifecycle !== 'landed' &&
    course.outcome !== 'landing' &&
    hexVecLength(ship.velocity) === 0 &&
    hexVecLength(course.newVelocity) === 0
  ) {
    score -= cfg.navStayLandedPenalty * 5 * mult;
  }

  // Velocity alignment: prefer velocity pointing
  // toward target
  const velDist = hexDistance(
    hexAdd(course.destination, course.newVelocity),
    targetHex,
  );
  score -= velDist * cfg.navVelocityAlignWeight * mult;
  score += (newDist - nextTurnDist) * cfg.navVelocityAlignWeight * mult;
  score +=
    (currentProjectedDist - nextTurnDist) * cfg.navFinalApproachWeight * mult;

  if (
    needsLanding &&
    targetBody &&
    nextTurnDist <= cfg.navImminentLandingRange &&
    hexVecLength(course.newVelocity) === 1
  ) {
    score += cfg.navImminentLandingBonus * mult;
  } else if (
    needsLanding &&
    currentProjectedDist <= cfg.navImminentLandingRange &&
    nextTurnDist > cfg.navImminentLandingRange
  ) {
    score -= cfg.navImminentLandingBonus * mult;
  }

  if (newDist > currentDist && nextTurnDist > currentDist) {
    score -= (nextTurnDist - currentDist) * cfg.navDistWeight * mult;
  }

  if (
    targetBody &&
    !isRace &&
    currentDist <= 3 &&
    course.outcome !== 'landing'
  ) {
    const speed = hexVecLength(course.newVelocity);

    score += (currentDist - newDist) * cfg.navTargetLandingBonus * 0.08;
    if (speed === 1) {
      score +=
        Math.max(0, 2 - nextTurnDist) * cfg.navImminentLandingBonus * mult;
    }

    if (speed > 1) {
      score -= (speed - 1) * cfg.navTargetLandingBonus * 0.12;
    }

    if (newDist > currentDist) {
      score -= (newDist - currentDist) * cfg.navTargetLandingBonus * 0.2;
    }
  }

  // Penalty for overshooting (velocity too high near target)
  if (newDist < cfg.navOvershootRange) {
    const speed = hexVecLength(course.newVelocity);
    const maxSafeSpeed = needsLanding ? newDist + 1 : newDist + 2;

    if (speed > maxSafeSpeed) {
      score -= (speed - maxSafeSpeed + 1) * cfg.navOvershootPenalty * mult;
    }
  }
  return score;
};

// Penalize high speed near gravity wells in races.
export const scoreRaceDanger = (
  course: CourseResult,
  map: SolarSystemMap,
  targetHex: { q: number; r: number } | null,
  cfg: AIDifficultyConfig,
  needsLanding = true,
): number => {
  if (course.outcome === 'landing') return 0;
  let score = 0;
  const speed = hexVecLength(course.newVelocity);
  for (const body of map.bodies) {
    const bodyDist = hexDistance(course.destination, body.center);
    const dangerZone = body.surfaceRadius + cfg.gravityDangerPadding;

    if (
      bodyDist < dangerZone &&
      speed > Math.max(1, bodyDist - body.surfaceRadius)
    ) {
      score -=
        (speed - bodyDist + body.surfaceRadius + 1) *
        cfg.gravityDangerSpeedPenalty;
    }
  }

  // Must be nearly stopped to land; flyby checkpoints still cap approach speed
  // to <= 2 so ships don't sling into a planet or off the map.
  if (targetHex) {
    const newDist = hexDistance(course.destination, targetHex);
    const nextTurnDist = hexDistance(
      hexAdd(course.destination, course.newVelocity),
      targetHex,
    );
    const approachCap = needsLanding ? 1 : 2;

    if (newDist < 3 && speed > approachCap) {
      score -= speed * cfg.navBrakingPenalty;
    }

    if (nextTurnDist < 5 && speed > approachCap) {
      score -=
        (5 - nextTurnDist) *
        Math.max(0, speed - approachCap) *
        cfg.navBrakingPenalty;
    }
  }
  return score;
};

// Score deferred gravity effects one turn ahead.
export const scoreGravityLookAhead = (
  course: CourseResult,
  escapeWins: boolean,
  targetHex: { q: number; r: number } | null,
  enemyShips: Ship[],
  cfg: AIDifficultyConfig,
): number => {
  if (
    course.outcome === 'landing' ||
    course.enteredGravityEffects.length === 0
  ) {
    return 0;
  }
  const mult = cfg.multiplier;
  const nextTurnDest = applyPendingGravityEffects(
    hexAdd(course.destination, course.newVelocity),
    course.enteredGravityEffects,
  );

  if (escapeWins) {
    return (
      (hexDistance(nextTurnDest, { q: 0, r: 0 }) -
        hexDistance(course.destination, {
          q: 0,
          r: 0,
        })) *
      cfg.gravityEscapeWeight *
      mult
    );
  }

  if (targetHex) {
    return (
      (hexDistance(course.destination, targetHex) -
        hexDistance(nextTurnDest, targetHex)) *
      cfg.gravityNavWeight *
      mult
    );
  }

  if (enemyShips.length > 0) {
    const closest = must(
      minBy(enemyShips, (enemy) => hexDistance(nextTurnDest, enemy.position)),
    );
    return (
      Math.max(
        0,
        cfg.gravityCombatProximity -
          hexDistance(nextTurnDest, closest.position),
      ) * mult
    );
  }
  return 0;
};

// Combat positioning: interception, engagement,
// or objective-balanced fighting.
export const scoreCombatPositioning = (
  ship: Ship,
  course: CourseResult,
  enemyShips: Ship[],
  escapeWins: boolean,
  targetHex: { q: number; r: number } | null,
  enemyEscaping: boolean,
  shipIndex: number,
  cfg: AIDifficultyConfig,
  enemyHasPassengerObjective = false,
  enemyHasTargetObjective = false,
  hiddenIdentityInspection = false,
): number => {
  if (enemyShips.length === 0) return 0;
  const mult = cfg.multiplier;
  const noPrimaryObjective = !escapeWins && !targetHex;
  let score = 0;
  const myStrength = getCombatStrength([ship]);
  const intercepting =
    (enemyEscaping || enemyHasPassengerObjective || enemyHasTargetObjective) &&
    noPrimaryObjective;

  // In hidden-identity escape scenarios, Enforcers ignore revealed decoys and
  // concentrate on revealed fugitives (or unrevealed transports).
  const relevantEnemies =
    hiddenIdentityInspection && intercepting
      ? (() => {
          const revealedFugitives = enemyShips.filter(
            (e) => e.identity?.revealed && e.identity.hasFugitives,
          );
          if (revealedFugitives.length > 0) return revealedFugitives;
          const unrevealed = enemyShips.filter((e) => !e.identity?.revealed);
          return unrevealed.length > 0 ? unrevealed : enemyShips;
        })()
      : enemyShips;

  // Distribute ships across targets to avoid
  // all chasing the same one (config-driven)
  const shouldDistribute =
    intercepting &&
    relevantEnemies.length > 1 &&
    (cfg.distributeInterceptTargets || hiddenIdentityInspection);
  const assignedTarget = shouldDistribute
    ? relevantEnemies[shipIndex % relevantEnemies.length]
    : null;

  for (const enemy of relevantEnemies) {
    const dist = hexDistance(course.destination, enemy.position);
    const enemyStr = getCombatStrength([enemy]);

    if (intercepting) {
      const predicted = hexAdd(enemy.position, enemy.velocity);

      if (dist <= cfg.interceptCloseRange) {
        // Close range: aggressive combat positioning
        score += Math.max(0, 50 - dist) * cfg.interceptCloseWeight * mult;

        if (dist <= 3) {
          score += cfg.interceptCloseBonus * mult;
        }
        const nextPos = hexAdd(course.destination, course.newVelocity);
        const nextDist = hexDistance(nextPos, enemy.position);
        score += (dist - nextDist) * cfg.interceptImprovementWeight * mult;
        // Match velocity to maintain engagement
        const velMatchDist = hexDistance(
          {
            q: course.newVelocity.dq,
            r: course.newVelocity.dr,
          },
          {
            q: enemy.velocity.dq,
            r: enemy.velocity.dr,
          },
        );
        score -= velMatchDist * cfg.interceptVelocityPenalty * mult;

        // Enforcer inspection & capture: matching both position and velocity
        // reveals unrevealed transports and captures disabled fugitives!
        if (hiddenIdentityInspection) {
          const wantsCapture =
            enemy.damage.disabledTurns > 0 &&
            (!enemy.identity?.revealed || enemy.identity.hasFugitives);
          const wantsInspection =
            enemy.identity != null && !enemy.identity.revealed;
          if (wantsCapture || wantsInspection) {
            const matchPosDist = Math.min(
              dist,
              hexDistance(course.destination, predicted),
            );
            if (matchPosDist === 0 && velMatchDist === 0) {
              score += (wantsCapture ? 180 : 90) * mult;
            } else if (wantsCapture && matchPosDist <= 1 && velMatchDist <= 1) {
              score += 70 * mult;
            }
          }
        }

        if (enemyHasPassengerObjective) {
          const speed = hexVecLength(course.newVelocity);
          const enemySpeed = hexVecLength(enemy.velocity);
          const excessSpeed = speed - enemySpeed - 1;

          if (excessSpeed > 0) {
            score -= excessSpeed * cfg.combatSpeedDiffPenalty * mult * 3;
          }
        }
      } else {
        // Far range: intercept predicted position
        const interceptDist = hexDistance(course.destination, predicted);
        score +=
          Math.max(0, 50 - interceptDist) * cfg.interceptFarWeight * mult;

        if (interceptDist <= 3) {
          score += cfg.interceptFarBonus * mult;
        }
        const nextPos = hexAdd(course.destination, course.newVelocity);
        const nextIntDist = hexDistance(nextPos, predicted);
        score +=
          (interceptDist - nextIntDist) * cfg.interceptImprovementWeight * mult;
      }
      // Hard AI: focus on assigned target
      if (assignedTarget && enemy !== assignedTarget) {
        score -= Math.max(0, 50 - dist) * cfg.interceptAssignedPenalty * mult;
      }
    } else if (noPrimaryObjective) {
      if (enemyStr <= 0) {
        continue;
      }

      // Pure combat mode
      score += Math.max(0, 50 - dist) * cfg.combatClosingWeight * mult;

      if (dist <= cfg.combatCloseRange) {
        score += cfg.combatCloseBonus * mult;
      }
      const nextPos = hexAdd(course.destination, course.newVelocity);
      const nextDist = hexDistance(nextPos, enemy.position);
      score += (dist - nextDist) * cfg.combatImprovementWeight * mult;
      // Velocity matching at close range
      if (dist < cfg.combatVelocityMatchRange) {
        const velMatchDist = hexDistance(
          {
            q: course.newVelocity.dq,
            r: course.newVelocity.dr,
          },
          {
            q: enemy.velocity.dq,
            r: enemy.velocity.dr,
          },
        );
        score -=
          velMatchDist *
          (dist < cfg.combatCloseRange ? 4 : cfg.combatVelocityPenalty) *
          mult;
      }
      // Speed management near enemies
      const speed = hexVecLength(course.newVelocity);

      if (
        dist < cfg.combatSpeedManageRange &&
        speed > cfg.combatSpeedThreshold
      ) {
        const enemySpeed = hexVecLength(enemy.velocity);

        if (speed > enemySpeed + 2) {
          score -= (speed - enemySpeed) * cfg.combatSpeedDiffPenalty * mult;
        }
      }
    } else if (myStrength > 0) {
      // Has objective but also can fight
      const objectiveContested = targetHex
        ? (() => {
            const predictedEnemy = hexAdd(enemy.position, enemy.velocity);
            const currentTargetDist = hexDistance(
              hexAdd(course.destination, course.newVelocity),
              targetHex,
            );
            const enemyTargetDist = Math.min(
              hexDistance(enemy.position, targetHex),
              hexDistance(predictedEnemy, targetHex),
            );
            const interceptDistance = hexDistance(
              hexAdd(course.destination, course.newVelocity),
              predictedEnemy,
            );

            return (
              enemyTargetDist + 1 < currentTargetDist ||
              (enemyTargetDist <= currentTargetDist &&
                interceptDistance <= 2 &&
                dist <= 3)
            );
          })()
        : true;

      if (!objectiveContested) {
        continue;
      }

      if (targetHex) {
        const predictedEnemy = hexAdd(enemy.position, enemy.velocity);
        const currentTargetDist = hexDistance(
          hexAdd(course.destination, course.newVelocity),
          targetHex,
        );
        const enemyTargetDist = Math.min(
          hexDistance(enemy.position, targetHex),
          hexDistance(predictedEnemy, targetHex),
        );
        const raceLead = enemyTargetDist - currentTargetDist;

        score += raceLead * 12 * mult;

        if (raceLead >= 2) {
          score += 30 * mult;
        } else if (raceLead <= -2) {
          score -= 24 * mult;
        }

        if (raceLead >= 0 && dist <= 3) {
          score -= (4 - dist) * 24 * mult;
        }
      }

      if (myStrength >= enemyStr) {
        score += Math.max(0, 10 - dist) * cfg.objectiveStrongWeight * mult;
      } else {
        score += Math.min(dist, 8) * cfg.objectiveWeakWeight * mult;
      }
    }
  }

  return score;
};

// --- Combiner ---

export interface ScoreCourseParams {
  ship: Ship;
  course: CourseResult;
  targetHex: { q: number; r: number } | null;
  targetBody: string;
  escapeWins: boolean;
  escapeEdge?: 'any' | 'north';
  enemyShips: Ship[];
  cfg: AIDifficultyConfig;
  map?: SolarSystemMap;
  isRace?: boolean;
  needsLanding?: boolean;
  enemyEscaping?: boolean;
  enemyHasPassengerObjective?: boolean;
  enemyHasTargetObjective?: boolean;
  hiddenIdentityInspection?: boolean;
  shipIndex?: number;
}

// Combine all scoring strategies into a single
// course score.
export const scoreCourse = (p: ScoreCourseParams): number => {
  const {
    ship,
    course,
    targetHex,
    targetBody,
    escapeWins,
    escapeEdge,
    enemyShips,
    cfg,
    map,
    isRace,
    needsLanding = true,
    enemyEscaping,
    hiddenIdentityInspection,
    shipIndex,
  } = p;
  const noPrimaryObjective = !escapeWins && !targetHex;
  let score = 0;

  // Primary strategy
  if (escapeWins) {
    score += scoreEscape(
      ship,
      course,
      cfg,
      map,
      escapeEdge,
      shipIndex ?? 0,
      enemyShips,
    );
  } else if (targetHex) {
    score += scoreNavigation(
      ship,
      course,
      targetHex,
      targetBody,
      cfg,
      !!isRace,
      needsLanding,
    );
  }

  // Race danger
  if (isRace && map) {
    score += scoreRaceDanger(course, map, targetHex, cfg, needsLanding);
  }

  // Map boundary avoidance — heavily penalize courses near the edge.
  // Ships that end their turn off the map are destroyed per the rules,
  // so non-escaping ships must begin braking at stopping distance.
  if (map && course.outcome !== 'crash') {
    const { minQ, maxQ, minR, maxR } = map.bounds;
    const d = course.destination;
    const edgeDist = Math.min(d.q - minQ, maxQ - d.q, d.r - minR, maxR - d.r);
    if (!escapeWins) {
      if (edgeDist < 0) {
        score -= (1 - edgeDist) * 2_000 * cfg.multiplier;
      }
      if (edgeDist < cfg.boundaryAvoidanceThreshold) {
        // Exponential penalty: mild at threshold-1 hexes, catastrophic at 0
        const severity = cfg.boundaryAvoidanceThreshold - edgeDist;
        score -=
          severity *
          severity *
          cfg.boundaryAvoidanceSeverityMultiplier *
          cfg.multiplier;
      }
      const v = course.newVelocity;
      const speed = hexVecLength(v);
      if (speed > 0) {
        const nextQ = d.q + v.dq;
        const nextR = d.r + v.dr;
        const nextEdgeDist = Math.min(
          nextQ - minQ,
          maxQ - nextQ,
          nextR - minR,
          maxR - nextR,
        );
        if (
          edgeDist < cfg.boundaryVelocityThreshold &&
          nextEdgeDist < edgeDist
        ) {
          score -=
            (edgeDist - nextEdgeDist) *
            cfg.boundaryVelocityPenalty *
            cfg.multiplier;
        }

        // Stopping-distance boundary lookahead for ALL non-escaping ships:
        // decelerating from approach speed s takes s*(s+1)/2 hexes.
        const stoppingPenalty = (
          distToEdge: number,
          approachSpeed: number,
        ): number => {
          if (approachSpeed <= 0) return 0;
          const stopDist = (approachSpeed * (approachSpeed + 1)) / 2;
          if (distToEdge <= stopDist + 1) {
            const deficit = stopDist + 2 - distToEdge;
            return (
              deficit *
              deficit *
              cfg.boundaryAvoidanceSeverityMultiplier *
              cfg.multiplier *
              3
            );
          }
          return 0;
        };

        score -= stoppingPenalty(d.q - minQ, -v.dq);
        score -= stoppingPenalty(maxQ - d.q, v.dq);
        score -= stoppingPenalty(d.r - minR, -v.dr);
        score -= stoppingPenalty(maxR - d.r, v.dr);

        if (isRace && nextEdgeDist < cfg.boundaryAvoidanceThreshold) {
          const projectedSeverity =
            cfg.boundaryAvoidanceThreshold - nextEdgeDist + 1;
          score -=
            projectedSeverity *
            projectedSeverity *
            cfg.boundaryAvoidanceSeverityMultiplier *
            cfg.multiplier *
            2;
        }
      }
    } else if (escapeEdge === 'north') {
      // Escaping north: still avoid flying off the West, East, or South edges
      // (which destroys the ship instead of scoring a north escape!).
      const nonEscapeEdgeDist = Math.min(d.q - minQ, maxQ - d.q, maxR - d.r);
      if (nonEscapeEdgeDist < 0) {
        score -= (1 - nonEscapeEdgeDist) * 2_000 * cfg.multiplier;
      } else if (nonEscapeEdgeDist < cfg.boundaryAvoidanceThreshold) {
        const severity = cfg.boundaryAvoidanceThreshold - nonEscapeEdgeDist;
        score -=
          severity *
          severity *
          cfg.boundaryAvoidanceSeverityMultiplier *
          cfg.multiplier;
      }
      const v = course.newVelocity;
      const stopCheck = (distToEdge: number, approachSpeed: number): number => {
        if (approachSpeed <= 0) return 0;
        const stopDist = (approachSpeed * (approachSpeed + 1)) / 2;
        if (distToEdge <= stopDist + 1) {
          const deficit = stopDist + 2 - distToEdge;
          return (
            deficit *
            deficit *
            cfg.boundaryAvoidanceSeverityMultiplier *
            cfg.multiplier *
            3
          );
        }
        return 0;
      };
      score -= stopCheck(d.q - minQ, -v.dq);
      score -= stopCheck(maxQ - d.q, v.dq);
      score -= stopCheck(maxR - d.r, v.dr);
    }
  }

  // Combat-only stay-landed penalty
  if (
    noPrimaryObjective &&
    ship.lifecycle === 'landed' &&
    course.destination.q === ship.position.q &&
    course.destination.r === ship.position.r
  ) {
    score -= cfg.combatStayLandedPenalty * cfg.multiplier;
  }

  // Gravity look-ahead
  score += scoreGravityLookAhead(
    course,
    escapeWins,
    targetHex,
    enemyShips,
    cfg,
  );

  // Combat positioning
  score += scoreCombatPositioning(
    ship,
    course,
    enemyShips,
    escapeWins,
    targetHex,
    !!enemyEscaping,
    shipIndex ?? 0,
    cfg,
    !!p.enemyHasPassengerObjective,
    !!p.enemyHasTargetObjective,
    !!hiddenIdentityInspection,
  );

  return score;
};
