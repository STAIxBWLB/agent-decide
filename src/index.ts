// The public surface: entry points only. Each validates its inputs like the CLI (AGENTS.md, test/public-api.test.ts).
export const PACKAGE = "@staix/agent-decide";
export {
  MAX_OPTIONS, MIN_OPTIONS, OUTCOME_WORDS, UsageError, parseMinMargin, parseQuestion,
  type AskRequest, type Decider, type Decision, type Option, type Question, type Reason,
} from "./contract.ts";
export { adecHome, checkProvider, loadConfig, parseConfig, parseProvider, selectProvider, type Config, type ProviderConfig, type UpstreamConfig } from "./config.ts";
export { decide, type DecideOptions } from "./decide.ts";
export { compareRows, evaluate, parseRows, predict, score, type CompareOptions, type LabelRow, type PredictionRecord, type PredictOptions, type PredictRow, type CompareReport, type EvalOptions, type EvalReport, type EvalRow, type EvalRowResult } from "./eval.ts";
export { labelOutcome, routeReport, shadowReport, shadowDir } from "./shadow.ts";
export { calibrate, loadFits, type Fit, type SplitMetrics } from "./calibrate.ts";
export { parsePolicy, type Candidate, type Pair, type Policy } from "./policy.ts";
export { parseRouteRequest, route, type RouteDecision, type RouteReason, type RouteRequest, type RouteRule } from "./route.ts";
export { serve, type ServeOptions, type ServerHandle } from "./serve.ts";
export { setup, SETUP_TARGETS, type SetupItem, type SetupMode, type SetupOptions, type SetupReport, type SetupTarget } from "./setup.ts";
export { parseGateFile, shadowGate, type GateFile, type GateReport } from "./gate.ts";
export { exportShadow, SHADOW_EXPORT_SCHEMA, type ShadowExportTrailer } from "./shadow-export.ts";
export { parseRouteOutcomeSet, evaluateRouteOutcomes, calibrateRouteOutcomes, ROUTE_OUTCOME_SET_SCHEMA, type RouteOutcomeRow } from "./route-outcome.ts";
export { place, type PlacementDecision } from "./place.ts";
export { parsePlacementRequest, type PlacementRequest, type PlacementProposal } from "./placement.ts";
export { placementReport, type PlacementReport } from "./shadow.ts";
