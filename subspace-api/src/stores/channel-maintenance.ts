import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import {
  channelAdmin,
  channelRecipient,
  digest,
  type channelStatusSources,
  pullBinding,
  type SourceTx,
} from "../channel-status-sources";
import { problem } from "../problems";
import { Line, Paragraph, Uuid } from "../validation";
import type { Observations } from "./briefing-cutoff";
import { postgresRows, sqliteRows } from "./fleet-reads/queries";

const limit = Schema.isMaxLength(32);
export const ThreadRootId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u));
const inputAction = Schema.Struct({
  id: Uuid,
  kind: Schema.Literals(["question", "approval", "merge", "review"]),
  title: Line(200),
  reference: Line(256),
  threadRootId: Schema.optionalKey(Schema.NullOr(ThreadRootId)),
  assigneeId: Uuid,
  urgent: Schema.optional(Schema.Boolean),
  reviewerLogin: Schema.optional(
    Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/u)),
  ),
}).annotate({ parseOptions: { onExcessProperty: "error" } });

export const OfficerBriefing = Schema.Struct({
  audienceVersion: Line(128),
  workVersion: Line(128),
  baseRevision: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  headline: Paragraph(960),
  body: Paragraph(960),
  nextStep: Paragraph(960),
  confirmed: Schema.Boolean,
  issueReferences: Schema.Array(Line(120)).check(limit),
  actions: Schema.optional(Schema.Array(inputAction).check(limit)),
  resolve: Schema.optional(Schema.Array(Uuid).check(limit)),
}).annotate({ identifier: "OfficerBriefing", parseOptions: { onExcessProperty: "error" } });

export type Publication = typeof OfficerBriefing.Type;
type Ask = typeof inputAction.Type;
export type SavedAsk = Ask & {
  origin: string;
  issueId: string | null;
  createdAt: string;
  issue: string | null;
  pullId?: string;
};
export type Bindings = {
  dependencies: readonly string[];
  citations?: readonly [string, string][];
};
export type SeenOutcomes = Record<string, { closed?: string; reopened?: string }>;
export type Maintenance = Bindings & {
  request: string;
  authored: boolean;
  confirmedAt: number | null;
  issueReferences: readonly string[];
  observed: string;
  // Private renewal evidence cannot grant officer confirmation.
  observations?: Observations;
  pendingOutcome?: string;
  trackerReplacement?: boolean;
  retry?: { tick: number; ships: readonly string[] };
  batch?: {
    outcomes?: SeenOutcomes;
    summary: string;
    generated?: { headline: string; body: string; nextStep: string };
    bindings?: Bindings;
    revisions?: readonly string[];
    tracker?: boolean;
    deferred?: boolean;
  };
  receipt?: {
    baseRevision?: number;
    workVersion?: string;
    audienceVersion?: string;
    changed: boolean;
    revision: number;
    nextDueAt: string | null;
  };
};
// Keep the tracker marker in JSON for the history query. The API alone reads
// this storage format and still accepts rows written as plain JSON.
export function encodeMaintenance(state: Maintenance) {
  const json = JSON.stringify(state);
  if (json.length < 4096) return json;
  const packed = JSON.stringify({
    trackerReplacement: state.trackerReplacement,
    packed: brotliCompressSync(json, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
    }).toString("base64"),
  });
  return Buffer.byteLength(packed) < Buffer.byteLength(json) ? packed : json;
}

export function decodeMaintenance(json: string): Maintenance {
  const state: Maintenance | { packed: string } = JSON.parse(json);
  return "packed" in state
    ? JSON.parse(brotliDecompressSync(Buffer.from(state.packed, "base64")).toString("utf8"))
    : state;
}

