import {
  BASE_DETECTION_RANGE,
  SHIP_DETECTION_RANGE,
} from '../../shared/constants';
import {
  HEX_DIRECTIONS,
  type HexCoord,
  hexAdd,
  hexKey,
  hexToPixel,
  hexVecLength,
  type PixelCoord,
  parseHexKey,
} from '../../shared/hex';
import { predictDestination } from '../../shared/movement';
import type {
  GameState,
  PlayerId,
  Ship,
  ShipMovement,
  SolarSystemMap,
} from '../../shared/types/domain';
import {
  isOwnShipForViewer,
  SPECTATOR_PLAYER_ID,
  scaledFont,
  screenDash,
  screenLineWidth,
} from './draw';

const isShipDetectedForViewer = (
  ship: Pick<Ship, 'owner' | 'detected'>,
  playerId: PlayerId,
): boolean =>
  (playerId as number) === SPECTATOR_PLAYER_ID ||
  ship.owner === playerId ||
  ship.detected === true;

export interface CircleOverlayView {
  center: PixelCoord;
  radius: number;
  color: string;
  lineWidth: number;
  lineDash: number[];
}

export interface TrailView {
  points: PixelCoord[];
  lineColor: string;
  lineWidth: number;
  lineDash: number[];
  waypointColor: string | null;
  waypointRadius: number;
}

export interface VelocityVectorView {
  from: PixelCoord;
  to: PixelCoord;
  color: string;
  lineWidth: number;
  lineDash: number[];
  arrowHead: {
    left: PixelCoord;
    right: PixelCoord;
  } | null;
  ghostDot: {
    position: PixelCoord;
    color: string;
    radius: number;
  } | null;
  speedLabel: {
    text: string;
    position: PixelCoord;
    color: string;
  } | null;
}

export interface MovementPathView {
  points: PixelCoord[];
  color: string;
  lineWidth: number;
  lineDash: number[];
  passedWaypoints: PixelCoord[];
  waypointRadius: number;
}

export const buildDetectionRangeViews = (
  state: GameState,
  playerId: PlayerId,
  selectedShipId: string | null,
  map: SolarSystemMap,
  hexSize: number,
): CircleOverlayView[] => {
  const views: CircleOverlayView[] = [];

  const selectedShip = state.ships.find(
    (ship) =>
      ship.id === selectedShipId &&
      ship.owner === playerId &&
      ship.lifecycle !== 'destroyed',
  );

  if (selectedShip) {
    views.push({
      center: hexToPixel(selectedShip.position, hexSize),
      radius: SHIP_DETECTION_RANGE * hexSize * 1.73,
      color: 'rgba(100, 220, 255, 0.16)',
      lineWidth: 1.35,
      lineDash: [4, 6],
    });
  }

  const player = playerId >= 0 ? state.players[playerId] : null;
  const destroyed = new Set(state.destroyedBases);

  for (const key of player?.bases ?? []) {
    if (destroyed.has(key)) continue;

    const hex = map.hexes.get(key);

    if (!hex?.base) continue;

    views.push({
      center: hexToPixel(parseHexKey(key), hexSize),
      radius: BASE_DETECTION_RANGE * hexSize * 1.73,
      color: 'rgba(100, 220, 255, 0.1)',
      lineWidth: 1.2,
      lineDash: [3, 8],
    });
  }

  return views;
};

const buildArrowHead = (
  from: PixelCoord,
  to: PixelCoord,
  headLen: number,
): { left: PixelCoord; right: PixelCoord } => {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.sqrt(dx * dx + dy * dy);

  if (len === 0) return { left: to, right: to };

  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;

  return {
    left: {
      x: to.x - ux * headLen + px * headLen * 0.4,
      y: to.y - uy * headLen + py * headLen * 0.4,
    },
    right: {
      x: to.x - ux * headLen - px * headLen * 0.4,
      y: to.y - uy * headLen - py * headLen * 0.4,
    },
  };
};

