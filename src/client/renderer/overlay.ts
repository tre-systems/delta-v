// Gameplay overlay Canvas drawing: ordnance, torpedo
// guidance, combat overlay.
// Pure functions extracted from Renderer — no class
// state dependencies.

import { SHIP_STATS } from '../../shared/constants';
import {
  HEX_DIRECTIONS,
  type HexCoord,
  hexAdd,
  hexSubtract,
  hexToPixel,
  type PixelCoord,
} from '../../shared/hex';
import type {
  GameState,
  PlayerId,
  SolarSystemMap,
} from '../../shared/types/domain';
import type { PlanningState } from '../game/planning';
import type { AnimationState } from './animation';
import { getCombatOverlayHighlights, getCombatPreview } from './combat';
import {
  drawOrdnanceVelocity,
  isOwnShipForViewer,
  scaledFont,
  screenLineWidth,
} from './draw';
import {
  getDetonatedOrdnanceOverlay,
  getOrdnanceColor,
  getOrdnanceHeading,
  getOrdnanceLifetimeView,
  getOrdnancePulse,
} from './entities';

export interface RenderOrdnanceInput {
  ctx: CanvasRenderingContext2D;
  state: GameState;
  playerId: PlayerId;
  animState: AnimationState | null;
  hexSize: number;
  now: number;
  interpolatePath: (path: HexCoord[], progress: number) => PixelCoord;
  zoom: number;
}

