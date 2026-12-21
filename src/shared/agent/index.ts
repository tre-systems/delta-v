// Shared agent observation builder. Both the stdin/HTTP bridge and the MCP
// servers use this module so there is one source of truth for candidates,
// legal-action metadata, and the prose summary agents see.

export {
  type ActionEffect,
  type ActionEffectsResult,
  computeActionEffects,
} from './action-effects';
export {
  type LabeledCandidate,
  labelCandidate,
  labelCandidates,
} from './candidate-labels';
export {
  allowedActionTypesForPhase,
  buildActionForDifficulty,
  buildCandidates,
  buildIdleAstrogationOrders,
} from './candidates';
export {
  DIRECTION_NAMES,
  describeCandidate,
  describePosition,
  describeShip,
  describeVelocity,
  nearestBody,
} from './describe';
export { buildLegalActionInfo } from './legal-actions';
export {
  type BuildObservationOptions,
  buildObservation,
  buildStateSummary,
  shapeObservationState,
  withCompactObservationState,
} from './observation';
export {
  AGENT_AUTOPLAY_TIMEOUT_MS,
  AGENT_DEADLINE_ESTIMATE_SAFETY_MS,
  buildEstimatedAgentReadyInfo,
} from './readiness';
export {
  buildCurrentRulesResourceDocument,
  buildLeaderboardAgentsResourceDocument,
  buildMatchLogResourceDocument,
  buildMatchObservationResourceDocument,
  buildMatchReplayResourceDocument,
  buildScenarioRulesResourceDocument,
  LEADERBOARD_AGENTS_URI,
  type LeaderboardAgentEntry,
  type ListedMcpResource,
  leaderboardAgentsResource,
  listRulesResources,
  MATCH_LOG_URI_TEMPLATE,
  MATCH_OBSERVATION_URI_TEMPLATE,
  MATCH_REPLAY_URI_TEMPLATE,
  type MatchLogEntry,
  matchLogUri,
  matchObservationUri,
  matchReplayUri,
  RULES_CURRENT_URI,
  RULES_RESOURCE_MIME_TYPE,
  readRulesResourceDocument,
  readRulesResourceText,
  rulesScenarioUri,
} from './resources';
export type {
  AgentReadyInfo,
  AgentReadyReason,
  AgentTurnInput,
  AgentTurnResponse,
  LastTurnAutoPlayed,
  LegalActionEnemyInfo,
  LegalActionInfo,
  LegalActionShipInfo,
} from './types';
