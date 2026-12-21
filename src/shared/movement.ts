import { SHIP_STATS } from './constants';
import {
  analyzeHexLine,
  HEX_DIRECTIONS,
  type HexCoord,
  type HexKey,
  type HexVec,
  hexAdd,
  hexDistance,
  hexEqual,
  hexKey,
  hexLineDraw,
  hexSubtract,
  hexVecLength,
} from './hex';
import { bodyHasGravity, findBaseHexes } from './map-data';
import type {
  CourseResult,
  GravityEffect,
  Ship,
  SolarSystemMap,
} from './types';

export interface CourseOptions {
  overload?: number | null;
  weakGravityChoices?: Record<HexKey, boolean>;
  destroyedBases?: HexKey[];
  land?: boolean;
}

// Apply pending gravity deflections entered on the
// previous turn.
export const applyPendingGravityEffects = (
  destination: HexCoord,
  effects: GravityEffect[] | undefined,
): HexCoord =>
  (effects ?? []).reduce(
    (dest, effect) =>
      effect.ignored ? dest : hexAdd(dest, HEX_DIRECTIONS[effect.direction]),
    destination,
  );

// Collect gravity hexes entered during this move.
//
// The starting hex is skipped because its effect would
// already have been queued on a previous turn. The
// destination hex is included because entering it now
// means its gravity applies on the following turn.
//
// Weak gravity: player may choose to ignore a single
// weak gravity hex. Two consecutive weak gravity hexes
// from the same body = mandatory on the second.
export const collectEnteredGravityEffects = (
  path: HexCoord[],
  map: SolarSystemMap,
  weakGravityChoices: Record<HexKey, boolean> = {},
  precomputedDefinite?: HexCoord[],
): GravityEffect[] => {
  const effects: GravityEffect[] = [];
  let prevWeakBody: string | null = null;

  if (path.length < 2) return effects;

  const definite =
    precomputedDefinite ??
    analyzeHexLine(path[0], path[path.length - 1]).definite;

  // Gravity only applies to "definite" hexes — those the path crosses
  // unambiguously under both nudge directions. Ambiguous pairs (hexside
  // grazes) are intentionally excluded per the SPEC: "gravity ignores
  // edge-grazes" (see hex.ts analyzeHexLine for the shared rule). LOS and
  // asteroid hazards make different choices about ambiguous hexes.
  for (let i = 1; i < definite.length; i++) {
    const coord = definite[i];
    const hex = map.hexes.get(hexKey(coord));

    if (!hex?.gravity) {
      prevWeakBody = null;
      continue;
    }

    const grav = hex.gravity;
    const key = hexKey(coord);
    let ignored = false;

    if (grav.strength === 'weak') {
      const isConsecutiveWeak = prevWeakBody === grav.bodyName;
      ignored = !isConsecutiveWeak && weakGravityChoices[key] === true;
      prevWeakBody = grav.bodyName;
    } else {
      prevWeakBody = null;
    }

    effects.push({
      hex: coord,
      direction: grav.direction,
      bodyName: grav.bodyName,
      strength: grav.strength,
      ignored,
    });
  }

  return effects;
};

const canLandAtPlanetaryBase = (
  ship: Ship,
  bodyName: string,
  fuelSpent: number,
  map: SolarSystemMap,
  _destroyedBases: Set<HexKey>,
): boolean => {
  if (fuelSpent !== 1) return false;

  return detectOrbit(ship, map) === bodyName;
};

// Detect whether a ship is in orbit around a gravity
// body. Orbit = speed 1, positioned in a gravity hex,
// and natural drift (velocity + pending gravity) keeps
// the ship moving tangentially around the same body
// without crashing, stopping, or drifting radially.
// Returns the body name if in orbit, null otherwise.
export const detectOrbit = (ship: Ship, map: SolarSystemMap): string | null => {
  if (hexVecLength(ship.velocity) !== 1) return null;

  const currentHex = map.hexes.get(hexKey(ship.position));

  if (!currentHex?.gravity) return null;

  const { bodyName } = currentHex.gravity;

  if (!bodyHasGravity(bodyName, map)) return null;

  const projectedDrift = applyPendingGravityEffects(
    hexAdd(ship.position, ship.velocity),
    ship.pendingGravityEffects,
  );

  // Reject stationary drift (e.g. radial outward velocity cancelled by gravity).
  if (hexEqual(projectedDrift, ship.position)) return null;

  // Reject radial drift across different orbital radii around the body.
  const body = map.bodies.find((candidate) => candidate.name === bodyName);
  if (
    body &&
    hexDistance(projectedDrift, body.center) !==
      hexDistance(ship.position, body.center)
  ) {
    return null;
  }

  // Reject paths that plunge through the body's surface.
  const driftPath = hexLineDraw(ship.position, projectedDrift);
  if (checkCrash(driftPath, map, null)) return null;

  const projectedHex = map.hexes.get(hexKey(projectedDrift));

  if (projectedHex?.gravity?.bodyName === bodyName) {
    return bodyName;
  }

  if (projectedHex?.base?.bodyName === bodyName) {
    return bodyName;
  }

  return null;
};

