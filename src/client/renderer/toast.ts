import { must } from '../../shared/assert';
import { SHIP_STATS } from '../../shared/constants';
import type {
  CombatResult,
  GameState,
  MovementEvent,
  PlayerId,
} from '../../shared/types/domain';
import { matchEqOr } from '../../shared/util';
import { formatCombatResult } from './combat';

export interface ToastLine {
  text: string;
  color: string;
  variant: 'primary' | 'secondary';
}

const getDamageColor = (
  damageType: CombatResult['damageType'] | MovementEvent['damageType'],
): string =>
  matchEqOr(
    damageType,
    '#88ff88',
    ['eliminated', '#ff4444'],
    ['disabled', '#ffaa00'],
  );

const getMovementDamageText = (
  event: MovementEvent,
  missLabel: string,
): string =>
  matchEqOr(
    event.damageType,
    missLabel,
    ['eliminated', 'ELIMINATED'],
    ['disabled', `DISABLED ${event.disabledTurns}T`],
  );

export const getToastFadeAlpha = (showUntil: number, now: number): number =>
  now > showUntil - 1000 ? Math.max(0, (showUntil - now) / 1000) : 1;

export const formatMovementEventToast = (
  event: MovementEvent,
  shipName: string,
): ToastLine | null => {
  switch (event.type) {
    case 'crash':
      return {
        text: `${shipName}: CRASHED`,
        color: '#ff4444',
        variant: 'primary',
      };

    case 'ramming':
      return {
        text: `${shipName}: RAMMED [${event.dieRoll}] — ${getMovementDamageText(event, 'NO DAMAGE')}`,
        color: getDamageColor(event.damageType),
        variant: 'primary',
      };

    case 'asteroidHit':
      return {
        text: `${shipName}: Asteroid hit [${event.dieRoll}] — ${getMovementDamageText(event, 'MISS')}`,
        color: getDamageColor(event.damageType),
        variant: 'primary',
      };

    case 'mineDetonation':
      return {
        text: `Mine hit ${shipName} [${event.dieRoll}] — ${getMovementDamageText(event, 'NO EFFECT')}`,
        color: getDamageColor(event.damageType),
        variant: 'primary',
      };

    case 'torpedoHit':
      return {
        text: `Torpedo hit ${shipName} [${event.dieRoll}] — ${getMovementDamageText(event, 'NO EFFECT')}`,
        color: getDamageColor(event.damageType),
        variant: 'primary',
      };

    case 'nukeDetonation':
      return {
        text: `NUKE hit ${shipName} [${event.dieRoll}] — ${getMovementDamageText(event, 'NO EFFECT')}`,
        color: getDamageColor(event.damageType),
        variant: 'primary',
      };

    case 'capture':
      return null;
    default: {
      const _exhaustive: never = event.type;
      void _exhaustive;
      return null;
    }
  }
};

export const buildCombatResultToastLines = (
  results: CombatResult[],
  state: GameState,
  viewerPlayerId?: PlayerId,
): ToastLine[] =>
  results.flatMap((result) => {
    const primary: ToastLine = {
      text: formatCombatResult(result, state, viewerPlayerId),
      color: getDamageColor(result.damageType),
      variant: 'primary',
    };

    if (!result.counterattack) {
      return [primary];
    }

    return [
      primary,
      {
        text: `Counter: ${formatCombatResult(result.counterattack, state, viewerPlayerId)}`,
        color: getDamageColor(result.counterattack.damageType),
        variant: 'secondary',
      },
    ];
  });

// Duration of the die rolling animation in ms.
const ROLL_DURATION = 700;

// Standard die pip positions for values 1-6.
const PIP_LAYOUTS: Record<number, [number, number][]> = {
  1: [[0, 0]],
  2: [
    [-1, -1],
    [1, 1],
  ],
  3: [
    [-1, -1],
    [0, 0],
    [1, 1],
  ],
  4: [
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
  ],
  5: [
    [-1, -1],
    [1, -1],
    [0, 0],
    [-1, 1],
    [1, 1],
  ],
  6: [
    [-1, -1],
    [1, -1],
    [-1, 0],
    [1, 0],
    [-1, 1],
    [1, 1],
  ],
};

// Draw a die face with pips on the canvas.
const drawDieFace = (
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  value: number,
  size: number,
): void => {
  const half = size / 2;
  const r = size * 0.15;

  ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
  ctx.beginPath();
  ctx.roundRect(cx - half, cy - half, size, size, size * 0.15);
  ctx.fill();

  ctx.fillStyle = '#111';
  const pips = PIP_LAYOUTS[value] ?? PIP_LAYOUTS[1];
  const spread = size * 0.28;
  for (const [px, py] of pips) {
    ctx.beginPath();
    ctx.arc(cx + px * spread, cy + py * spread, r, 0, Math.PI * 2);
    ctx.fill();
  }
};

