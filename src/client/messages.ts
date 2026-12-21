import { ErrorCode } from '../shared/types/domain';

/**
 * Central copy for short `showToast` messages.
 * Use an em dash (—) between clauses where we use a break, not a hyphen.
 */
export const TOAST = {
  connection: {
    couldNotReconnect: 'Could not reconnect to game',
    couldNotConnect: 'Could not connect to game',
    couldNotReachServer: 'Could not reach game server',
    connectionRejected: 'Connection rejected by server',
    rateLimited: 'Too many requests — wait a moment and try again',
    serverErrorRetryShortly: 'Server error — try again shortly',
  },
  session: {
    quickMatchExpired: 'Quick Match expired. Try again.',
    quickMatchLostConnection: 'Quick Match lost connection. Try again.',
    quickMatchUnavailable: 'Quick Match is unavailable right now.',
    quickMatchEnterFailed: 'Failed to enter Quick Match. Try again.',
    quickMatchOtherTab:
      'Quick Match is already active in another tab. Use a private window to join as a second local player.',
    gameCreateTimeout: 'Game creation timed out. Try again.',
    gameCreateNetwork: 'Network error — check your connection.',
    gameCreateFailed: 'Failed to create game. Try again.',
    localGameRestored: 'Restored your local AI match.',
  },
  clientRuntime: {
    offline: "You're offline — check your connection",
    backOnline: 'Back online',
  },
  lobby: {
    claimCouldNotSaveOnline:
      'Could not save callsign online — you can still play.',
    joinNeedCode: 'Enter a game code to join',
  },
  sessionController: {
    joinRoomFullSpectator:
      'This room is full — you are joining as a spectator.',
    replayUnavailable: 'Replay unavailable for this match.',
    replayNoEntries: 'Replay has no entries.',
    replayLocalOnly:
      'Replay is only available for multiplayer matches right now.',
  },
  spectator: {
    urlWatchOnly:
      'Watching as a spectator — you can see both sides but cannot command ships.',
  },
  reconnect: {
    client: 'Reconnected!',
    opponent: 'Opponent reconnected',
  },
  actionRejected: {
    staleGame: 'The game moved on before that action could apply.',
    duplicateIdempotencyKey:
      'Duplicate action key — use a fresh idempotency key if retrying.',
    wrongActivePlayer: 'It is not your turn to act in this phase.',
  },
  gameplay: {
    orbitalBaseEmplaced: 'Orbital base emplaced!',
    noDetectedEnemies: 'No detected enemies',
    combatTargetBlocked: 'Selected target is blocked or has no legal attackers',
  },
};

export const toastJoinInvalidCode = (codeLength: number): string =>
  `Invalid code — must be ${codeLength} characters`;

/** Friendly clause prepended to server error toasts when the code is known. */
export const SERVER_ERROR_USER_HINT: Partial<Record<ErrorCode, string>> = {
  [ErrorCode.INVALID_PHASE]: 'Action not available in this phase',
  [ErrorCode.NOT_YOUR_TURN]: "It's not your turn",
  [ErrorCode.INVALID_INPUT]: 'Invalid action — please try again',
  [ErrorCode.RESOURCE_LIMIT]: 'Too many requests',
  [ErrorCode.STATE_CONFLICT]: 'Action conflicts with current game state',
  [ErrorCode.NOT_ALLOWED]: 'That action is not allowed right now',
  [ErrorCode.INVALID_SELECTION]: 'Invalid selection — please try again',
  [ErrorCode.INVALID_TARGET]: 'Invalid target for this action',
  [ErrorCode.INVALID_SHIP]: 'Invalid ship for this action',
  [ErrorCode.INVALID_PLAYER]: 'Invalid player',
  [ErrorCode.ROOM_NOT_FOUND]: 'No game found with that code',
  [ErrorCode.ROOM_FULL]: 'That game is already full',
  [ErrorCode.GAME_IN_PROGRESS]: 'That game has already started',
  [ErrorCode.GAME_COMPLETED]: 'That game has already completed',
  [ErrorCode.SESSION_REPLACED]: 'This tab was replaced by a newer connection',
};

export const getServerErrorToastMessage = (
  message: string,
  code?: ErrorCode,
): string => {
  if (code === ErrorCode.RESOURCE_LIMIT) {
    return TOAST.connection.rateLimited;
  }

  const friendlyMessage = code ? SERVER_ERROR_USER_HINT[code] : null;
  return friendlyMessage ? `${friendlyMessage}: ${message}` : message;
};

export const getConnectCloseToastMessage = (
  code: number | null,
  reason: string | null,
): string => {
  if (code === 1006) {
    return TOAST.connection.couldNotReachServer;
  }
  if (code === 1008) {
    return TOAST.connection.rateLimited;
  }
  if (code === 1011) {
    return TOAST.connection.serverErrorRetryShortly;
  }
  if (code !== null && reason && /rate limit/i.test(reason)) {
    return TOAST.connection.rateLimited;
  }
  return TOAST.connection.couldNotConnect;
};

/**
 * Precedence for transient player feedback (see `OverlayView` JSDoc):
 * 1. Phase transition → phase alert banner only.
 * 2. Action / connection / session outcome → toast.
 * 3. Turn-scoped instruction → HUD status line.
 * 4. History / chat → game log (and latest bar), not duplicated as toasts.
 */
export type NotificationChannel = 'toast' | 'phaseAlert' | 'hudStatus' | 'log';

const NOTIFICATION_CHANNEL_RANK: Record<NotificationChannel, number> = {
  phaseAlert: 0,
  toast: 1,
  hudStatus: 2,
  log: 3,
};

export const NOTIFICATION_CHANNEL_PRECEDENCE: readonly NotificationChannel[] = [
  'phaseAlert',
  'toast',
  'hudStatus',
  'log',
] as const;

export const notificationChannelPrecedenceIndex = (
  channel: NotificationChannel,
): number => NOTIFICATION_CHANNEL_RANK[channel];

export const preferNotificationChannel = (
  a: NotificationChannel,
  b: NotificationChannel,
): NotificationChannel =>
  notificationChannelPrecedenceIndex(a) <= notificationChannelPrecedenceIndex(b)
    ? a
    : b;

export type ToastDedupeType = 'error' | 'info' | 'success';

/**
 * Training Flight teaches through persistent surfaces, never timed toasts.
 * Errors remain eligible because they require acknowledgement.
 */
export const shouldPresentToast = (
  type: ToastDedupeType,
  isTrainingFlight: boolean,
): boolean => !isTrainingFlight || type === 'error';

export const TOAST_DEDUPE_WINDOW_MS = 450;

export interface ToastDedupeGate {
  allow: (message: string, type: ToastDedupeType) => boolean;
}

export const createToastDedupeGate = (
  windowMs: number = TOAST_DEDUPE_WINDOW_MS,
): ToastDedupeGate => {
  let last: { message: string; type: ToastDedupeType; at: number } | null =
    null;
  return {
    allow(message, type) {
      if (type === 'error') return true;
      const now = Date.now();
      if (
        last &&
        last.message === message &&
        last.type === type &&
        now - last.at < windowMs
      ) {
        return false;
      }
      last = { message, type, at: now };
      return true;
    },
  };
};