// Find the closest non-destroyed base hex for a body.
const findLandingBase = (
  bodyName: string,
  shipPosition: HexCoord,
  map: SolarSystemMap,
  destroyedBases: Set<HexKey>,
): HexCoord | null => {
  const bases = findBaseHexes(map, bodyName).filter(
    (b) => !destroyedBases.has(hexKey(b)),
  );

  if (bases.length === 0) return null;

  return bases.reduce((closest, b) =>
    hexDistance(shipPosition, b) < hexDistance(shipPosition, closest)
      ? b
      : closest,
  );
};

// Check whether the ship completes a legal landing.
const checkLanding = (
  ship: Ship,
  destination: HexCoord,
  newVelocity: HexVec,
  fuelSpent: number,
  map: SolarSystemMap,
  destroyedBases: Set<HexKey>,
  land: boolean,
): string | null => {
  // A ship that's currently landed must take off first —
  // it can't hop directly to another base in the same turn
  if (ship.lifecycle === 'landed') return null;
  const key = hexKey(destination);
  const hex = map.hexes.get(key);
  const currentHex = map.hexes.get(hexKey(ship.position));

  if (hex?.base && !destroyedBases.has(key)) {
    if (bodyHasGravity(hex.base.bodyName, map)) {
      const alreadyStationaryOnBase =
        fuelSpent === 0 &&
        hexVecLength(newVelocity) === 0 &&
        hexKey(ship.position) === key;

      if (alreadyStationaryOnBase) {
        return hex.base.bodyName;
      }

      const brakingToStopOnBase =
        fuelSpent === 1 &&
        hexVecLength(newVelocity) === 0 &&
        currentHex?.gravity?.bodyName === hex.base.bodyName;

      if (brakingToStopOnBase) {
        return hex.base.bodyName;
      }

      return land &&
        canLandAtPlanetaryBase(
          ship,
          hex.base.bodyName,
          fuelSpent,
          map,
          destroyedBases,
        )
        ? hex.base.bodyName
        : null;
    }

    return hexVecLength(newVelocity) === 0 ? hex.base.bodyName : null;
  }

  if (hex?.body && !hex.body.destructive) {
    if (bodyHasGravity(hex.body.name, map)) {
      return null;
    }

    return hexVecLength(newVelocity) === 0 ? hex.body.name : null;
  }

  return null;
};

// Check if any hex in the path causes a crash.
// Uses dual-nudge `analyzeHexLine(start, end).definite` so grazing a body's
// hexside from NW vs SE behaves symmetrically. Intermediate definite body
// hexes = crash (except skipBody for takeoff). Final hex: destructive bodies
// crash, non-destructive = landing only when landedAt is non-null.
const checkCrash = (
  path: HexCoord[],
  map: SolarSystemMap,
  landedAt: string | null,
  skipBody?: string,
  precomputedDefinite?: HexCoord[],
): { crashed: true; crashBody: string; crashHex: HexCoord } | null => {
  if (path.length < 2) return null;

  const start = path[0];
  const end = path[path.length - 1];
  const definite = precomputedDefinite ?? analyzeHexLine(start, end).definite;

  for (let i = 1; i < definite.length; i++) {
    const coord = definite[i];
    const hex = map.hexes.get(hexKey(coord));

    if (hex?.body) {
      const isDestination = i === definite.length - 1 && hexEqual(coord, end);
      if (!isDestination) {
        if (skipBody && hex.body.name === skipBody) {
          continue;
        }

        return {
          crashed: true,
          crashBody: hex.body.name,
          crashHex: coord,
        };
      }

      if (hex.body.destructive || landedAt === null) {
        return {
          crashed: true,
          crashBody: hex.body.name,
          crashHex: coord,
        };
      }
    }
  }

  return null;
};

