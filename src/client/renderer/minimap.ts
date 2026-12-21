import { type HexCoord, hexToPixel } from '../../shared/hex';
import type {
  GameState,
  PlayerId,
  SolarSystemMap,
} from '../../shared/types/domain';
import { getObjectiveBearingTargetHex } from '../game/navigation';
import type { Camera } from './camera';
import { isOwnShipForViewer, SPECTATOR_PLAYER_ID } from './draw';

export interface MinimapFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  padding: number;
}

export interface MinimapLayout extends MinimapFrame {
  scale: number;
  worldMinX: number;
  worldMinY: number;
  worldWidth: number;
  worldHeight: number;
  offsetX: number;
  offsetY: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface ScreenRect extends ScreenPoint {
  width: number;
  height: number;
}

export interface ReplayBarRect {
  left: number;
  right: number;
  top: number;
}

const MINIMAP_EDGE_PX = 12;
const MINIMAP_COMPACT_BASE_WIDTH_PX = 90;
const MINIMAP_DESKTOP_BASE_WIDTH_PX = 120;
const MINIMAP_COMPACT_EXTRA_BOTTOM_GAP_PX = 14;

const isCompactMinimap = (screenWidth: number, screenHeight: number): boolean =>
  screenWidth < 600 || (screenHeight <= 560 && screenWidth > screenHeight);

export const deriveMinimapBottomOffset = (
  screenWidth: number,
  screenHeight: number,
  replayBarRect: ReplayBarRect | null,
): number => {
  if (!isCompactMinimap(screenWidth, screenHeight) || !replayBarRect) {
    return 0;
  }

  const minimapRightEdge =
    MINIMAP_EDGE_PX + MINIMAP_COMPACT_BASE_WIDTH_PX + MINIMAP_EDGE_PX;
  const replayBarTouchesMinimapRail =
    replayBarRect.left < minimapRightEdge &&
    replayBarRect.right > MINIMAP_EDGE_PX;

  return replayBarTouchesMinimapRail
    ? Math.max(0, Math.ceil(screenHeight - replayBarRect.top))
    : 0;
};

export const getMinimapFrame = (
  screenWidth: number,
  screenHeight: number,
  hudTopOffset = 0,
  mapAspect = 1,
  hudBottomOffset = 0,
): MinimapFrame => {
  const isCompact = isCompactMinimap(screenWidth, screenHeight);
  const baseWidth = isCompact
    ? MINIMAP_COMPACT_BASE_WIDTH_PX
    : MINIMAP_DESKTOP_BASE_WIDTH_PX;
  const aspect = Math.max(1, Math.min(mapAspect, 2));
  const compactTopInset = Math.max(90, hudTopOffset + 8);
  const compactBottomGap =
    hudBottomOffset > 0 ? MINIMAP_COMPACT_EXTRA_BOTTOM_GAP_PX : 0;
  const compactBottomInset = Math.max(
    12,
    hudBottomOffset + 8 + (isCompact ? compactBottomGap : 0),
  );
  const compactAvailableHeight = Math.max(
    60,
    screenHeight - compactTopInset - compactBottomInset,
  );
  const compactHeight = Math.min(
    Math.round(baseWidth * aspect),
    compactAvailableHeight,
  );
  const compactWidth = Math.round(compactHeight / aspect);
  const width = isCompact ? compactWidth : baseWidth;
  const height = isCompact ? compactHeight : Math.round(baseWidth * aspect);
  const compactY = screenHeight - height - compactBottomInset;

  return {
    x: 12,
    y: isCompact
      ? Math.max(compactTopInset, compactY)
      : screenHeight - height - 12,
    width,
    height,
    padding: 6,
  };
};

export const createMinimapLayout = (
  bounds: SolarSystemMap['bounds'],
  screenWidth: number,
  screenHeight: number,
  hexSize: number,
  hudTopOffset = 0,
  hudBottomOffset = 0,
): MinimapLayout => {
  const worldMinX = hexToPixel({ q: bounds.minQ, r: 0 }, hexSize).x;
  const worldMaxX = hexToPixel({ q: bounds.maxQ, r: 0 }, hexSize).x;

  const midQ = Math.round((bounds.minQ + bounds.maxQ) / 2);
  const worldMinY = hexToPixel({ q: midQ, r: bounds.minR }, hexSize).y;
  const worldMaxY = hexToPixel({ q: midQ, r: bounds.maxR }, hexSize).y;

  const mapAspect =
    (worldMaxY - worldMinY) / Math.max(1, worldMaxX - worldMinX);
  const frame = getMinimapFrame(
    screenWidth,
    screenHeight,
    hudTopOffset,
    mapAspect,
    hudBottomOffset,
  );

  const worldWidth = worldMaxX - worldMinX || 1;
  const worldHeight = worldMaxY - worldMinY || 1;

  const innerWidth = frame.width - frame.padding * 2;
  const innerHeight = frame.height - frame.padding * 2;

  const scale = Math.min(innerWidth / worldWidth, innerHeight / worldHeight);

  return {
    ...frame,
    scale,
    worldMinX,
    worldMinY,
    worldWidth,
    worldHeight,
    offsetX: frame.x + frame.padding + (innerWidth - worldWidth * scale) / 2,
    offsetY: frame.y + frame.padding + (innerHeight - worldHeight * scale) / 2,
  };
};

export const isPointInMinimap = (
  frame: MinimapFrame,
  point: ScreenPoint,
): boolean => {
  return (
    point.x >= frame.x &&
    point.x <= frame.x + frame.width &&
    point.y >= frame.y &&
    point.y <= frame.y + frame.height
  );
};

export const projectWorldToMinimap = (
  layout: MinimapLayout,
  point: ScreenPoint,
): ScreenPoint => {
  return {
    x: layout.offsetX + (point.x - layout.worldMinX) * layout.scale,
    y: layout.offsetY + (point.y - layout.worldMinY) * layout.scale,
  };
};

export const projectMinimapToWorld = (
  layout: MinimapLayout,
  point: ScreenPoint,
): ScreenPoint => {
  return {
    x: (point.x - layout.offsetX) / layout.scale + layout.worldMinX,
    y: (point.y - layout.offsetY) / layout.scale + layout.worldMinY,
  };
};

export const clipViewportToMinimap = (
  layout: MinimapLayout,
  viewport: ScreenRect,
): ScreenRect => {
  const x = Math.max(layout.x + 1, viewport.x);
  const y = Math.max(layout.y + 1, viewport.y);

  const right = Math.min(
    layout.x + layout.width - 1,
    viewport.x + viewport.width,
  );

  const bottom = Math.min(
    layout.y + layout.height - 1,
    viewport.y + viewport.height,
  );

  return {
    x,
    y,
    width: right - x,
    height: bottom - y,
  };
};

const isShipVisibleToViewer = (
  ship: { owner: PlayerId; detected?: boolean },
  playerId: PlayerId | -1,
): boolean =>
  playerId === SPECTATOR_PLAYER_ID ||
  ship.owner === playerId ||
  ship.detected === true;

export interface MinimapCameraView {
  x: number;
  y: number;
  zoom: number;
}

export interface MinimapDotView {
  position: ScreenPoint;
  radius: number;
  color: string;
  alpha: number;
}

export interface MinimapTrailView {
  points: ScreenPoint[];
  color: string;
}

export interface MinimapObjectiveBearingView {
  from: ScreenPoint;
  to: ScreenPoint;
}

export interface MinimapSceneView {
  bodies: MinimapDotView[];
  shipTrails: MinimapTrailView[];
  ships: MinimapDotView[];
  ordnance: MinimapDotView[];
  viewport: ScreenRect | null;
  objectiveBearing: MinimapObjectiveBearingView | null;
}

const projectHex = (
  layout: MinimapLayout,
  coord: HexCoord,
  hexSize: number,
): ScreenPoint => {
  const point = hexToPixel(coord, hexSize);

  return projectWorldToMinimap(layout, point);
};

const buildBodyDots = (
  map: SolarSystemMap,
  layout: MinimapLayout,
  hexSize: number,
): MinimapDotView[] => {
  return map.bodies.map((body) => ({
    position: projectHex(layout, body.center, hexSize),
    radius: Math.max(2, body.renderRadius * hexSize * layout.scale * 0.5),
    color: body.color,
    alpha: 0.7,
  }));
};

const buildShipTrailViews = (
  state: GameState,
  playerId: PlayerId,
  shipTrails: Map<string, HexCoord[]>,
  layout: MinimapLayout,
  hexSize: number,
): MinimapTrailView[] => {
  const trails: MinimapTrailView[] = [];

  for (const [shipId, trail] of shipTrails) {
    if (trail.length < 2) continue;

    const ship = state.ships.find((candidate) => candidate.id === shipId);

    if (!ship) continue;

    if (!isShipVisibleToViewer(ship, playerId)) {
      continue;
    }

    trails.push({
      points: trail.map((hex) => projectHex(layout, hex, hexSize)),
      color: isOwnShipForViewer(ship.owner, playerId)
        ? 'rgba(79, 195, 247, 0.14)'
        : 'rgba(255, 138, 101, 0.14)',
    });
  }

  return trails;
};

const buildShipDots = (
  state: GameState,
  playerId: PlayerId,
  layout: MinimapLayout,
  hexSize: number,
): MinimapDotView[] => {
  return state.ships
    .filter(
      (ship) =>
        ship.lifecycle !== 'destroyed' && isShipVisibleToViewer(ship, playerId),
    )
    .map((ship) => ({
      position: projectHex(layout, ship.position, hexSize),
      radius: 2.5,
      color: isOwnShipForViewer(ship.owner, playerId) ? '#4fc3f7' : '#ff8a65',
      alpha: 1,
    }));
};

const buildOrdnanceDots = (
  state: GameState,
  layout: MinimapLayout,
  hexSize: number,
): MinimapDotView[] => {
  return state.ordnance
    .filter((ordnance) => ordnance.lifecycle !== 'destroyed')
    .map((ordnance) => ({
      position: projectHex(layout, ordnance.position, hexSize),
      radius: 1.5,
      color: ordnance.type === 'nuke' ? '#ff4444' : '#ffb74d',
      alpha: 0.6,
    }));
};

const buildViewportView = (
  layout: MinimapLayout,
  camera: MinimapCameraView,
  screenWidth: number,
  screenHeight: number,
): ScreenRect | null => {
  const vpHalfW = screenWidth / 2 / camera.zoom;
  const vpHalfH = screenHeight / 2 / camera.zoom;

  const topLeft = projectWorldToMinimap(layout, {
    x: camera.x - vpHalfW,
    y: camera.y - vpHalfH,
  });

  const bottomRight = projectWorldToMinimap(layout, {
    x: camera.x + vpHalfW,
    y: camera.y + vpHalfH,
  });

  const viewport = clipViewportToMinimap(layout, {
    x: topLeft.x,
    y: topLeft.y,
    width: bottomRight.x - topLeft.x,
    height: bottomRight.y - topLeft.y,
  });

  return viewport.width > 2 && viewport.height > 2 ? viewport : null;
};

export const buildMinimapSceneView = (
  map: SolarSystemMap,
  state: GameState,
  playerId: PlayerId,
  shipTrails: Map<string, HexCoord[]>,
  layout: MinimapLayout,
  camera: MinimapCameraView,
  screenWidth: number,
  screenHeight: number,
  hexSize: number,
  selectedShipId: string | null,
): MinimapSceneView => {
  const selectedShip =
    selectedShipId === null
      ? undefined
      : state.ships.find(
          (ship) =>
            ship.id === selectedShipId && ship.lifecycle !== 'destroyed',
        );

  const targetHex =
    selectedShip &&
    getObjectiveBearingTargetHex(state, playerId, map, selectedShip);

  const objectiveBearing =
    selectedShip && targetHex
      ? {
          from: projectHex(layout, selectedShip.position, hexSize),
          to: projectHex(layout, targetHex, hexSize),
        }
      : null;

  return {
    bodies: buildBodyDots(map, layout, hexSize),
    shipTrails: buildShipTrailViews(
      state,
      playerId,
      shipTrails,
      layout,
      hexSize,
    ),
    ships: buildShipDots(state, playerId, layout, hexSize),
    ordnance: buildOrdnanceDots(state, layout, hexSize),
    viewport: buildViewportView(layout, camera, screenWidth, screenHeight),
    objectiveBearing,
  };
};

const drawMinimapChrome = (
  ctx: CanvasRenderingContext2D,
  mmX: number,
  mmY: number,
  mmW: number,
  mmH: number,
): void => {
  ctx.fillStyle = 'rgba(10, 10, 26, 0.8)';
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.15)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(mmX, mmY, mmW, mmH, 4);
  ctx.fill();
  ctx.stroke();
};

