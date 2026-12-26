import { Effect, Schema } from "effect";
import { type accountFor } from "../_subspace/client.ts";
import { pageOf } from "../_subspace/schemas.ts";
import { sections } from "../_subspace/sections.ts";
import { Channel } from "../prepare-fleet-briefing/contract.ts";

const nullable = Schema.NullOr(Schema.String);
const Agent = Schema.Struct({
  userId: Schema.NonEmptyString,
  rank: Schema.String,
  available: Schema.Boolean,
  name: Schema.String,
  shipId: nullable,
  shipChannel: nullable,
  ircNick: nullable,
});
export const Directory = Schema.Struct({
  id: Schema.NonEmptyString,
  version: Schema.Int,
  agents: Schema.Array(Agent),
  irc: Schema.Struct({
    host: nullable,
    port: Schema.NullOr(Schema.Int),
    tls: Schema.NullOr(Schema.Boolean),
  }),
});
export const Issue = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  version: Schema.Int,
  projectId: Schema.String,
  type: Schema.String,
  state: Schema.Struct({ type: Schema.String }),
  archivedAt: nullable,
  blocked: Schema.Boolean,
  readyForAgents: Schema.Boolean,
  assignee: Schema.NullOr(Schema.Struct({ userId: Schema.String })),
});
export const Project = Schema.Struct({
  id: Schema.String,
  initiativeId: nullable,
  version: Schema.Int,
  archived: Schema.Boolean,
  access: Schema.NullOr(Schema.Struct({ canEditWork: Schema.Boolean })),
});
const Enrolments = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      agentId: Schema.String,
      enrolmentTokenId: nullable,
      revokedAt: nullable,
      scopes: Schema.Array(Schema.String),
      lastUsedAt: nullable,
    }),
  ),
});
const Queue = pageOf(Schema.Struct({ identifier: Schema.String }));

export function ready(row: typeof Issue.Type, assigned: string | null) {
  return (
    row.type === "issue" &&
    !row.archivedAt &&
    !row.blocked &&
    ["backlog", "unstarted", "started", "triage"].includes(row.state.type) &&
    (assigned ? row.assignee?.userId === assigned : !row.assignee && row.readyForAgents)
  );
}

type Selection = {
  directory: typeof Directory.Type;
  channels: readonly Pick<typeof Channel.Type, "shipId" | "freshness">[];
  issue: string;
  pinned: string | null;
  notify: boolean;
};

export const select = Effect.fnUntraced(function* (
  get: ReturnType<typeof accountFor>["get"],
  { directory, channels, issue, pinned, notify }: Selection,
) {
  const sources: string[] = [];
  const reasons: string[] = [];
  const { section, page } = sections(get);
  const candidates = directory.agents
    .filter((a) => a.rank === "captain" && (!pinned || pinned === a.userId))
    .sort((a, b) => a.userId.localeCompare(b.userId));
  for (const agent of candidates.slice(0, 16)) {
    const { userId, shipId, shipChannel, ircNick } = agent;
    const channel = channels.find((c) => c.shipId === shipId);
    if (
      !agent.available ||
      !shipId ||
      !channel ||
      !["current", "empty"].includes(channel.freshness)
    ) {
      reasons.push(agent.name + ": inactive, unavailable channel or stale status.");
      continue;
    }
    if (
      notify &&
      (!ircNick ||
        !/^[a-zA-Z0-9._-]{1,60}$/u.test(ircNick) ||
        !shipChannel ||
        !/^#[a-zA-Z0-9._-]{1,63}$/u.test(shipChannel) ||
        directory.agents.some(
          (a) =>
            a.available &&
            a.userId !== userId &&
            a.shipChannel?.toLowerCase() === shipChannel.toLowerCase(),
        ))
    ) {
      reasons.push(agent.name + ": missing or ambiguous ship channel.");
      continue;
    }
    const credentials = yield* section(
      "/agents/" + encodeURIComponent(userId) + "/credentials",
      Enrolments,
    );
    sources.push(...credentials.sources);
    const scopes = (scope: string) =>
      credentials.value?.items.some((c) => {
        const age = Date.now() - Date.parse(c.lastUsedAt ?? "");
        return (
          c.agentId === userId &&
          c.enrolmentTokenId &&
          !c.revokedAt &&
          c.scopes.includes(scope) &&
          age >= 0 &&
          age <= 86400000
        );
      });
    if (!scopes("api") || (notify && !scopes("irc"))) {
      reasons.push(agent.name + ": recent enrolment activity not verified.");
      continue;
    }
    // The briefing lists started and blocked work only. Check the entire open queue.
    const queue = yield* page("/issues", Queue, {
      assignee: [userId],
      type: "issue",
      stateType: ["backlog", "unstarted", "started", "triage"],
      limit: "2",
    });
    sources.push(...queue.sources);
    if (
      queue.gaps.length ||
      !queue.value ||
      queue.value.items.some((i) => i.identifier !== issue)
    ) {
      reasons.push(agent.name + ": capacity occupied or unknown.");
      continue;
    }
    return { agent, reasons, sources };
  }
  if (candidates.length > 16) reasons.push("Only the first 16 captains were checked.");
  return { agent: null, reasons, sources };
});
