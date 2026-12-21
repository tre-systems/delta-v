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
): StaticSceneLayer | null => {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      return { canvas, ctx, width, height, key: null };
    }
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      return { canvas, ctx, width, height, key: null };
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
}): string | null => {
  if (!input.map) return null;
  const bodyAnimationBucket = Math.floor(input.now / 250);
  const destroyedAsteroids =
    input.gameState?.destroyedAsteroids.join('|') ?? '';
  return [
    input.width,
    input.height,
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
    camera: Camera;
    map: SolarSystemMap;
    gameState: GameState | null;
    stars: Star[];
    hexSize: number;
    now: number;
  },
): void => {
  const lctx = layer.ctx as CanvasRenderingContext2D;
  lctx.setTransform(1, 0, 0, 1, 0, 0);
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
  camera: Camera;
  map: SolarSystemMap;
  gameState: GameState | null;
  stars: Star[];
  hexSize: number;
}): boolean => {
  if (input.width <= 0 || input.height <= 0) return false;

  const key = computeStaticSceneLayerKey({
    map: input.map,
    camera: input.camera,
    gameState: input.gameState,
    now: input.now,
    width: input.width,
    height: input.height,
  });
  if (key === null) return false;

  let layer = input.layerRef.layer;
  if (!layer || layer.width !== input.width || layer.height !== input.height) {
    layer = createStaticSceneLayer(input.width, input.height);
    input.layerRef.layer = layer;
  }
  if (!layer) return false;

  if (layer.key !== key) {
    repaintStaticLayer(layer, {
      width: input.width,
      height: input.height,
      camera: input.camera,
      map: input.map,
      gameState: input.gameState,
      stars: input.stars,
      hexSize: input.hexSize,
      now: input.now,
    });
    layer.key = key;
  }
  input.mainCtx.drawImage(layer.canvas as CanvasImageSource, 0, 0);
  return true;
};
