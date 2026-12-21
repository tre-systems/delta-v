import {
  canAttack,
  computeGroupRangeMod,
  computeGroupRangeModToTarget,
  computeGroupVelocityMod,
  computeGroupVelocityModToTarget,
  computeOdds,
  getCombatStrength,
  hasLineOfSight,
  hasLineOfSightToTarget,
  lookupGunCombat,
} from '../../shared/combat';
import { SHIP_STATS } from '../../shared/constants';
import {
  asHexKey,
  type HexCoord,
  hexToPixel,
  type PixelCoord,
  parseHexKey,
} from '../../shared/hex';
import type {
  CombatResult,
  GameState,
  Ordnance,
  PlayerId,
  Ship,
  SolarSystemMap,
} from '../../shared/types/domain';
import { clamp } from '../../shared/util';
import type { CombatEffect } from './effects';

export interface CombatOverlayPlanningState {
  selectedShipId: string | null;
  combatTargetId: string | null;
  combatTargetType: 'ship' | 'ordnance' | null;
  combatAttackerIds: string[];
  combatAttackStrength: number | null;
}

export interface CombatOverlayHighlight {
  position: HexCoord;
  isSelected: boolean;
}

export interface CombatOverlayHighlights {
  shipTargets: CombatOverlayHighlight[];
  ordnanceTargets: CombatOverlayHighlight[];
}

export interface CombatPreview {
  targetPosition: HexCoord;
  attackerPositions: HexCoord[];
  label: string;
  modLabel: string;
  modColor: string;
  totalMod: number;
}

const getAvailableAttackers = (
  state: GameState,
  playerId: PlayerId,
): Ship[] => {
  return state.ships.filter(
    (ship) =>
      ship.owner === playerId &&
      ship.lifecycle !== 'destroyed' &&
      canAttack(ship) &&
      !ship.firedThisPhase,
  );
};

const getCurrentCombatTarget = (
  state: GameState,
  playerId: PlayerId,
  planning: CombatOverlayPlanningState,
) => {
  const { combatTargetId: targetId, combatTargetType } = planning;

  if (!targetId) return null;

  if (combatTargetType === 'ordnance') {
    const ordnance = state.ordnance.find(
      (item) =>
        item.id === targetId &&
        item.lifecycle !== 'destroyed' &&
        item.owner !== playerId &&
        item.type === 'nuke',
    );

    return ordnance
      ? { targetType: 'ordnance' as const, target: ordnance }
      : null;
  }

  const ship = state.ships.find((item) => item.id === targetId);

  return ship ? { targetType: 'ship' as const, target: ship } : null;
};

export const getCombatOverlayHighlights = (
  state: GameState,
  playerId: PlayerId,
  planning: CombatOverlayPlanningState,
  map: SolarSystemMap | null,
): CombatOverlayHighlights => {
  if (map === null) {
    return {
      shipTargets: [],
      ordnanceTargets: [],
    };
  }

  const { combatTargetId: targetId, combatTargetType: targetType } = planning;

  const excludedTargetKeys = new Set<string>(
    state.combatTargetedThisPhase ?? [],
  );
  const myAttackers = getAvailableAttackers(state, playerId);

  const shipTargets = state.ships
    .filter(
      (ship) =>
        ship.owner !== playerId &&
        ship.lifecycle === 'active' &&
        ship.detected &&
        !excludedTargetKeys.has(`ship:${ship.id}`) &&
        myAttackers.some((attacker) => hasLineOfSight(attacker, ship, map)),
    )
    .map((ship) => ({
      position: ship.position,
      isSelected: ship.id === targetId && targetType === 'ship',
    }));

  const ordnanceTargets = state.ordnance
    .filter(
      (ordnance) =>
        ordnance.lifecycle !== 'destroyed' &&
        ordnance.owner !== playerId &&
        ordnance.type === 'nuke' &&
        myAttackers.some((attacker) =>
          hasLineOfSightToTarget(attacker, ordnance, map),
        ),
    )
    .map((ordnance) => ({
      position: ordnance.position,
      isSelected: ordnance.id === targetId && targetType === 'ordnance',
    }));

  return { shipTargets, ordnanceTargets };
};