const drawMinimapTrail = (
  ctx: CanvasRenderingContext2D,
  points: { x: number; y: number }[],
  color: string,
): void => {
  if (points.length < 2) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length; i++) {
    ctx.lineTo(points[i].x, points[i].y);
  }
  ctx.stroke();
};

const drawMinimapViewport = (
  ctx: CanvasRenderingContext2D,
  viewport: { x: number; y: number; width: number; height: number },
): void => {
  ctx.fillStyle = 'rgba(79, 195, 247, 0.06)';
  ctx.fillRect(viewport.x, viewport.y, viewport.width, viewport.height);
  ctx.strokeStyle = 'rgba(79, 195, 247, 0.5)';
  ctx.lineWidth = 1;
  ctx.strokeRect(viewport.x, viewport.y, viewport.width, viewport.height);
};

const drawMinimapObjectiveBearing = (
  ctx: CanvasRenderingContext2D,
  bearing: MinimapObjectiveBearingView,
): void => {
  const { from, to } = bearing;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);

  if (len < 8) {
    return;
  }

  const ux = dx / len;
  const uy = dy / len;
  const arrowLen = Math.min(34, Math.max(12, len * 0.38));
  const tipX = from.x + ux * arrowLen;
  const tipY = from.y + uy * arrowLen;
  const head = 5;
  const ang = Math.atan2(uy, ux);

  ctx.save();
  ctx.strokeStyle = 'rgba(255, 224, 130, 0.95)';
  ctx.fillStyle = 'rgba(255, 224, 130, 0.95)';
  ctx.lineWidth = 2;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(tipX, tipY);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(
    tipX - head * Math.cos(ang - 0.5),
    tipY - head * Math.sin(ang - 0.5),
  );
  ctx.lineTo(
    tipX - head * Math.cos(ang + 0.5),
    tipY - head * Math.sin(ang + 0.5),
  );
  ctx.closePath();
  ctx.fill();
  ctx.restore();
};

