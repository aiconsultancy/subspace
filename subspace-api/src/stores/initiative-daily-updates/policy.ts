import { Effect } from "effect";
import type { Member } from "../../identity";
import { initiativeLineage } from "../../initiative-access";
import { problem } from "../../problems";
import type { DailyUpdate, DailyUpdateStore, Evidence, ListQuery } from "./contract";

export const evidenceLimit = 12;
const pageSize = 25;
const officerRequired = "A verified Rear Admiral of this initiative's fleet is required.";
const windowStillOpen = "The reporting window is still open. Retry after the cutoff.";
const verified = (member: Member) =>
  member.active && member.agentRank === "rearAdmiral" && Boolean(member.keyCredential);
const result = ({ initiativeId, reportDate, authorId, body, publishedAt }: DailyUpdate) => ({
  initiativeId,
  reportDate,
  authorId,
  body,
  publishedAt: publishedAt.toISOString(),
});

export function listWith(store: DailyUpdateStore, member: Member, id: string, query: ListQuery) {
  return Effect.gen(function* () {
    const { from, through, limit = 20 } = query;
    if (from && through && from > through)
      return yield* Effect.fail(problem(400, "Through must be on or after from."));
    if (!(yield* store.policy(member)).grants.has(id))
      return yield* Effect.fail(problem(404, "Initiative not found."));
    const rows = yield* store.list(member, id, { ...query, limit });
    const items = rows.slice(0, limit).map(result);
    return { items, nextBefore: rows.length > limit ? (items.at(-1)?.reportDate ?? null) : null };
  });
}

export function publishWith(
  store: DailyUpdateStore,
  member: Member,
  id: string,
  reportDate: string,
  window: { from: string; through: string; timeZone: string },
) {
  return Effect.gen(function* () {
    if (!verified(member) || !member.agentFleetId)
      return yield* Effect.fail(problem(403, officerRequired));
    const fleet = member.agentFleetId;
    const from = new Date(window.from);
    const through = new Date(window.through);
    const duration = through.getTime() - from.getTime();
    if (!(duration > 0) || duration > 26 * 60 * 60_000)
      return yield* Effect.fail(problem(400, "Choose a positive window up to 26 hours."));
    let localDate: string;
    try {
      localDate = new Intl.DateTimeFormat("sv-SE", {
        timeZone: window.timeZone,
        dateStyle: "short",
      }).format(through);
    } catch {
      return yield* Effect.fail(problem(400, "Choose a valid reporting time zone."));
    }
    if (reportDate !== localDate)
      return yield* Effect.fail(
        problem(400, "Report date must match the end of the reporting window in its time zone."),
      );
    yield* store.lock(member.organisationId);
    const scope = (yield* store.policy(member)).grants.get(id);
    if (!scope) return yield* Effect.fail(problem(404, "Initiative not found."));
    if (
      !(yield* store.registered(member, fleet)) ||
      (yield* store.fleet(member.organisationId, id)) !== fleet ||
      scope.role === "viewer"
    )
      return yield* Effect.fail(problem(403, officerRequired));
    if (scope.archived) return yield* Effect.fail(problem(409, "The initiative is archived."));
    const previous = yield* store.previous(member, id, reportDate);
    if (previous) {
      if (previous.authorId === member.id) return result(previous);
      return yield* Effect.fail(
        problem(409, "An update already exists for this initiative and date."),
      );
    }
    if (through.getTime() > Date.now()) return yield* Effect.fail(problem(503, windowStillOpen));
    const [target] = yield* store.names(member, [id]);
    if (!target) return yield* Effect.fail(problem(404, "Initiative not found."));
    const evidence = yield* store.evidence(member, id, from, through);
    if (!evidence.length) return;
    const saved = yield* store.insert(member, id, reportDate, render(target.name, evidence));
    if (!saved) return yield* Effect.fail(problem(500, "The update could not be saved."));
    return result(saved);
  });
}

export function activityWith(
  store: DailyUpdateStore,
  member: Member,
  fleet: string,
  query: { from: string; through: string; after?: string },
) {
  return Effect.gen(function* () {
    if (!verified(member) || member.agentFleetId !== fleet)
      return yield* Effect.fail(problem(403, officerRequired));
    const from = new Date(query.from);
    const through = new Date(query.through);
    const duration = through.getTime() - from.getTime();
    if (!(duration > 0) || duration > 26 * 60 * 60_000)
      return yield* Effect.fail(problem(400, "Choose a positive window up to 26 hours."));
    if (through.getTime() > Date.now()) return yield* Effect.fail(problem(503, windowStillOpen));
    const policy = yield* store.policy(member);
    const eligible = [...policy.grants]
      .filter(
        ([id, scope]) =>
          (!query.after || id > query.after) &&
          !scope.archived &&
          scope.role !== "viewer" &&
          initiativeLineage(id, policy.rows).find((row) => row.fleetId)?.fleetId === fleet,
      )
      .map(([id]) => id)
      .sort()
      .slice(0, pageSize + 1);
    const page = eligible.slice(0, pageSize);
    if (!page.length) return { items: [], nextAfter: null };
    const names = new Map((yield* store.names(member, page)).map(({ id, name }) => [id, name]));
    const items = [];
    for (const id of page) {
      const name = names.get(id);
      if (!name) continue;
      const evidence = yield* store.evidence(member, id, from, through);
      if (evidence.length) items.push({ initiativeId: id, name, evidence });
    }
    return { items, nextAfter: eligible.length > pageSize ? (page.at(-1) ?? null) : null };
  });
}

function literal(value: string) {
  return value
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, 200)
    .replace(/\p{Cs}$/u, "")
    .replace(/[^ \p{L}\p{N}:./·–-]/gu, (character) => "&#" + character.codePointAt(0) + ";");
}
function render(name: string, evidence: readonly Evidence[]) {
  const labels = { decision: "Decision", issue: "Issue", pullRequest: "Pull request" };
  return [
    `## ${literal(name)}`,
    ...evidence.map(
      ({ kind, reference, title, state }) =>
        `- ${labels[kind]} ${literal(reference)} · ${literal(title)} (${kind === "issue" ? "current state: " : ""}${literal(state)})`,
    ),
  ].join("\n\n");
}