export const buildVelocityVectorViews = (
  state: GameState,
  playerId: PlayerId,
  hexSize: number,
): VelocityVectorView[] => {
  const views: VelocityVectorView[] = [];

  // Ship vectors
  for (const ship of state.ships) {
    if (
      ship.lifecycle !== 'active' ||
      !isShipDetectedForViewer(ship, playerId)
    ) {
      continue;
    }

    const from = hexToPixel(ship.position, hexSize);
    const predicted = predictDestination(ship);
    const to = hexToPixel(predicted, hexSize);

    if (predicted.q === ship.position.q && predicted.r === ship.position.r) {
      continue;
    }

    const isOwn = isOwnShipForViewer(ship.owner, playerId);
    const speed = hexVecLength(ship.velocity);
    const color = isOwn
      ? 'rgba(100, 220, 255, 0.36)'
      : 'rgba(255, 177, 59, 0.36)';

    views.push({
      from,
      to,
      color,
      lineWidth: 1.7,
      lineDash: [4, 4],
      arrowHead: buildArrowHead(from, to, 6),
      ghostDot: isOwn
        ? {
            position: to,
            color: 'rgba(100, 220, 255, 0.24)',
            radius: 4.5,
          }
        : null,
      speedLabel:
        !isOwn && speed >= 1
          ? {
              text: `v${Math.round(speed)}`,
              position: {
                x: (from.x + to.x) / 2,
                y: (from.y + to.y) / 2 - 5,
              },
              color: 'rgba(255, 177, 59, 0.42)',
            }
          : null,
    });
  }

  // Ordnance vectors (torpedoes, nukes)
  for (const ordnance of state.ordnance) {
    if (ordnance.lifecycle !== 'active' || ordnance.type === 'mine') {
      continue;
    }

    const from = hexToPixel(ordnance.position, hexSize);
    const predicted = predictDestination(ordnance);
    const to = hexToPixel(predicted, hexSize);

    if (
      predicted.q === ordnance.position.q &&
      predicted.r === ordnance.position.r
    ) {
      continue;
    }

    const isOwn = isOwnShipForViewer(ordnance.owner, playerId);
    const color = isOwn
      ? 'rgba(100, 220, 255, 0.18)'
      : 'rgba(255, 177, 59, 0.18)';

    views.push({
      from,
      to,
      color,
      lineWidth: 1.25,
      lineDash: [2, 4],
      arrowHead: buildArrowHead(from, to, 4),
      ghostDot: null,
      speedLabel: null,
    });
  }

  return views;
};

export const buildShipTrailViews = (
  state: GameState,
  playerId: PlayerId,
  shipTrails: Map<string, HexCoord[]>,
  hexSize: number,
): TrailView[] => {
  const views: TrailView[] = [];

  for (const [shipId, trail] of shipTrails) {
    if (trail.length < 2) continue;

    const ship = state.ships.find((candidate) => candidate.id === shipId);

    if (!ship) continue;

    if (!isShipDetectedForViewer(ship, playerId)) {
      continue;
    }

    const isOwn = isOwnShipForViewer(ship.owner, playerId);

    views.push({
      points: trail.map((hex) => hexToPixel(hex, hexSize)),
      lineColor: isOwn
        ? 'rgba(100, 220, 255, 0.13)'
        : 'rgba(255, 177, 59, 0.13)',
      lineWidth: 1.45,
      lineDash: [],
      waypointColor: isOwn
        ? 'rgba(100, 220, 255, 0.22)'
        : 'rgba(255, 177, 59, 0.22)',
      waypointRadius: 1.5,
    });
  }

  return views;
};

export const buildOrdnanceTrailViews = (
  state: GameState,
  playerId: PlayerId,
  ordnanceTrails: Map<string, HexCoord[]>,
  hexSize: number,
): TrailView[] => {
  const views: TrailView[] = [];

  for (const [ordnanceId, trail] of ordnanceTrails) {
    if (trail.length < 2) continue;

    const ordnance = state.ordnance.find(
      (candidate) => candidate.id === ordnanceId,
    );
    const isOwn = ordnance
      ? isOwnShipForViewer(ordnance.owner, playerId)
      : false;

    views.push({
      points: trail.map((hex) => hexToPixel(hex, hexSize)),
      lineColor: isOwn ? 'rgba(100, 220, 255, 0.1)' : 'rgba(255, 177, 59, 0.1)',
      lineWidth: 1.15,
      lineDash: [2, 4],
      waypointColor: null,
      waypointRadius: 0,
    });
  }

  return views;
};

export interface BaseThreatView {
  hexCenter: PixelCoord;
  radius: number;
}