// Compute the course for a ship given a burn direction.
//
// Pipeline (order matters — each stage feeds the next):
// 1. Predict destination = position + velocity (inertia)
// 2. Apply burn (optional): shift destination by 1 hex
// 3. Apply overload (optional, warships only): shift
//    by another hex, costs 2 fuel total
// 4. Apply pending gravity from hexes entered last turn
//    (gravity is always one turn delayed)
// 5. Trace the path via hexLineDraw and collect new
//    gravity hexes entered this turn (queued for step 4
//    next turn). Weak gravity choices are resolved here:
//    one weak hex per turn may be ignored, but two
//    consecutive weak hexes from the same body forces
//    the second.
// 6. Determine outcome: crash (path crosses a body),
//    landing (speed 1 at a gravity hex + base), or
//    normal movement. Takeoff is a special case that
//    replaces steps 1-3 with a booster launch.
type ComputeCourseInput = {
  ship: Ship;
  burn: number | null;
  map: SolarSystemMap;
  overload: number | null;
  weakGravityChoices: Record<HexKey, boolean>;
  destroyedBases: Set<HexKey>;
  land: boolean;
};

const buildOrbitalLandingCourse = (
  ship: Ship,
  orbitBody: string,
  map: SolarSystemMap,
  weakGravityChoices: Record<HexKey, boolean>,
  destroyedBases: Set<HexKey>,
  fuelSpent: number,
): CourseResult | null => {
  const baseHex = findLandingBase(
    orbitBody,
    ship.position,
    map,
    destroyedBases,
  );

  if (!baseHex) return null;

  // Require the target base to be reachable without teleporting across the
  // planet's core to a far-side base.
  if (hexDistance(ship.position, baseHex) > 1) return null;

  const landLine = analyzeHexLine(ship.position, baseHex);
  const landPath = landLine.primary;

  if (checkCrash(landPath, map, null, undefined, landLine.definite)) {
    return null;
  }

  return {
    destination: baseHex,
    path: landPath,
    newVelocity: hexSubtract(baseHex, ship.position),
    fuelSpent,
    gravityEffects: (ship.pendingGravityEffects ?? []).map((e) => ({
      ...e,
    })),
    enteredGravityEffects: collectEnteredGravityEffects(
      landPath,
      map,
      weakGravityChoices,
      landLine.definite,
    ),
    outcome: 'landing' as const,
    landedAt: orbitBody,
  };
};