const getLegalPreviewAttackers = (
  target: Ship | Ordnance,
  targetType: 'ship' | 'ordnance',
  attackers: Ship[],
  map: SolarSystemMap,
): Ship[] => {
  if (targetType === 'ordnance') {
    return attackers.filter((attacker) =>
      hasLineOfSightToTarget(attacker, target, map),
    );
  }

  const shipTarget = target as Ship;

  return attackers.filter((attacker) =>
    hasLineOfSight(attacker, shipTarget, map),
  );
};

const resolvePreviewAttackers = (
  legalAttackers: Ship[],
  planning: CombatOverlayPlanningState,
  targetType: 'ship' | 'ordnance',
): Ship[] => {
  const selectedAttackers = legalAttackers.filter((ship) =>
    planning.combatAttackerIds.includes(ship.id),
  );

  if (selectedAttackers.length > 0) {
    return selectedAttackers;
  }

  if (targetType === 'ship' && planning.selectedShipId) {
    const selectedShip = legalAttackers.find(
      (ship) => ship.id === planning.selectedShipId,
    );

    if (selectedShip) {
      return [selectedShip];
    }
  }

  return legalAttackers;
};

const formatPreviewLabel = (
  target: Ship | Ordnance,
  targetType: 'ship' | 'ordnance',
  attackers: Ship[],
  requestedStrength: number | null,
  map: SolarSystemMap,
): {
  label: string;
  modLabel: string;
  modColor: string;
  totalMod: number;
} => {
  let label: ReturnType<typeof computeOdds> = '2:1';
  let rangeMod = 0;
  let velMod = 0;

  if (targetType === 'ordnance') {
    rangeMod = computeGroupRangeModToTarget(attackers, target, map);
    velMod = computeGroupVelocityModToTarget(attackers, target);
    label = '2:1';
  } else {
    const shipTarget = target as Ship;
    const maxAttackStrength = getCombatStrength(attackers);

    const attackStrength =
      maxAttackStrength > 0
        ? clamp(requestedStrength ?? maxAttackStrength, 1, maxAttackStrength)
        : 0;

    const defendStrength = getCombatStrength([shipTarget]);

    const odds = computeOdds(attackStrength, defendStrength);

    rangeMod = computeGroupRangeMod(attackers, shipTarget, map);
    velMod = computeGroupVelocityMod(attackers, shipTarget);

    label = odds;
  }

  const totalMod = -(rangeMod + velMod);

  let hitRolls = 0;
  for (let die = 1; die <= 6; die++) {
    if (lookupGunCombat(label, die + totalMod).type !== 'none') {
      hitRolls++;
    }
  }
  const hitPct = Math.round((hitRolls / 6) * 100);

  const modSign = totalMod > 0 ? '+' : '';
  const modLabel =
    totalMod === 0 ? `${hitPct}%` : `${modSign}${totalMod} · ${hitPct}%`;

  const modColor =
    hitRolls === 0 || totalMod <= -3
      ? '#ff6b6b'
      : totalMod <= -1
        ? '#ffcc00'
        : '#8bc34a';

  return {
    label,
    modLabel,
    modColor,
    totalMod,
  };
};

export const getCombatPreview = (
  state: GameState,
  playerId: PlayerId,
  planning: CombatOverlayPlanningState,
  map: SolarSystemMap | null,
): CombatPreview | null => {
  if (map === null) return null;

  const targetInfo = getCurrentCombatTarget(state, playerId, planning);

  if (!targetInfo) return null;

  const myAttackers = getAvailableAttackers(state, playerId);

  const legalAttackers = getLegalPreviewAttackers(
    targetInfo.target,
    targetInfo.targetType,
    myAttackers,
    map,
  );

  if (legalAttackers.length === 0) {
    return {
      targetPosition: targetInfo.target.position,
      attackerPositions: [],
      label: 'BLOCKED',
      modLabel: '',
      modColor: '#ff6b6b',
      totalMod: 0,
    };
  }

  const activeAttackers = resolvePreviewAttackers(
    legalAttackers,
    planning,
    targetInfo.targetType,
  );

  const preview = formatPreviewLabel(
    targetInfo.target,
    targetInfo.targetType,
    activeAttackers,
    planning.combatAttackStrength,
    map,
  );

  return {
    targetPosition: targetInfo.target.position,
    attackerPositions: activeAttackers.map((attacker) => attacker.position),
    label: preview.label,
    modLabel: preview.modLabel,
    modColor: preview.modColor,
    totalMod: preview.totalMod,
  };
};