export const buildBaseThreatZoneViews = (
  state: GameState,
  playerId: PlayerId,
  map: SolarSystemMap,
  hexSize: number,
): BaseThreatView[] => {
  const views: BaseThreatView[] = [];
  const destroyed = new Set(state.destroyedBases);
  const seen = new Set<string>();

  for (let p = 0; p < state.players.length; p++) {
    if (p === playerId) continue;
    for (const key of state.players[p]?.bases ?? []) {
      if (destroyed.has(key)) continue;

      const hex = map.hexes.get(key);

      if (!hex?.base) continue;

      const baseCoord = parseHexKey(key);

      for (const dir of HEX_DIRECTIONS) {
        const adj = hexAdd(baseCoord, dir);
        const adjKey = hexKey(adj);

        if (seen.has(adjKey)) continue;

        const adjHex = map.hexes.get(adjKey);

        if (!adjHex?.gravity) continue;

        if (adjHex.gravity.bodyName !== hex.base.bodyName) {
          continue;
        }

        seen.add(adjKey);
        views.push({
          hexCenter: hexToPixel(adj, hexSize),
          radius: hexSize * 0.85,
        });
      }
    }
  }

  return views;
};

export const buildMovementPathViews = (
  state: GameState,
  playerId: PlayerId,
  movements: ShipMovement[],
  progress: number,
  hexSize: number,
): MovementPathView[] => {
  const views: MovementPathView[] = [];

  for (const movement of movements) {
    const ship = state.ships.find(
      (candidate) => candidate.id === movement.shipId,
    );

    if (!ship) continue;

    if (!isShipDetectedForViewer(ship, playerId)) {
      continue;
    }

    if (movement.path.length < 2) continue;

    const totalSegments = movement.path.length - 1;
    const passedSegments = Math.floor(progress * totalSegments);

    const color = isOwnShipForViewer(ship.owner, playerId)
      ? 'rgba(100, 220, 255, 0.36)'
      : 'rgba(255, 177, 59, 0.36)';

    views.push({
      points: movement.path.map((hex) => hexToPixel(hex, hexSize)),
      color,
      lineWidth: 1.45,
      lineDash: [3, 5],
      passedWaypoints: movement.path
        .slice(1, Math.min(passedSegments + 1, movement.path.length))
        .map((hex) => hexToPixel(hex, hexSize)),
      waypointRadius: 2,
    });
  }

  return views;
};

const drawVectorArrowHead = (
  ctx: CanvasRenderingContext2D,
  vector: VelocityVectorView,
  zoom: number,
): void => {
  if (!vector.arrowHead) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = screenLineWidth(vector.lineWidth, zoom);
  ctx.beginPath();
  ctx.moveTo(vector.arrowHead.left.x, vector.arrowHead.left.y);
  ctx.lineTo(vector.to.x, vector.to.y);
  ctx.lineTo(vector.arrowHead.right.x, vector.arrowHead.right.y);
  ctx.stroke();
  ctx.restore();
};

const drawVectorGhostDot = (
  ctx: CanvasRenderingContext2D,
  vector: VelocityVectorView,
): void => {
  if (!vector.ghostDot) return;
  ctx.fillStyle = vector.ghostDot.color;
  ctx.beginPath();
  ctx.arc(
    vector.ghostDot.position.x,
    vector.ghostDot.position.y,
    vector.ghostDot.radius,
    0,
    Math.PI * 2,
  );
  ctx.fill();
};

const drawVectorSpeedLabel = (
  ctx: CanvasRenderingContext2D,
  vector: VelocityVectorView,
  zoom: number,
): void => {
  if (!vector.speedLabel) return;
  ctx.fillStyle = vector.speedLabel.color;
  ctx.font = scaledFont('9px monospace', zoom);
  ctx.textAlign = 'center';
  ctx.fillText(
    vector.speedLabel.text,
    vector.speedLabel.position.x,
    vector.speedLabel.position.y,
  );
};

export const drawVelocityVectorLayer = (
  ctx: CanvasRenderingContext2D,
  state: GameState,
  playerId: PlayerId,
  hexSize: number,
  zoom: number,
): void => {
  for (const vector of buildVelocityVectorViews(state, playerId, hexSize)) {
    ctx.save();
    ctx.strokeStyle = vector.color;
    ctx.lineWidth = screenLineWidth(vector.lineWidth, zoom);
    ctx.shadowColor = vector.color;
    ctx.shadowBlur = 3;
    ctx.setLineDash(screenDash(vector.lineDash, zoom));
    ctx.beginPath();
    ctx.moveTo(vector.from.x, vector.from.y);
    ctx.lineTo(vector.to.x, vector.to.y);
    ctx.stroke();
    ctx.setLineDash([]);
    drawVectorArrowHead(ctx, vector, zoom);
    ctx.restore();
    drawVectorGhostDot(ctx, vector);
    drawVectorSpeedLabel(ctx, vector, zoom);
  }
};
