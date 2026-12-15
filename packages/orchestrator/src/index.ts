// @nullius/orchestrator — public package exports
export const VERSION = '0.7.1';
export { runCli, type CliIo } from './cli.js';

export * from './types.js';
export { StateManager } from './state-manager.js';
export {
  McpClient,
  type McpClientOptions,
  type McpClientStartOptions,
  type McpProcessContainment,
  type McpToolResult,
} from './mcp-client.js';
export { retryWithBackoff, RetryExhaustedError, type RetryAttempt, type RetryResult } from './retry.js';
export { SpanCollector, ActiveSpan } from './tracing.js';
export { utcNowIso } from './util.js';
export {
  AgentRunner,
  _resetLaneQueue,
  type AgentEvent,
  type AgentRunnerOptions,
  type MessageParam,
  type Tool,
} from './agent-runner.js';
export { createChatBackend, type ChatBackendFactory } from './backends/backend-factory.js';
export { type ChatBackend } from './backends/chat-backend.js';
export { loadRoutingConfig, resolveChatRoute } from './routing/loader.js';
export { loadSamplingRoutingConfig, resolveSamplingRoute } from './routing/sampling-loader.js';
export { type ChatRoutingConfig, type ResolvedChatRoute } from './routing/types.js';
export { type SamplingRoutingConfig, type ResolvedSamplingRoute } from './routing/sampling-types.js';
export { executeSamplingRequest, type HostSamplingRequest, type SamplingExecutionAudit, type SamplingExecutionResult } from './sampling-handler.js';
export {
  canonicalJson,
  createToolAttemptIdentity,
  RunManifestManager,
  sha256CanonicalJson,
  sha256McpToolResult,
  type PendingToolIntent,
  type PersistedToolOutcome,
  type RunManifest,
  type StepCheckpoint,
  type ToolApprovalBoundary,
  type ToolAttemptClassification,
  type ToolAttemptIdentity,
} from './run-manifest.js';
export {
  attachDelegatedFollowupTeamExecutionMetadata,
  bridgeStagedIdeaToComputation,
  buildTeamConfigForDelegatedFollowupTask,
  buildFollowupRuntimePrompt,
  DEFAULT_FOLLOWUP_RUNTIME_MODEL,
  extractIdeaStagingHints,
  FEEDBACK_FOLLOWUP_RUNTIME_TOOLS,
  hasCompletedDelegatedFeedbackAssignmentForTask,
  hasCompletedDelegatedFollowupAssignmentForTask,
  loadStagedIdeaSurfaceFromRunDir,
  planComputationFromRunDir,
  parseIdeaHandoffRecord,
  primeDelegatedFollowupTeamState,
  progressDelegatedFeedbackFollowups,
  progressDelegatedComputationFollowups,
  progressRunFollowups,
  readStagedContentArtifactFromRunDir,
  readIdeaHandoffRecord,
  selectDelegatedFeedbackFollowupTask,
  selectDelegatedComputationFollowupTask,
  stageContentInRunDir,
  stageIdeaArtifactsIntoRunFromPath,
  executeComputationManifest,
  followupRuntimeToolsForTaskKind,
  type ComputeBridgeInput,
  type ComputeBridgeResult,
  type DelegatedFeedbackFollowupTask,
  type FeedbackFollowupLaunchResult,
  type FeedbackFollowupLaunchStatus,
  type DelegatedComputationFollowupTask,
  type DelegatedComputationFollowupLaunchResult,
  type DelegatedComputationFollowupLaunchStatus,
  type DelegatedFollowupTeamConfig,
  type ExecuteComputationManifestInput,
  type ExecuteComputationManifestResult,
  type ProgressFollowupsBranch,
  type ProgressFollowupsResult,
  type ProgressFollowupsStatus,
  type StagedIdeaHintsSnapshotV1,
  WRITING_REVIEW_FOLLOWUP_RUNTIME_TOOLS,
} from './computation/index.js';
export { ORCH_TOOL_SPECS } from './orch-tools/index.js';
export { getToolSpec, getToolSpecs, handleToolCall, type ToolExposureMode, type ToolSpec } from './tooling.js';
export {
  createLoopbackToolCaller,
  createSamplingAdapter,
  defaultTeamPermissions,
} from './team-execution-tool-bridge.js';
export * from './research-loop/index.js';
export * from './delegation-protocol.js';
export * from './team-execution-state.js';
export * from './team-execution-types.js';
export * from './team-execution-storage.js';
export * from './team-execution-runtime.js';
export * from './team-execution-bridge.js';
export * from './team-execution-view.js';
export * from './team-unified-runtime.js';

export { assertWritableRunId } from './run-paths.js';
export { assertComputationStaging } from './computation/staging.js';
export { resolveUnderRoot } from './computation/path-safety.js';