export type DrawCombatResultsToastOverlayInput = {
  ctx: CanvasRenderingContext2D;
  results: CombatResult[];
  gameState: GameState;
  viewerPlayerId?: PlayerId;
  now: number;
  screenW: number;
  showStart: number;
  showUntil: number;
};

export const drawCombatResultsToastOverlay = (
  input: DrawCombatResultsToastOverlayInput,
): void => {
  const {
    ctx,
    results,
    gameState,
    viewerPlayerId,
    now,
    screenW,
    showStart,
    showUntil,
  } = input;
  if (results.length === 0) return;

  const elapsed = now - showStart;
  const rollProgress = Math.min(elapsed / ROLL_DURATION, 1);
  const alpha = getToastFadeAlpha(showUntil, now);

  ctx.save();
  ctx.globalAlpha = alpha;

  const centerX = screenW / 2;

  if (rollProgress < 1) {
    const dieRoll = results[0].dieRoll;
    const dieSize = 36;
    const cycleSpeed = 4 + rollProgress * 12;
    const displayValue =
      rollProgress > 0.85
        ? dieRoll
        : (Math.floor(elapsed * cycleSpeed * 0.01) % 6) + 1;
    const shake = (1 - rollProgress) * 3;
    const shakeX = Math.sin(elapsed * 0.03) * shake;
    const shakeY = Math.cos(elapsed * 0.04) * shake;
    const dieY = 198;
    drawDieFace(ctx, centerX + shakeX, dieY + shakeY, displayValue, dieSize);

    ctx.font = 'bold 11px monospace';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.6)';
    ctx.textAlign = 'center';
    ctx.fillText(
      rollProgress > 0.85 ? `Rolled ${dieRoll}!` : 'Rolling...',
      centerX,
      dieY + dieSize / 2 + 16,
    );
  } else {
    const settleProgress = Math.min((elapsed - ROLL_DURATION) / 200, 1);
    const scale = 1 + (1 - settleProgress) * 0.15;
    const dieRoll = results[0].dieRoll;
    const dieY = 198;

    ctx.save();
    ctx.translate(centerX, dieY);
    ctx.scale(scale, scale);
    drawDieFace(ctx, 0, 0, dieRoll, 32);
    ctx.restore();

    let y = dieY + 38;
    for (const line of buildCombatResultToastLines(
      results,
      must(gameState),
      viewerPlayerId,
    )) {
      const isSecondary = line.variant === 'secondary';
      ctx.font = isSecondary ? '11px monospace' : 'bold 12px monospace';
      const w = ctx.measureText(line.text).width;
      ctx.fillStyle = isSecondary
        ? 'rgba(0, 0, 0, 0.65)'
        : 'rgba(0, 0, 0, 0.75)';
      ctx.fillRect(centerX - w / 2 - 8, y - 12, w + 16, isSecondary ? 18 : 20);
      ctx.fillStyle = line.color;
      ctx.textAlign = 'center';
      ctx.fillText(line.text, centerX, y + 2);
      y += isSecondary ? 24 : 26;
    }
  }

  ctx.restore();
};

export type DrawMovementEventsToastOverlayInput = {
  ctx: CanvasRenderingContext2D;
  events: MovementEvent[];
  gameState: GameState | null;
  viewerPlayerId?: PlayerId;
  now: number;
  screenW: number;
  showUntil: number;
};

export const drawMovementEventsToastOverlay = (
  input: DrawMovementEventsToastOverlayInput,
): void => {
  const { ctx, events, gameState, viewerPlayerId, now, screenW, showUntil } =
    input;
  if (events.length === 0) return;
  const alpha = getToastFadeAlpha(showUntil, now);
  ctx.save();
  ctx.globalAlpha = alpha;
  // Sit below #phaseAlert so ramming/mine/asteroid toasts aren't occluded by
  // turn-transition banners.
  let y = 172;
  for (const ev of events) {
    const ship = gameState?.ships.find((s) => s.id === ev.shipId);
    const baseName = ship
      ? (SHIP_STATS[ship.type]?.name ?? ship.type)
      : ev.shipId;
    const shipName =
      ship && (viewerPlayerId === 0 || viewerPlayerId === 1)
        ? `${ship.owner === viewerPlayerId ? 'Your' : 'Enemy'} ${baseName}`
        : baseName;
    const line = formatMovementEventToast(ev, shipName);
    if (!line) continue;
    ctx.font = 'bold 12px monospace';
    const w = ctx.measureText(line.text).width;
    const x = screenW / 2;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.75)';
    ctx.fillRect(x - w / 2 - 8, y - 12, w + 16, 20);
    ctx.fillStyle = line.color;
    ctx.textAlign = 'center';
    ctx.fillText(line.text, x, y + 2);
    y += 26;
  }
  ctx.restore();
};
