import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Layer, Logger } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { Catalogue } from "suco/catalogue";
import { RunLog } from "suco/runs";
import { mcpTools } from "./packages/cli/src/mcp.ts";
import { FindSubspaceIssuesLive } from "./abilities/find-subspace-issues/live.ts";
import { FindSubspaceProjectsLive } from "./abilities/find-subspace-projects/live.ts";
import { FindSubspaceDecisionsLive } from "./abilities/find-subspace-decisions/live.ts";
import { ReadSubspaceIssueLive } from "./abilities/read-subspace-issue/live.ts";
import { ReadSubspaceDecisionLive } from "./abilities/read-subspace-decision/live.ts";
import { PrepareIssueWorkLive } from "./abilities/prepare-issue-work/live.ts";
import { PrepareFleetBriefingLive } from "./abilities/prepare-fleet-briefing/live.ts";

import { PrepareFeatureWorkLive } from "./abilities/prepare-feature-work/live.ts";
import { CheckProjectHealthLive } from "./abilities/check-project-health/live.ts";
import { PrepareStandupLive } from "./abilities/prepare-standup/live.ts";
import { PlanInitiativeLive } from "./abilities/plan-initiative/live.ts";
const reads = [
  PlanInitiativeLive,
  PrepareStandupLive,
  CheckProjectHealthLive,
  PrepareFeatureWorkLive,
  PrepareIssueWorkLive,
  PrepareFleetBriefingLive,
  FindSubspaceIssuesLive,
  FindSubspaceProjectsLive,
  FindSubspaceDecisionsLive,
  ReadSubspaceIssueLive,
  ReadSubspaceDecisionLive,
];
if (reads.some(({ contract }) => contract.effect !== "reads")) throw new Error("Expected reads");

BunRuntime.runMain(
  McpServer.runStdio({
    name: "suco",
    version: "1",
    protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18],
    registrations: mcpTools,
  }).pipe(
    Effect.provide(McpServer.McpServer.layer),
    Effect.provide(Catalogue.layer(reads).pipe(Layer.provide(RunLog.layerNoop))),
    Effect.provide(BunServices.layer),
    Effect.provideService(Logger.LogToStderr, true),
  ),
);