export type DrawMinimapOverlayInput = {
  ctx: CanvasRenderingContext2D;
  map: SolarSystemMap;
  state: GameState;
  playerId: PlayerId;
  shipTrails: Map<string, HexCoord[]>;
  camera: Camera;
  screenW: number;
  screenH: number;
  hexSize: number;
  selectedShipId: string | null;
};

// Cache computed DOM measurements across 60fps animation frames so drawing
// the minimap does not force style/layout recalculation on every tick.
let cachedHudMetrics: {
  screenW: number;
  screenH: number;
  replayBarActive: boolean;
  inlineTopOffset: string;
  hudTopOffset: number;
  replayBarRect: DOMRect | null;
} | null = null;

const readCachedMinimapMetrics = (screenW: number, screenH: number) => {
  const replayBarActive = document.body.classList.contains('replay-bar-active');
  const inlineTopOffset =
    document.documentElement.style.getPropertyValue('--hud-top-offset');

  if (
    cachedHudMetrics &&
    cachedHudMetrics.screenW === screenW &&
    cachedHudMetrics.screenH === screenH &&
    cachedHudMetrics.replayBarActive === replayBarActive &&
    cachedHudMetrics.inlineTopOffset === inlineTopOffset
  ) {
    return cachedHudMetrics;
  }

  const parsedInline = parseFloat(inlineTopOffset);
  const hudTopOffset = Number.isFinite(parsedInline)
    ? parsedInline
    : parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(
          '--hud-top-offset',
        ) || '0',
      ) || 0;
  const replayBarRect = replayBarActive
    ? (document.getElementById('replayBar')?.getBoundingClientRect() ?? null)
    : null;

  cachedHudMetrics = {
    screenW,
    screenH,
    replayBarActive,
    inlineTopOffset,
    hudTopOffset,
    replayBarRect,
  };
  return cachedHudMetrics;
};