export const formatCombatResult = (
  result: CombatResult,
  state: GameState,
  viewerPlayerId?: PlayerId,
): string => {
  const targetShip =
    result.targetType === 'ordnance'
      ? null
      : (state.ships.find((ship) => ship.id === result.targetId) ?? null);
  const rawName =
    result.targetType === 'ordnance'
      ? 'nuke'
      : targetShip
        ? (SHIP_STATS[targetShip.type]?.name ?? targetShip.type)
        : result.targetId;
  const targetName =
    targetShip && viewerPlayerId !== undefined
      ? `${targetShip.owner === viewerPlayerId ? 'Your' : 'Enemy'} ${rawName}`
      : rawName;

  const damage =
    result.damageType === 'eliminated'
      ? 'ELIMINATED'
      : result.damageType === 'disabled'
        ? `DISABLED ${result.disabledTurns}T`
        : 'MISS';

  if (result.attackType === 'asteroidHazard') {
    return `${targetName}: asteroid [${result.dieRoll}] ${damage}`;
  }

  return `${result.odds} [${result.dieRoll}\u2192${result.modifiedRoll}] ${targetName}: ${damage}`;
};

export const getCombatTargetEntity = (
  result: CombatResult,
  state: GameState | null,
  previousState: GameState | null,
): Ship | Ordnance | null => {
  const sources = [state, previousState].filter(
    (source): source is GameState => source !== null,
  );

  for (const source of sources) {
    if (result.targetType === 'ordnance') {
      const ordnance = source.ordnance.find(
        (item) => item.id === result.targetId,
      );

      if (ordnance) return ordnance;
      continue;
    }

    const ship = source.ships.find((item) => item.id === result.targetId);

    if (ship) return ship;
  }

  return null;
};

const pixelFromBaseRef = (
  baseRef: string,
  map: SolarSystemMap | null,
  hexSize: number,
): PixelCoord | null => {
  if (baseRef.includes(',')) {
    return hexToPixel(parseHexKey(asHexKey(baseRef)), hexSize);
  }
  if (!map) return null;
  const baseEntry = [...map.hexes.entries()].find(
    ([, hex]) => hex.base?.bodyName === baseRef,
  );
  return baseEntry ? hexToPixel(parseHexKey(baseEntry[0]), hexSize) : null;
};

const resolveAttackerPixel = (
  firstId: string,
  gameState: GameState | null,
  map: SolarSystemMap | null,
  hexSize: number,
): PixelCoord | null => {
  if (!firstId.startsWith('base:')) {
    const attacker = gameState?.ships.find((s) => s.id === firstId);
    return attacker ? hexToPixel(attacker.position, hexSize) : null;
  }
  return pixelFromBaseRef(firstId.slice(5), map, hexSize);
};

const beamColorForAttack = (
  firstId: string,
  damageType: CombatResult['damageType'],
): string => {
  if (firstId.startsWith('base:')) return '#66bb6a';
  if (damageType === 'eliminated') return '#ff4444';
  if (damageType === 'disabled') return '#ffaa00';
  return '#4fc3f7';
};

const pushAttackerBeamEffects = (
  out: CombatEffect[],
  r: CombatResult,
  targetPos: PixelCoord,
  attackerPos: PixelCoord,
  now: number,
): void => {
  const firstId = r.attackerIds[0];
  if (!firstId || r.attackType === 'asteroidHazard') return;
  out.push({
    type: 'beam',
    from: attackerPos,
    to: targetPos,
    startTime: now,
    duration: 600,
    color: beamColorForAttack(firstId, r.damageType),
  });
};

