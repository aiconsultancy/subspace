import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { type CursorPosition, encodeCursor, readCursor } from "../../paging";
import { problem } from "../../problems";
import { dateTime, dateTimeOrNull } from "../../validation";
import type { AgentRow } from "./contract";

type LinkedAgent = {
  readonly agent: AgentRow;
  readonly fleetSlug: string | null;
  readonly shipName: string | null;
};
type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type AgentReadStore = {
  readonly page: (
    limit: number,
    anchor: CursorPosition | undefined,
  ) => Query<readonly (LinkedAgent & { readonly cursorTime: string })[]>;
  readonly agent: (id: string) => Query<LinkedAgent | undefined>;
};

function agentDto({ agent, fleetSlug, shipName }: LinkedAgent) {
  return {
    userId: agent.id,
    name: agent.displayName,
    rank: agent.agentRank!,
    fleet: fleetSlug ?? agent.agentFleet!,
    ship: shipName ?? agent.agentShip,
    fleetId: agent.agentFleetId,
    shipId: agent.agentShipId,
    defaultModel: agent.agentModel!,
    serviceTokenClientId: agent.subject,
    ircNick: agent.agentIrcNick,
    isActive: agent.active,
    deactivatedAt: dateTimeOrNull(agent.deactivatedAt),
    deactivatedByUserId: agent.deactivatedById,
    registeredByUserId: agent.registeredById!,
    version: agent.version,
    createdAt: dateTime(agent.createdAt),
    updatedAt: dateTime(agent.updatedAt),
  };
}

export function listAgentsWith(
  store: AgentReadStore,
  { limit = 50, cursor }: { limit?: number; cursor?: string },
) {
  return Effect.gen(function* () {
    const anchor = yield* readCursor(cursor);
    const rows = yield* store.page(limit + 1, anchor);
    const selected = rows.slice(0, limit);
    const last = selected.at(-1);
    return {
      items: selected.map(agentDto),
      nextCursor: last && rows.length > limit ? encodeCursor(last.cursorTime, last.agent.id) : null,
    };
  });
}

export function getAgentWith(store: AgentReadStore, id: string) {
  return Effect.flatMap(store.agent(id), (row) =>
    row
      ? Effect.succeed(agentDto(row))
      : Effect.fail(
          problem(404, "Agent was not found. Use the userId returned by the agents list."),
        ),
  );
}