export const drawMinimapOverlay = (input: DrawMinimapOverlayInput): void => {
  const {
    ctx,
    map,
    state,
    playerId,
    shipTrails,
    camera,
    screenW,
    screenH,
    hexSize,
    selectedShipId,
  } = input;
  const { hudTopOffset, replayBarRect } = readCachedMinimapMetrics(
    screenW,
    screenH,
  );
  const hudBottomOffset = deriveMinimapBottomOffset(
    screenW,
    screenH,
    replayBarRect,
  );
  const layout = createMinimapLayout(
    map.bounds,
    screenW,
    screenH,
    hexSize,
    hudTopOffset,
    hudBottomOffset,
  );
  const { x: mmX, y: mmY, width: mmW, height: mmH } = layout;
  ctx.save();
  drawMinimapChrome(ctx, mmX, mmY, mmW, mmH);
  const scene = buildMinimapSceneView(
    map,
    state,
    playerId,
    shipTrails,
    layout,
    camera,
    screenW,
    screenH,
    hexSize,
    selectedShipId,
  );
  for (const body of scene.bodies) {
    ctx.fillStyle = body.color;
    ctx.globalAlpha = body.alpha;
    ctx.beginPath();
    ctx.arc(body.position.x, body.position.y, body.radius, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  for (const trail of scene.shipTrails) {
    drawMinimapTrail(ctx, trail.points, trail.color);
  }
  for (const ship of scene.ships) {
    ctx.fillStyle = ship.color;
    ctx.globalAlpha = ship.alpha;
    ctx.beginPath();
    ctx.arc(ship.position.x, ship.position.y, ship.radius, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  for (const ordnance of scene.ordnance) {
    ctx.fillStyle = ordnance.color;
    ctx.globalAlpha = ordnance.alpha;
    ctx.beginPath();
    ctx.arc(
      ordnance.position.x,
      ordnance.position.y,
      ordnance.radius,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  if (scene.objectiveBearing) {
    drawMinimapObjectiveBearing(ctx, scene.objectiveBearing);
  }
  if (scene.viewport) {
    drawMinimapViewport(ctx, scene.viewport);
  }
  ctx.restore();
};
