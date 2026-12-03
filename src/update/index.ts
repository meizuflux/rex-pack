// Public entry point for `rex-pack update`. The CLI and renderers import from here.

export {
  DEFAULT_TARGET_TIMEOUT_MS, executeUpdates, hostKey, planUpdates, shortError, summarizeReport,
  type ExecuteOptions, type ExecutedUpdateReport, type PlanOptions, type RexRestartConfirmRequest, type RunnerDeps,
  type UpdateEvent, type UpdateSummary,
} from "./runner.ts";
export {
  createDefaultRexExec, discoverFleet, normalizeEndpoint, parseHostsFilter,
  type DiscoverFleetOptions, type FleetDiscovery, type FleetHost,
} from "./fleet.ts";
export {
  LocalRunner, RexRemoteRunner,
  type ActiveRexSessions, type HostRunner, type RestartOptions, type RexRestartResult, type RexStatusInfo,
} from "./probe.ts";
export {
  classifyCliInstall, classifyRexServerInstall, orderTargets, parseOnlyFilter, resolveConfiguredTargets, TARGET_ALIASES,
} from "./targets.ts";
export {
  BUILTIN_CLI_TARGETS, compareUpdateVersions, formatDisplayCommand, INSTALL_METHODS, logSlug, parseVersion,
  redactEndpoint, redactSecrets, REX_SERVER_TARGET, SKIP_REASONS, TARGET_STATUSES, toPublicHostPlan, toPublicTargetPlan,
  toPublicUpdatePlan, toPublicUpdateReport, UpdateError, UpdatePlanSchema, UpdateReportSchema,
  type BuiltinCliTarget, type CliProbeInfo, type ExecAction, type ExecResult, type HostInventory, type HostPlan,
  type HostReport, type HostStatus, type InstallMethod, type PublicHostPlan, type PublicTargetPlan,
  type PublicUpdatePlan, type PublicUpdateReport, type RexExec, type RexServerProbeInfo, type SkipReason,
  type TargetId, type TargetPlan, type TargetResult, type TargetSpec, type TargetStatus, type UpdatePlan,
  type UpdateReport,
} from "./types.ts";
export {
  applyUpdateEvent, clampWidth, createLiveDisplay, createLiveState, LIVE_TICK_MS, liveStateFromPlan, MIN_RENDER_WIDTH,
  reasonText, renderLiveFrame, renderPlan, renderSettledLine, renderSummary, resolveRenderOptions, resultText,
  type LiveDisplay, type LiveDisplayHooks, type LiveDisplayStream, type LiveHost, type LiveTarget, type LiveTargetStatus,
  type LiveUpdateState, type RenderOptions, type ResolveRenderInput,
} from "./render.ts";