const pushDamageExplosion = (
  out: CombatEffect[],
  targetPos: PixelCoord,
  now: number,
  damageType: CombatResult['damageType'],
  style: CombatEffect['style'] = 'standard',
): void => {
  if (damageType === 'none') return;
  out.push({
    type: 'explosion',
    style,
    from: targetPos,
    to: targetPos,
    startTime: now + 300,
    duration:
      style === 'nuke' ? 1300 : style === 'shipDestruction' ? 1000 : 800,
    color:
      style === 'nuke'
        ? '#ff8a22'
        : damageType === 'eliminated'
          ? '#ff4444'
          : '#ffaa00',
  });
  if (style === 'nuke') {
    out.push({
      type: 'screenFlash',
      style: 'nuke',
      from: targetPos,
      to: targetPos,
      startTime: now + 300,
      duration: 520,
      color: '#fff2bf',
    });
  }
};

const explosionStyleForTarget = (
  r: CombatResult,
  target: ReturnType<typeof getCombatTargetEntity>,
): CombatEffect['style'] => {
  if (r.attackType === 'antiNuke') return 'nuke';
  if (r.targetType === 'ordnance' && (target as Ordnance | null)?.type) {
    return (target as Ordnance).type;
  }
  if (r.damageType === 'eliminated') return 'shipDestruction';
  return 'standard';
};

const pushCounterattackEffects = (
  out: CombatEffect[],
  r: CombatResult,
  targetPos: PixelCoord,
  gameState: GameState | null,
  now: number,
  hexSize: number,
): void => {
  const ca = r.counterattack;
  if (!ca) return;
  const counterTarget = gameState?.ships.find((s) => s.id === ca.targetId);
  if (!counterTarget) return;
  const counterPos = hexToPixel(counterTarget.position, hexSize);
  const caColor =
    ca.damageType === 'eliminated'
      ? '#ff4444'
      : ca.damageType === 'disabled'
        ? '#ffaa00'
        : '#88aaff';
  out.push({
    type: 'beam',
    from: targetPos,
    to: counterPos,
    startTime: now + 500,
    duration: 600,
    color: caColor,
  });
  if (ca.damageType !== 'none') {
    out.push({
      type: 'explosion',
      style: ca.attackType === 'antiNuke' ? 'nuke' : 'standard',
      from: counterPos,
      to: counterPos,
      startTime: now + 800,
      duration: 800,
      color: caColor,
    });
  }
};

const effectsForOneResult = (
  r: CombatResult,
  gameState: GameState | null,
  previousState: GameState | null | undefined,
  map: SolarSystemMap | null,
  now: number,
  hexSize: number,
): CombatEffect[] => {
  const local: CombatEffect[] = [];
  const target = getCombatTargetEntity(r, gameState, previousState ?? null);
  if (!target) return local;
  const targetPos = hexToPixel(target.position, hexSize);
  for (const attackerId of r.attackerIds) {
    const attackerPos = resolveAttackerPixel(
      attackerId,
      gameState,
      map,
      hexSize,
    );
    if (attackerPos) {
      pushAttackerBeamEffects(local, r, targetPos, attackerPos, now);
    }
  }
  pushDamageExplosion(
    local,
    targetPos,
    now,
    r.damageType,
    explosionStyleForTarget(r, target),
  );
  pushCounterattackEffects(local, r, targetPos, gameState, now, hexSize);
  return local;
};

/** Build beam / explosion effects for a batch of combat results (screen space). */
export const buildCombatEffectsForResults = (
  results: CombatResult[],
  gameState: GameState | null,
  previousState: GameState | null | undefined,
  map: SolarSystemMap | null,
  now: number,
  hexSize: number,
): CombatEffect[] => {
  const out: CombatEffect[] = [];
  for (const r of results) {
    out.push(
      ...effectsForOneResult(r, gameState, previousState, map, now, hexSize),
    );
  }
  return out;
};