const computeNormalCourse = ({
  ship,
  burn,
  map,
  overload,
  weakGravityChoices,
  destroyedBases,
  land,
}: ComputeCourseInput): CourseResult => {
  // A landed ship with no burn stays landed
  if (ship.lifecycle === 'landed' && burn === null) {
    const hex = map.hexes.get(hexKey(ship.position));
    const bodyName = hex?.base?.bodyName ?? hex?.body?.name ?? '';
    return {
      destination: ship.position,
      path: [ship.position],
      newVelocity: { dq: 0, dr: 0 },
      fuelSpent: 0,
      gravityEffects: [],
      enteredGravityEffects: [],
      outcome: 'landing',
      landedAt: bodyName,
    };
  }

  // The explicit LAND action is a one-fuel touchdown burn. It does not
  // need a directional burn queued as long as the ship is already in a
  // legal orbit around a body with an available base.
  if (
    land &&
    burn === null &&
    ship.lifecycle === 'active' &&
    ship.fuel > 0 &&
    ship.damage.disabledTurns === 0
  ) {
    const orbitBody = detectOrbit(ship, map);
    const landing = orbitBody
      ? buildOrbitalLandingCourse(
          ship,
          orbitBody,
          map,
          weakGravityChoices,
          destroyedBases,
          1,
        )
      : null;

    if (landing) return landing;
  }

  let destination: HexCoord = hexAdd(ship.position, ship.velocity);
  let fuelSpent = 0;

  if (burn !== null && ship.fuel > 0) {
    destination = hexAdd(destination, HEX_DIRECTIONS[burn]);
    fuelSpent = 1;
  }

  if (overload !== null && burn !== null) {
    const stats = SHIP_STATS[ship.type];

    if (stats?.canOverload && ship.fuel >= 2) {
      destination = hexAdd(destination, HEX_DIRECTIONS[overload]);
      fuelSpent = 2;
    }
  }

  const gravityEffects = (ship.pendingGravityEffects ?? []).map((effect) => ({
    ...effect,
  }));

  destination = applyPendingGravityEffects(destination, gravityEffects);

  // Orbital landing: a ship in
  // orbit that burns 1 fuel lands at the planet's base.
  // The burn direction is irrelevant — landing is a
  // special action that overrides normal trajectory.
  // The player must explicitly choose to land (land
  // flag) rather than continuing in orbit.
  //
  // We check orbit on both the current state and the
  // post-burn (after pending gravity) state so that a ship
  // can burn into orbit and land in the same turn (avoiding
  // an extra turn of base defense fire), without ever
  // skipping pending gravity deflections.
  if (land && fuelSpent === 1) {
    const currentOrbitBody = detectOrbit(ship, map);
    const postBurnLine = analyzeHexLine(ship.position, destination);
    const postBurnPath = postBurnLine.primary;
    const postBurnVelocity = hexSubtract(destination, ship.position);
    const postBurnEnteredGravity = collectEnteredGravityEffects(
      postBurnPath,
      map,
      weakGravityChoices,
      postBurnLine.definite,
    );
    const postBurnShip: Ship = {
      ...ship,
      position: destination,
      velocity: postBurnVelocity,
      pendingGravityEffects: postBurnEnteredGravity,
    };
    const postBurnOrbitBody = !checkCrash(
      postBurnPath,
      map,
      null,
      undefined,
      postBurnLine.definite,
    )
      ? detectOrbit(postBurnShip, map)
      : null;
    const orbitBody = currentOrbitBody ?? postBurnOrbitBody;

    if (orbitBody) {
      const landing = buildOrbitalLandingCourse(
        ship,
        orbitBody,
        map,
        weakGravityChoices,
        destroyedBases,
        fuelSpent,
      );

      if (landing) return landing;
    }

    const currentHex = map.hexes.get(hexKey(ship.position));
    if (
      currentHex?.base &&
      currentHex.gravity?.bodyName === currentHex.base.bodyName &&
      hexVecLength(postBurnVelocity) === 0 &&
      !destroyedBases.has(hexKey(ship.position))
    ) {
      return {
        destination: ship.position,
        path: [ship.position],
        newVelocity: { dq: 0, dr: 0 },
        fuelSpent,
        gravityEffects,
        enteredGravityEffects: [],
        outcome: 'landing' as const,
        landedAt: currentHex.base.bodyName,
      };
    }
  }

  const finalLine = analyzeHexLine(ship.position, destination);
  const finalPath = finalLine.primary;
  const enteredGravityEffects = collectEnteredGravityEffects(
    finalPath,
    map,
    weakGravityChoices,
    finalLine.definite,
  );
  const newVelocity = hexSubtract(destination, ship.position);

  const landedAt = checkLanding(
    ship,
    destination,
    newVelocity,
    fuelSpent,
    map,
    destroyedBases,
    land,
  );
  const crash = checkCrash(
    finalPath,
    map,
    landedAt,
    undefined,
    finalLine.definite,
  );

  const base = {
    destination,
    path: finalPath,
    newVelocity,
    fuelSpent,
    gravityEffects,
    enteredGravityEffects,
  };

  if (crash) {
    return {
      ...base,
      outcome: 'crash' as const,
      crashBody: crash.crashBody,
      crashHex: crash.crashHex,
    };
  }
  if (landedAt) {
    return { ...base, outcome: 'landing' as const, landedAt };
  }
  return { ...base, outcome: 'normal' as const };
};

export const computeCourse = (
  ship: Ship,
  burn: number | null,
  map: SolarSystemMap,
  options?: CourseOptions,
): CourseResult => {
  const {
    overload = null,
    weakGravityChoices = {},
    destroyedBases: destroyedBasesList = [],
    land = false,
  } = options ?? {};

  const input: ComputeCourseInput = {
    ship,
    burn,
    map,
    overload,
    weakGravityChoices,
    destroyedBases: new Set(destroyedBasesList),
    land,
  };

  return computeNormalCourse(input);
};

// Check if a ship can burn fuel.
export const canBurn = (ship: Ship): boolean => ship.fuel > 0;

// Predict where an entity (ship or ordnance) will be next turn with
// no burn (for display).
export const predictDestination = (entity: {
  position: HexCoord;
  velocity: HexVec;
  lifecycle?: string;
  pendingGravityEffects?: GravityEffect[];
}): HexCoord => {
  if (entity.lifecycle === 'landed') return entity.position;

  return applyPendingGravityEffects(
    hexAdd(entity.position, entity.velocity),
    entity.pendingGravityEffects,
  );
};
