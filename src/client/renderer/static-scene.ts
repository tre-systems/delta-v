import type { GameState, SolarSystemMap } from '../../shared/types/domain';
import type { Camera } from './camera';
import {
  renderAsteroids,
  renderBodies,
  renderGravityIndicators,
  renderHexGrid,
  renderStars,
  type Star,
} from './scene';

export type LayerContext =
  | CanvasRenderingContext2D
  | OffscreenCanvasRenderingContext2D;

export interface StaticSceneLayer {
  canvas: CanvasImageSource;
  ctx: LayerContext;
  width: number;
  height: number;
  dpr: number;
  key: string | null;
}

export const invalidateStaticSceneLayer = (
  layer: StaticSceneLayer | null,
): void => {
  if (layer) layer.key = null;
};

export const createStaticSceneLayer = (
  width: number,
  height: number,
  dpr = 1,
): StaticSceneLayer | null => {
  const pixelWidth = Math.max(1, Math.round(width * dpr));
  const pixelHeight = Math.max(1, Math.round(height * dpr));
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(pixelWidth, pixelHeight);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      return { canvas, ctx, width, height, dpr, key: null };
    }
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      return { canvas, ctx, width, height, dpr, key: null };
    }
  }
  return null;
};

export const computeStaticSceneLayerKey = (input: {
  map: SolarSystemMap | null;
  camera: Camera;
  gameState: GameState | null;
  now: number;
  width: number;
  height: number;
  dpr?: number;
}): string | null => {
  if (!input.map) return null;
  const bodyAnimationBucket = Math.floor(input.now / 250);
  const destroyedAsteroids =
    input.gameState?.destroyedAsteroids.join('|') ?? '';
  const dpr = input.dpr ?? 1;
  return [
    input.width,
    input.height,
    dpr.toFixed(2),
    input.camera.x.toFixed(2),
    input.camera.y.toFixed(2),
    input.camera.zoom.toFixed(4),
    bodyAnimationBucket,
    destroyedAsteroids,
  ].join(':');
};

const repaintStaticLayer = (
  layer: StaticSceneLayer,
  input: {
    width: number;
    height: number;
    dpr: number;
    camera: Camera;
    map: SolarSystemMap;
    gameState: GameState | null;
    stars: Star[];
    hexSize: number;
    now: number;
  },
): void => {
  const lctx = layer.ctx as CanvasRenderingContext2D;
  lctx.setTransform(input.dpr, 0, 0, input.dpr, 0, 0);
  lctx.clearRect(0, 0, input.width, input.height);
  lctx.save();
  input.camera.applyTransform(lctx);
  renderStars(lctx, input.stars, input.camera.zoom);
  renderHexGrid(
    lctx,
    input.map,
    input.hexSize,
    (x, y) => input.camera.isVisible(x, y),
    input.camera.zoom,
  );
  renderAsteroids(
    lctx,
    input.map,
    input.gameState?.destroyedAsteroids ?? [],
    input.hexSize,
    (x, y) => input.camera.isVisible(x, y),
    input.camera.zoom,
  );
  renderGravityIndicators(
    lctx,
    input.map,
    input.hexSize,
    (x, y) => input.camera.isVisible(x, y),
    input.camera.zoom,
  );
  renderBodies(lctx, input.map, input.hexSize, input.now, input.camera.zoom);
  lctx.restore();
};

export const drawStaticSceneWithCache = (input: {
  mainCtx: CanvasRenderingContext2D;
  layerRef: { layer: StaticSceneLayer | null };
  now: number;
  width: number;
  height: number;
  dpr?: number;
  camera: Camera;
  map: SolarSystemMap;
  gameState: GameState | null;
  stars: Star[];
  hexSize: number;
}): boolean => {
  if (input.width <= 0 || input.height <= 0) return false;
  const dpr = input.dpr ?? 1;

  const key = computeStaticSceneLayerKey({
    map: input.map,
    camera: input.camera,
    gameState: input.gameState,
    now: input.now,
    width: input.width,
    height: input.height,
    dpr,
  });
  if (key === null) return false;

  let layer = input.layerRef.layer;
  if (
    !layer ||
    layer.width !== input.width ||
    layer.height !== input.height ||
    layer.dpr !== dpr
  ) {
    layer = createStaticSceneLayer(input.width, input.height, dpr);
    input.layerRef.layer = layer;
  }
  if (!layer) return false;

  if (layer.key !== key) {
    repaintStaticLayer(layer, {
      width: input.width,
      height: input.height,
      dpr,
      camera: input.camera,
      map: input.map,
      gameState: input.gameState,
      stars: input.stars,
      hexSize: input.hexSize,
      now: input.now,
    });
    layer.key = key;
  }
  input.mainCtx.drawImage(
    layer.canvas as CanvasImageSource,
    0,
    0,
    input.width,
    input.height,
  );
  return true;
};
