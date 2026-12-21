// Public exports for the agent / match token layer.

export {
  type AgentCredentialAuthorization,
  authorizeAgentCredential,
  deleteAgentCredential,
  generateAgentSecret,
  hashAgentSecret,
  isValidAgentSecret,
} from './agent-credential';
export {
  AGENT_TOKEN_DEFAULT_TTL_MS,
  AGENT_TOKEN_KIND,
  type AgentTokenPayload,
  extractBearerToken,
  hashAgentToken,
  isAgentTokenSecretSet,
  issueAgentToken,
  issueMatchToken,
  isValidAgentPlayerKey,
  MATCH_TOKEN_DEFAULT_TTL_MS,
  MATCH_TOKEN_KIND,
  type MatchTokenPayload,
  MissingAgentTokenSecretError,
  resolveAgentTokenSecret,
  type SignedTokenPayload,
  signToken,
  type VerifyResult,
  verifyAgentToken,
  verifyMatchToken,
  verifyToken,
} from './tokens';