export const renderOrdnance = ({
  ctx,
  state,
  playerId,
  animState,
  hexSize,
  now,
  interpolatePath,
  zoom,
}: RenderOrdnanceInput): void => {
  if (
    (!state.ordnance || state.ordnance.length === 0) &&
    (!animState || animState.ordnanceMovements.length === 0)
  ) {
    return;
  }

  const animationProgress =
    animState !== null
      ? Math.min((now - animState.startTime) / animState.duration, 1)
      : null;

  const drawOrdnanceSprite = (
    ordType: GameState['ordnance'][number]['type'],
    owner: PlayerId,
    position: HexCoord,
    velocity: { dq: number; dr: number },
    p: PixelCoord,
  ): void => {
    const color = getOrdnanceColor(owner, playerId);
    const pulse = getOrdnancePulse(now);
    const isFriendly = isOwnShipForViewer(owner, playerId);

    if (ordType === 'nuke') {
      const s = 7;
      const nukeColor = '#ff4444';

      ctx.fillStyle = nukeColor;
      ctx.globalAlpha = pulse;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - s);
      ctx.lineTo(p.x + s, p.y);
      ctx.lineTo(p.x, p.y + s);
      ctx.lineTo(p.x - s, p.y);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = '#ff8888';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.globalAlpha = 1;
    } else if (ordType === 'mine') {
      const s = 5;
      const mineColor = isFriendly ? '#4fc3f7' : '#ff9800';

      // Mine glow
      ctx.save();
      ctx.shadowBlur = 4;
      ctx.shadowColor = mineColor;
      ctx.fillStyle = mineColor;
      ctx.globalAlpha = 0.4 + pulse * 0.4;
      ctx.beginPath();
      ctx.arc(p.x, p.y, s, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.fillStyle = '#ffffff';
      ctx.globalAlpha = 0.8;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 1.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    } else {
      const heading = getOrdnanceHeading(position, velocity, hexSize);
      const s = 6;

      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(heading);
      ctx.fillStyle = color;
      ctx.globalAlpha = pulse;
      ctx.beginPath();
      ctx.moveTo(s, 0);
      ctx.lineTo(-s * 0.6, -s * 0.4);
      ctx.lineTo(-s * 0.6, s * 0.4);
      ctx.closePath();
      ctx.fill();

      // Torpedo glow
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.globalAlpha = 1;
      ctx.restore();
    }
  };

  const renderedOrdnanceIds = new Set<string>();

  for (const ord of state.ordnance) {
    if (ord.lifecycle === 'destroyed') continue;

    const p: PixelCoord = (() => {
      if (animState) {
        const om = animState.ordnanceMovements.find(
          (movement) => movement.ordnanceId === ord.id,
        );

        if (om && animationProgress !== null) {
          return interpolatePath(om.path, animationProgress);
        }
      }

      return hexToPixel(ord.position, hexSize);
    })();

    drawOrdnanceSprite(ord.type, ord.owner, ord.position, ord.velocity, p);
    renderedOrdnanceIds.add(ord.id);

    if (!animState) {
      const color = getOrdnanceColor(ord.owner, playerId);
      const isFriendly = isOwnShipForViewer(ord.owner, playerId);

      drawOrdnanceVelocity(ctx, ord.position, ord.velocity, p, color, hexSize);

      // Labels for clarity
      ctx.fillStyle = color;
      ctx.font = scaledFont('bold 9px Inter, sans-serif', zoom);
      ctx.textAlign = 'center';
      const labelY = ord.type === 'mine' ? p.y - 10 : p.y - 12;
      const typeLabel = ord.type.toUpperCase();
      ctx.fillText(typeLabel, p.x, labelY);

      const ownershipLabel = isFriendly ? 'FRIENDLY' : 'ENEMY';
      ctx.font = scaledFont('7px Inter, sans-serif', zoom);
      ctx.fillText(ownershipLabel, p.x, labelY - 7);
    }

    const lifetimeView = getOrdnanceLifetimeView(
      ord.turnsRemaining,
      animState !== null,
    );

    if (lifetimeView) {
      ctx.fillStyle = lifetimeView.color;
      ctx.font = scaledFont('bold 12px monospace', zoom);
      ctx.textAlign = 'center';
      ctx.fillText(lifetimeView.text, p.x, p.y + 12);
    }
  }

  if (animState) {
    for (const om of animState.ordnanceMovements) {
      if (
        renderedOrdnanceIds.has(om.ordnanceId) ||
        om.owner == null ||
        om.ordnanceType == null
      ) {
        continue;
      }

      const velocity = hexSubtract(om.to, om.from);
      const p = interpolatePath(om.path, animationProgress ?? 1);

      drawOrdnanceSprite(om.ordnanceType, om.owner, om.from, velocity, p);
    }

    for (const om of animState.ordnanceMovements) {
      if (!om.detonated) continue;

      const overlay = getDetonatedOrdnanceOverlay(
        animationProgress ?? 1,
        om.ordnanceType,
      );

      if (!overlay) continue;

      if (overlay.kind === 'diamond') {
        const p = interpolatePath(om.path, animationProgress ?? 1);

        ctx.fillStyle = overlay.color;
        ctx.globalAlpha = overlay.alpha;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - overlay.size);
        ctx.lineTo(p.x + overlay.size, p.y);
        ctx.lineTo(p.x, p.y + overlay.size);
        ctx.lineTo(p.x - overlay.size, p.y);
        ctx.closePath();
        ctx.fill();
        ctx.globalAlpha = 1;
      } else if (overlay.kind === 'flash') {
        const detP = hexToPixel(om.to, hexSize);

        ctx.fillStyle = overlay.color;
        ctx.globalAlpha = overlay.alpha;
        ctx.beginPath();
        ctx.arc(detP.x, detP.y, overlay.size, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      } else if (overlay.kind === 'ring') {
        const detP = hexToPixel(om.to, hexSize);

        ctx.strokeStyle = overlay.color;
        ctx.lineWidth = overlay.lineWidth ?? 2;
        ctx.globalAlpha = overlay.alpha;
        ctx.beginPath();
        ctx.arc(detP.x, detP.y, overlay.size, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 1;
      } else {
        const detP = hexToPixel(om.to, hexSize);
        const count = overlay.count ?? 8;
        const seed = (detP.x * 5 + detP.y * 7) | 0;

        ctx.strokeStyle = overlay.color;
        ctx.lineWidth = 1.5;
        ctx.globalAlpha = overlay.alpha;
        for (let d = 0; d < count; d++) {
          const angle = (seed + d * ((Math.PI * 2) / count)) % (Math.PI * 2);
          const innerR = overlay.size * 0.2;
          const outerR = overlay.size;
          ctx.beginPath();
          ctx.moveTo(
            detP.x + Math.cos(angle) * innerR,
            detP.y + Math.sin(angle) * innerR,
          );
          ctx.lineTo(
            detP.x + Math.cos(angle) * outerR,
            detP.y + Math.sin(angle) * outerR,
          );
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
    }
  }
};

export interface RenderTorpedoGuidanceInput {
  ctx: CanvasRenderingContext2D;
  state: GameState;
  playerId: PlayerId;
  planningState: PlanningState;
  isAnimating: boolean;
  hexSize: number;
  now: number;
  zoom: number;
}

export const renderTorpedoGuidance = ({
  ctx,
  state,
  playerId,
  planningState,
  isAnimating,
  hexSize,
  now: _now,
  zoom,
}: RenderTorpedoGuidanceInput): void => {
  if (state.phase !== 'ordnance' || state.activePlayer !== playerId) {
    return;
  }

  if (isAnimating) return;

  const selectedId = planningState.selectedShipId;

  if (!selectedId) return;

  const ship = state.ships.find((s) => s.id === selectedId);

  if (ship?.lifecycle !== 'active') return;

  // Halos are live whenever the selected ship *could* launch a torpedo —
  // no modal "aiming mode" toggle. Clicking a direction sets the boost
  // aim; the TORPEDO button commits the launch with whatever aim is
  // currently selected (coast by default).
  const stats = SHIP_STATS[ship.type];
  if (!stats?.canLaunchTorpedoes) return;
  // Hide the aim halos when the ship cannot actually commit a torpedo
  // (cargo full, disabled, landed, resupplied, etc.) — otherwise the
  // player sees controls for an unreachable action.
  const TORPEDO_MASS = 20;
  if (stats.cargo - ship.cargoUsed < TORPEDO_MASS) return;
  if (ship.damage.disabledTurns > 0) return;
  if (ship.lifecycle !== 'active') return;
  if (ship.resuppliedThisTurn) return;

  const shipPos = hexToPixel(ship.position, hexSize);
  const accel = planningState.torpedoAccel;
  const accelSteps = planningState.torpedoAccelSteps;

  const isX2 = accelSteps === 2;

  for (let d = 0; d < 6; d++) {
    const targetHex = hexAdd(ship.position, HEX_DIRECTIONS[d]);
    const tp = hexToPixel(targetHex, hexSize);
    const isActive = accel === d;

    ctx.fillStyle = isActive
      ? isX2
        ? 'rgba(255, 60, 60, 0.7)'
        : 'rgba(255, 120, 60, 0.6)'
      : 'rgba(255, 120, 60, 0.12)';
    ctx.strokeStyle = isActive
      ? isX2
        ? '#ff4444'
        : '#ff7744'
      : 'rgba(255, 120, 60, 0.3)';
    ctx.lineWidth = isActive ? 2 : 1.5;

    ctx.beginPath();
    ctx.arc(tp.x, tp.y, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    if (isActive && isX2) {
      ctx.beginPath();
      ctx.arc(tp.x, tp.y, 13, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (isActive) {
      const steps = accelSteps ?? 1;
      const boost = HEX_DIRECTIONS[d];
      const torpVel = {
        dq: ship.velocity.dq + boost.dq * steps,
        dr: ship.velocity.dr + boost.dr * steps,
      };
      ctx.strokeStyle = isX2
        ? 'rgba(255, 72, 72, 0.72)'
        : 'rgba(255, 138, 72, 0.72)';
      ctx.lineWidth = screenLineWidth(1.6, zoom);
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(shipPos.x, shipPos.y);
      let cursor = ship.position;
      for (let step = 1; step <= 3; step++) {
        cursor = hexAdd(cursor, torpVel);
        const pt = hexToPixel(cursor, hexSize);
        ctx.lineTo(pt.x, pt.y);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      cursor = ship.position;
      ctx.fillStyle = isX2
        ? 'rgba(255, 90, 90, 0.85)'
        : 'rgba(255, 160, 90, 0.85)';
      for (let step = 1; step <= 3; step++) {
        cursor = hexAdd(cursor, torpVel);
        const pt = hexToPixel(cursor, hexSize);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(255, 240, 200, 0.95)';
      ctx.font = scaledFont('bold 12px monospace', zoom);
      ctx.fillText(`\u00d7${steps}`, tp.x, tp.y + 4);
    }
  }

  const isTouchLayout =
    typeof window !== 'undefined' && window.innerWidth <= 640;
  const verb = isTouchLayout ? 'Tap' : 'Click';
  const helperText =
    accel !== null
      ? `TORPEDO \u00d7${accelSteps ?? 1} \u2014 ${
          isX2
            ? `${verb.toLowerCase()} again to cancel`
            : `${verb.toLowerCase()} again for \u00d72`
        }`
      : `${verb} direction for torpedo boost`;
  ctx.font = scaledFont('11px monospace', zoom);
  ctx.textAlign = 'center';
  const textY = shipPos.y - 20 / Math.max(zoom, 0.5);
  const padX = 5 / Math.max(zoom, 0.5);
  const boxH = 14 / Math.max(zoom, 0.5);
  const textW = ctx.measureText(helperText).width;
  ctx.fillStyle = 'rgba(6, 12, 24, 0.88)';
  ctx.fillRect(
    shipPos.x - textW / 2 - padX,
    textY - boxH * 0.78,
    textW + padX * 2,
    boxH,
  );
  ctx.fillStyle = 'rgba(255, 138, 72, 0.95)';
  ctx.fillText(helperText, shipPos.x, textY);
};

export interface RenderCombatOverlayInput {
  ctx: CanvasRenderingContext2D;
  state: GameState;
  playerId: PlayerId;
  planningState: PlanningState;
  map: SolarSystemMap | null;
  isAnimating: boolean;
  hexSize: number;
  now: number;
  zoom: number;
}

export const renderCombatOverlay = ({
  ctx,
  state,
  playerId,
  planningState,
  map,
  isAnimating,
  hexSize,
  now,
  zoom,
}: RenderCombatOverlayInput): void => {
  if (state.phase !== 'combat' || state.activePlayer !== playerId) {
    return;
  }

  if (isAnimating) return;

  const pulse = 0.5 + 0.3 * Math.sin(now / 300);

  // Highlights
  const highlights = getCombatOverlayHighlights(
    state,
    playerId,
    planningState,
    map,
  );

  for (const ship of highlights.shipTargets) {
    const p = hexToPixel(ship.position, hexSize);

    ctx.strokeStyle = ship.isSelected
      ? `rgba(255, 80, 80, ${0.8 + pulse * 0.2})`
      : `rgba(255, 80, 80, ${0.2 + pulse * 0.15})`;
    ctx.lineWidth = ship.isSelected ? 2.5 : 1.5;

    ctx.beginPath();
    ctx.arc(p.x, p.y, ship.isSelected ? 16 : 13, 0, Math.PI * 2);
    ctx.stroke();
  }

  for (const ordnance of highlights.ordnanceTargets) {
    const p = hexToPixel(ordnance.position, hexSize);

    ctx.strokeStyle = ordnance.isSelected
      ? `rgba(255, 210, 80, ${0.8 + pulse * 0.2})`
      : `rgba(255, 210, 80, ${0.2 + pulse * 0.15})`;
    ctx.lineWidth = ordnance.isSelected ? 2.5 : 1.5;

    ctx.beginPath();
    ctx.rect(
      p.x - (ordnance.isSelected ? 10 : 8),
      p.y - (ordnance.isSelected ? 10 : 8),
      ordnance.isSelected ? 20 : 16,
      ordnance.isSelected ? 20 : 16,
    );
    ctx.stroke();
  }

  // Preview
  const preview = getCombatPreview(state, playerId, planningState, map);

  if (preview === null) return;

  const targetPos = hexToPixel(preview.targetPosition, hexSize);

  for (const attackerPosition of preview.attackerPositions) {
    const attackerPos = hexToPixel(attackerPosition, hexSize);

    ctx.strokeStyle = 'rgba(79, 195, 247, 0.55)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(attackerPos.x, attackerPos.y, 14, 0, Math.PI * 2);
    ctx.stroke();
  }

  for (const attackerPosition of preview.attackerPositions) {
    const attackerPos = hexToPixel(attackerPosition, hexSize);

    ctx.strokeStyle = 'rgba(255, 80, 80, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(attackerPos.x, attackerPos.y);
    ctx.lineTo(targetPos.x, targetPos.y);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  ctx.save();
  ctx.textAlign = 'center';

  // Compact shot quality label. Odds already captures attack vs defense; keep
  // the map callout to the information needed for the immediate shot decision.
  ctx.font = scaledFont('bold 12px monospace', zoom);
  ctx.textBaseline = 'middle';
  const oddsW = ctx.measureText(preview.label).width;
  const gapW = preview.modLabel ? ctx.measureText('  ').width : 0;
  const modW = preview.modLabel ? ctx.measureText(preview.modLabel).width : 0;
  const uiScale = 1 / Math.max(zoom, 0.001);
  const textW = oddsW + gapW + modW;
  const padX = 7 * uiScale;
  const badgeW = Math.max(38 * uiScale, textW + padX * 2);
  const badgeH = 18 * uiScale;
  const badgeRadius = 5 * uiScale;
  const badgeBottomY = targetPos.y - 24;
  const badgeY = badgeBottomY - badgeH;
  const badgeTextY = badgeY + badgeH / 2;
  const textStartX = targetPos.x - textW / 2;
  const badgeX = targetPos.x - badgeW / 2;

  ctx.fillStyle = 'rgba(5, 8, 18, 0.78)';
  ctx.strokeStyle = 'rgba(255, 221, 87, 0.32)';
  ctx.lineWidth = 1 * uiScale;
  ctx.beginPath();
  ctx.roundRect(badgeX, badgeY, badgeW, badgeH, badgeRadius);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = '#ffdd57';
  ctx.fillText(preview.label, textStartX + oddsW / 2, badgeTextY);

  if (preview.modLabel) {
    ctx.fillStyle = preview.modColor;
    ctx.fillText(
      preview.modLabel,
      textStartX + oddsW + gapW + modW / 2,
      badgeTextY,
    );
  }

  ctx.restore();
};
