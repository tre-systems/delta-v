// Low-level Canvas drawing primitives for ships, ordnance,
// and movement interpolation.
// Pure functions extracted from Renderer — no class state
// dependencies.

import { SHIP_STATS, type ShipType } from '../../shared/constants';
import {
  type HexCoord,
  hexAdd,
  hexToPixel,
  type PixelCoord,
} from '../../shared/hex';
import type { PlayerId } from '../../shared/types/domain';

// Scale a CSS font string so text stays at a fixed screen size
// regardless of the camera zoom level applied to the canvas.
export const scaledFont = (font: string, zoom: number): string =>
  font.replace(/(\d+(?:\.\d+)?)px/, (_, size) => `${Number(size) / zoom}px`);

const MIN_ZOOM_FOR_VISIBILITY = 0.1;

export const screenLineWidth = (screenPixels: number, zoom: number): number =>
  screenPixels / Math.max(zoom, MIN_ZOOM_FOR_VISIBILITY);

export const minScreenScale = (
  zoom: number,
  minimumReadableZoom = 0.9,
): number =>
  Math.max(1, minimumReadableZoom / Math.max(zoom, MIN_ZOOM_FOR_VISIBILITY));

export const screenDash = (dash: number[], zoom: number): number[] =>
  dash.map((value) => screenLineWidth(value, zoom));

// Viewer-aware colour helpers. For spectators (playerId === -1),
// anchor P0 as 'own' and P1 as 'enemy' so two fleets remain distinct.
export type ViewerSide = 'own' | 'enemy';

export const SPECTATOR_PLAYER_ID = -1 as const;

export const viewerSideFor = (
  owner: PlayerId,
  playerId: PlayerId | -1,
): ViewerSide => {
  if (playerId === SPECTATOR_PLAYER_ID) {
    return owner === 0 ? 'own' : 'enemy';
  }
  return owner === playerId ? 'own' : 'enemy';
};

export const isOwnShipForViewer = (
  owner: PlayerId,
  playerId: PlayerId | -1,
): boolean => viewerSideFor(owner, playerId) === 'own';

export type DrawShipIconInput = {
  ctx: CanvasRenderingContext2D;
  x: number;
  y: number;
  owner: PlayerId;
  playerId: PlayerId;
  alpha: number;
  heading: number;
  disabledTurns?: number;
  shipType?: ShipType;
  zoom?: number;
};