type Task = { id: string; projectId: string; reference: string };
type Pull = {
  id: string;
  issueId: string;
  head: string | null;
  failure: string | null;
  approvalExpired: number;
  issue: string;
  reference: string;
  state: string;
  login: string | null;
  verdict: string | null;
};
const isPull = (a: Ask) => a.kind === "merge" || a.kind === "review";
const isClosed = (p: Pull, a: Ask) =>
  p.state !== "open" ||
  (a.kind === "review" &&
    a.reviewerLogin !== undefined &&
    p.login === a.reviewerLogin.toLowerCase() &&
    !p.approvalExpired &&
    p.verdict === "approved");
const key = (a: Ask) => a.reference.toLowerCase();
// Older requests store the issue ID, issue key and repository reference only.
// Keep that binding usable. Editing the request records the matching PR ID.
const matchesPull = (a: SavedAsk, p: Pull) =>
  p.issueId === a.issueId &&
  p.issue === a.issue &&
  p.reference === key(a) &&
  (a.pullId === undefined || a.pullId === p.id);
const pullCitation = /(?<![A-Za-z0-9._/-])[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+#[1-9]\d*/gu;
const restrictedProse = /https?:\/\/|\/pull\/|[A-Za-z0-9._-]+#[0-9]+/iu;

export function fits({
  headline,
  body,
  nextStep,
}: {
  headline: string;
  body: string;
  nextStep: string;
}) {
  const text = [headline, body, nextStep].filter(Boolean).join(" ");
  return (
    text.isWellFormed() && Array.from(text).length <= 480 && text.trim().split(/\s+/u).length <= 60
  );
}

// A missing binding cannot establish clearance. Redact the target and mark
// the recipient's coverage uncertain until the original binding returns.
export function disposition(a: SavedAsk, pulls: readonly Pull[]) {
  if (!isPull(a)) return "open";
  const links = pulls.filter((p) => matchesPull(a, p));
  if (!links.length) return "unverified";
  // Keep the observed closure until a later observation verifies a reopen.
  if (links.some((p) => p.state === "closed" || p.state === "merged")) return "satisfied";
  if (
    links.some(
      (p) =>
        p.failure ||
        (p.state === "open" &&
          a.kind === "review" &&
          a.reviewerLogin &&
          (!p.head || (p.login === a.reviewerLogin.toLowerCase() && p.approvalExpired))),
    )
  )
    return "uncertain";
  return links.some((p) => isClosed(p, a)) ? "satisfied" : "open";
}

export function requestStatus(
  a: SavedAsk,
  {
    bindings,
    linked,
  }: {
    bindings: readonly { id: string; reference: string }[];
    linked: readonly Pull[];
  },
) {
  return a.issue && !bindings.some((w) => w.id === a.issueId && w.reference === a.issue)
    ? "unverified"
    : disposition(a, linked);
}

export const requestId = (shipId: string | null, id: string) =>
  `request:${shipId ?? "starbase"}:${id}`;

export type RequestLedger = {
  actions: SavedAsk[];
  // Digest of what readers saw at the last check. A renewal announces a change.
  seen?: string;
  cursor?: {
    request: string;
    receipt: {
      baseRevision: number;
      workVersion: string;
      audienceVersion: string;
      changed: false;
      revision: number | null;
      nextDueAt: string | null;
    };
  };
};

export function decodeLedger(value: string): RequestLedger {
  const saved = JSON.parse(value) as SavedAsk[] | RequestLedger;
  return Array.isArray(saved) ? { actions: saved } : saved;
}

export function storeRequests(
  tx: SourceTx,
  org: string,
  fleet: string,
  ship: string | null,
  ledger: RequestLedger,
) {
  const query = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
  return query(sql`insert into channel_requests(organisation_id,fleet_id,ship_id,channel_key,requests)
    values (${org},${fleet},${ship},${ship ?? "starbase"},${JSON.stringify(ledger)})
    on conflict(organisation_id,fleet_id,channel_key) do update set requests=excluded.requests returning channel_key`);
}

export function savedRequests(tx: SourceTx, org: string, fleet: string) {
  const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
  return read<{ key: string; requests: string }>(
    sql`select channel_key as key,requests from channel_requests where organisation_id=${org} and fleet_id=${fleet}`,
  ).pipe(Effect.map((rows) => new Map(rows.map((r) => [r.key, decodeLedger(r.requests)]))));
}

const invalid = () =>
  Effect.fail(problem(400, "Check the briefing, assigned work, request targets and recipients."));
export const conflict = () =>
  Effect.fail(problem(409, "The briefing has changed. Read the channel before publishing again."));

export function prepare(
  tx: SourceTx,
  {
    org,
    fleet,
    readers,
    personalTargets,
    origin,
    decisions,
    work,
    authoredPulls,
    capacityPulls,
    citationVersions,
  }: {
    org: string;
    fleet: string;
    origin: string;
    decisions: readonly { identifier: string }[];
    readers: Map<string, Set<string>> | null;
    personalTargets: Effect.Success<ReturnType<typeof channelStatusSources>>["personalTargets"];
    work: readonly Task[];
    authoredPulls: readonly Pull[];
    capacityPulls: readonly Pull[];
    citationVersions: ReadonlyMap<string, string>;
  },
  input: Publication,
  saved: readonly SavedAsk[],
  revision: number,
  now: number,
) {
  return Effect.gen(function* () {
    const read = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
    const updates = input.actions ?? [];
    const tasks = new Map(work.map((issue) => [issue.reference, issue]));
    const shared = input.issueReferences.filter((ref) => tasks.has(ref));
    const references = new Set(shared);
    const personal = input.issueReferences.filter((ref) => !tasks.has(ref));
    const text = [input.headline, input.body, input.nextStep].join(" ");
    const pullReferences = new Set((text.match(pullCitation) ?? []).map((r) => r.toLowerCase()));
    const prose = text.replace(pullCitation, "");
    const citedPulls = authoredPulls.filter(
      (p) => references.has(p.issue) && pullReferences.has(p.reference),
    );
    const decisionKeys = prose.match(/\bD-\d+-[A-Z][A-Z0-9]*\b/gu) ?? [];
    const cited =
      prose.replace(/\bD-\d+-[A-Z][A-Z0-9]*\b/gu, "").match(/\b[A-Z][A-Z0-9]{0,20}-[1-9]\d*\b/gu) ??
      [];
    if (
      !fits(input) ||
      decisionKeys.some((k) => !decisions.some((d) => d.identifier === k)) ||
      restrictedProse.test(prose) ||
      updates.some((a) => restrictedProse.test(a.title)) ||
      pullReferences.size !== new Set(citedPulls.map((p) => p.reference)).size ||
      (!input.headline.trim() &&
        (input.confirmed ||
          input.headline ||
          input.body ||
          input.nextStep ||
          !(updates.length || input.resolve?.length))) ||
      new Set(input.issueReferences).size !== input.issueReferences.length ||
      cited.some((ref) => !references.has(ref)) ||
      personal.some(
        (ref) => ref === "channel" || !updates.some((a) => !isPull(a) && a.reference === ref),
      )
    )
      return yield* invalid();
    // A PR can be cited through several issues. Deduplicate by the full binding.
    const citationKeys = new Set([...decisionKeys, ...citedPulls.map(pullBinding)]);
    const resolve = (input.resolve ?? []).map((id) => id.toLowerCase());
    const ids = [...updates.map((a) => a.id.toLowerCase()), ...resolve];
    if (new Set(ids).size !== ids.length) return yield* invalid();
    const recipients = [...new Set(updates.map((a) => a.assigneeId.toLowerCase()))];
    const restricted = new Map<string, Set<string>>();
    if (recipients.length) {
      const users = yield* read<{
        id: string;
        admin: number;
      }>(sql`select u.id,case when ${channelAdmin} then 1 else 0 end as admin from users u
     left join fleet_access f on f.fleet_id=${fleet}
     left join fleet_access_grants g on g.fleet_id=${fleet} and g.user_id=u.id and g.organisation_id=u.organisation_id
     where u.organisation_id=${org} and u.active and u.agent_rank is null
       and ${channelRecipient}
       and u.id in (${sql.join(
         recipients.map((id) => sql`${id}`),
         sql`,`,
       )})`);
      if (
        users.length !== recipients.length ||
        users.some((u) => readers && !u.admin && !readers.has(u.id))
      )
        return yield* invalid();
      if (readers)
        for (const user of users) {
          const projects = readers.get(user.id);
          if (!user.admin && projects) restricted.set(user.id, projects);
        }
    }
    if (
      updates.some(
        (a) =>
          isPull(a) &&
          (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+#[1-9]\d{0,9}$/u.test(a.reference) ||
            Number(a.reference.split("#")[1]) > 2147483647),
      )
    )
      return yield* invalid();
    const targets = yield* personalTargets(personal);
    // A closure can be reversed and an approval can expire. Only a merge is final.
    const actions = new Map(
      saved
        .filter(
          (a) =>
            !isPull(a) || !capacityPulls.some((p) => matchesPull(a, p) && p.state === "merged"),
        )
        .map((a) => [a.id, a]),
    );
    for (const id of resolve) {
      const old = actions.get(id);
      if (!old || old.origin !== origin || old.kind === "merge" || old.reviewerLogin)
        return yield* invalid();
      actions.delete(id);
    }
    let admitsRequest = false;
    for (const action of updates) {
      const id = action.id.toLowerCase();
      const assigneeId = action.assigneeId.toLowerCase();
      const previous = actions.get(id);
      // Older officers omit the root when refreshing an existing request.
      const threadRootId = action.threadRootId ?? previous?.threadRootId ?? undefined;
      admitsRequest ||= previous === undefined;
      if (
        previous &&
        (previous.origin !== origin ||
          previous.kind !== action.kind ||
          previous.assigneeId !== assigneeId ||
          previous.reference !== action.reference ||
          (previous.threadRootId && previous.threadRootId !== threadRootId) ||
          previous.reviewerLogin !== action.reviewerLogin)
      )
        return yield* conflict();
      if (threadRootId !== undefined && (action.reference !== "channel" || isPull(action)))
        return yield* invalid();
      if (action.reviewerLogin !== undefined && action.kind !== "review") return yield* invalid();
      let issue: string | null = action.reference === "channel" ? null : action.reference;
      let pullId: string | undefined;
      if (isPull(action)) {
        const links = authoredPulls.filter(
          (p) => p.reference === key(action) && references.has(p.issue),
        );
        const link = links.find((p) => !previous || matchesPull(previous, p));
        if (!link || links.some((p) => p.failure || isClosed(p, action))) return yield* invalid();
        issue = link.issue;
        pullId = link.id;
        citationKeys.add(pullBinding(link));
      }
      let issueId: string | null = null;
      if (issue !== null) {
        const target = references.has(issue)
          ? tasks.get(issue)
          : targets.find((t) => t.reference === issue && t.assigneeId === assigneeId);
        const allowed = restricted.get(assigneeId);
        if (!target || (allowed && !allowed.has(target.projectId))) return yield* invalid();
        issueId = target.id;
      }
      actions.set(id, {
        ...action,
        threadRootId,
        id,
        assigneeId,
        origin,
        issue,
        pullId,
        issueId,
        createdAt: previous?.createdAt ?? new Date(now).toISOString(),
      });
    }
    if (
      admitsRequest &&
      [...actions.values()].filter(
        (a) => a.origin === origin && disposition(a, capacityPulls) !== "satisfied",
      ).length > 32
    )
      return yield* invalid();
    return {
      maintenance: {
        request: digest(input),
        authored: true,
        confirmedAt: input.confirmed ? revision : null,
        issueReferences: shared,
        citations: [...citationVersions].filter(([key]) => citationKeys.has(key)),
      },
      actions: [...actions.values()],
    };
  });
}