// Draw a ship icon (arrow or octagon for orbital base)
// at the given position.
export const drawShipIcon = ({
  ctx,
  x,
  y,
  owner,
  playerId,
  alpha,
  heading,
  disabledTurns = 0,
  shipType,
  zoom = 1,
}: DrawShipIconInput): void => {
  const isOwn = isOwnShipForViewer(owner, playerId);
  const color = isOwn
    ? `rgba(100, 220, 255, ${alpha})`
    : `rgba(255, 177, 59, ${alpha})`;
  const glowColor = isOwn
    ? `rgba(100, 220, 255, ${alpha * 0.65})`
    : `rgba(255, 177, 59, ${alpha * 0.65})`;
  const haloColor = isOwn
    ? `rgba(100, 220, 255, ${alpha * 0.14})`
    : `rgba(255, 177, 59, ${alpha * 0.14})`;

  const stats = shipType ? SHIP_STATS[shipType] : undefined;
  const combat = stats?.combat ?? 2;

  const visibilityScale = minScreenScale(zoom);
  const baseSize = combat >= 15 ? 14 : combat >= 8 ? 12 : combat >= 4 ? 11 : 10;
  const size = baseSize * visibilityScale;

  ctx.save();
  ctx.translate(x, y);

  // Damage glow for disabled ships (flickering red/orange)
  if (disabledTurns > 0) {
    const flickerPhase = performance.now() / 200 + x * 0.1;

    const intensity =
      0.3 + 0.2 * Math.sin(flickerPhase) + 0.1 * Math.sin(flickerPhase * 2.7);

    const glowColor =
      disabledTurns >= 4
        ? `rgba(255, 50, 50, ${intensity})`
        : `rgba(255, 150, 50, ${intensity})`;

    const glowRadius = 10 + disabledTurns;

    ctx.fillStyle = glowColor;
    ctx.beginPath();
    ctx.arc(0, 0, glowRadius, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.fillStyle = haloColor;
  ctx.beginPath();
  ctx.arc(0, 0, (size + 8) * 0.9, 0, Math.PI * 2);
  ctx.fill();

  ctx.rotate(heading);
  ctx.fillStyle = color;
  ctx.shadowColor = glowColor;
  ctx.shadowBlur = 7 * visibilityScale;
  ctx.beginPath();

  if (shipType === 'orbitalBase') {
    const r = 12 * visibilityScale;

    for (let i = 0; i < 8; i++) {
      const angle = (Math.PI * 2 * i) / 8 - Math.PI / 8;
      const px = Math.cos(angle) * r;
      const py = Math.sin(angle) * r;

      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }

    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = color;
    ctx.lineWidth = screenLineWidth(1.8, zoom);
    ctx.beginPath();
    ctx.arc(0, 0, 6 * visibilityScale, 0, Math.PI * 2);
    ctx.stroke();
  } else {
    ctx.moveTo(size, 0);
    ctx.lineTo(-size * 0.6, -size * 0.5);
    ctx.lineTo(-size * 0.3, 0);
    ctx.lineTo(-size * 0.6, size * 0.5);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = color;
    ctx.lineWidth = screenLineWidth(1.45, zoom);
    ctx.stroke();
  }

  ctx.restore();
};

// Draw a thrust exhaust trail behind a moving ship.
export const drawThrustTrail = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  angle: number,
  progress: number,
): void => {
  const len = 12 + Math.sin(progress * 20) * 4;
  const spread = 0.3;
  const alpha = 0.6 * (1 - progress);

  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);

  const grad = ctx.createLinearGradient(0, 0, len, 0);
  grad.addColorStop(0, `rgba(255, 200, 50, ${alpha})`);
  grad.addColorStop(0.5, `rgba(255, 100, 20, ${alpha * 0.5})`);
  grad.addColorStop(1, 'transparent');

  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(0, -3);
  ctx.lineTo(len, -len * spread);
  ctx.lineTo(len, len * spread);
  ctx.lineTo(0, 3);
  ctx.closePath();
  ctx.fill();

  ctx.restore();
};

// Smoothly interpolate a position along a hex path
// with ease-in-out.
export const interpolatePath = (
  path: HexCoord[],
  progress: number,
  hexSize: number,
): PixelCoord => {
  if (path.length <= 1) return hexToPixel(path[0], hexSize);

  // Ease in-out
  const t =
    progress < 0.5 ? 2 * progress * progress : 1 - (-2 * progress + 2) ** 2 / 2;

  const totalSegments = path.length - 1;
  const pathT = t * totalSegments;
  const segIndex = Math.min(Math.floor(pathT), totalSegments - 1);
  const segT = pathT - segIndex;

  const from = hexToPixel(path[segIndex], hexSize);
  const to = hexToPixel(path[segIndex + 1], hexSize);

  return {
    x: from.x + (to.x - from.x) * segT,
    y: from.y + (to.y - from.y) * segT,
  };
};

// Draw an ordnance velocity vector (dashed line from
// current position to next).
export const drawOrdnanceVelocity = (
  ctx: CanvasRenderingContext2D,
  position: HexCoord,
  velocity: { dq: number; dr: number },
  px: PixelCoord,
  color: string,
  hexSize: number,
): void => {
  if (velocity.dq === 0 && velocity.dr === 0) return;

  const dest = hexToPixel(hexAdd(position, velocity), hexSize);

  ctx.strokeStyle = color;
  ctx.globalAlpha = 0.42;
  ctx.lineWidth = 0.75;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(px.x, px.y);
  ctx.lineTo(dest.x, dest.y);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
};
