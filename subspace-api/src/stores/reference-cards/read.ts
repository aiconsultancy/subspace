import { Effect, Schema } from "effect";
import { sql } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { onBackend } from "../../db/selected";
import { sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { DesignApproval } from "../../decision-choices";
import { memberKind, type Member } from "../../identity";
import { mentionPeople } from "../../mentions";
import { person } from "../../projects";
import * as postgres from "../../schema";
import { dateTime } from "../../validation";
import type { UploadRow } from "../chat-uploads/contract";
import { postgresRows, sqliteRows, type ReadRows } from "../fleet-reads/queries";
import type { PullRequestReference } from "../../project-repositories";
import type { GithubReadReads } from "../github-read-settings/contract";
import { resolvePullRequestsWith } from "../github-read-settings/policy";
import { readsPostgres as githubReadsPostgres } from "../github-read-settings/postgres";
import { readsSqlite as githubReadsSqlite } from "../github-read-settings/sqlite";
import type { InitiativePolicy } from "../initiative-access/policy";
import {
  postgresInitiativeAuthorisation,
  readableIssueExists,
  readableProjectIds,
} from "../initiative-access/postgres";
import {
  readableIssueExistsSqlite,
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import type { SnapshotActivity, SnapshotProgress, SnapshotPull } from "../issue-snapshot/contract";
import {
  readPostgresHeads,
  readPostgresIssueProgress,
  readPostgresPulls,
} from "../issue-snapshot/postgres";
import { snapshotQueries } from "../issue-snapshot/query";
import { headRowsQuery, pullRows, readSqliteIssueProgress } from "../issue-snapshot/sqlite";
import { activityDto, pullRequestSummary } from "../issue-summary/summary";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import {
  chatUploadsWhere,
  referenceCardQueries,
  type DecisionCardRow,
  type DocumentCardRow,
  type IssueCardRow,
} from "./queries";

/** Distinct keys to read, in the stored case. */
export type ReferenceKeys = {
  readonly issues: readonly string[];
  readonly decisions: readonly string[];
  readonly decisionIds: readonly string[];
  readonly documents: readonly string[];
  readonly uploads: readonly string[];
  readonly pulls: readonly PullRequestReference[];
};

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

type Engine = {
  readonly organisationId: string;
  readonly policy: InitiativePolicy | null;
  readonly rows: ReadRows;
  readonly queries: ReturnType<typeof referenceCardQueries>;
  readonly progress: (ids: readonly string[]) => Query<readonly SnapshotProgress[]>;
  readonly heads: (ids: readonly string[]) => Query<readonly SnapshotActivity[]>;
  readonly pulls: (ids: readonly string[]) => Query<readonly SnapshotPull[]>;
  readonly people: (ids: string[]) => Query<readonly Member[]>;
  readonly uploads: readonly UploadRow[];
  readonly github: GithubReadReads;
};

/** The design revision that a decision approves. */
export const DesignTarget = Schema.Struct({
  issueId: DesignApproval.fields.issueId,
  documentId: DesignApproval.fields.documentId,
  documentRevision: DesignApproval.fields.documentRevision,
});
const decodeTarget = Schema.decodeUnknownSync(Schema.fromJsonString(DesignTarget));
const time = (milliseconds: number | string) => dateTime(new Date(Number(milliseconds)));
const named = (displayName: string | null, agentRank: string | null) =>
  displayName === null ? null : { displayName, kind: memberKind({ agentRank }) };

/** Someone on an issue, without an agent's place in its fleet. */
function cardMember(member: Member | undefined) {
  const read = person(member);
  if (!read) return null;
  const { userId, displayName, isFormerMember, kind, agent } = read;
  return { userId, displayName, isFormerMember, kind, agent: agent && { rank: agent.rank } };
}

function cardActivity(event: SnapshotActivity, member: Member | undefined) {
  const { kind, occurredAt, actor } = activityDto(event, member);
  const { type, label } = actor;
  return { kind, occurredAt, actor: { type, person: cardMember(member), label } };
}

/** What a card says of its issue beside the issue's own row. */
function issueFacts(engine: Engine, found: readonly IssueCardRow[]) {
  return Effect.gen(function* () {
    const ids = found.map(({ id }) => id);
    const trackers = found.flatMap(({ id, type }) => (type === "tracker" ? [id] : []));
    const counts = trackers.length ? yield* engine.progress(trackers) : [];
    const heads = yield* engine.heads(ids);
    const named = found.flatMap(({ assigneeId, ownerId }) => [assigneeId, ownerId]);
    for (const { actorId } of heads) named.push(actorId);
    const people = yield* engine.people([...new Set(named.flatMap((id) => id ?? []))]);
    return {
      counts: new Map(counts.map((entry) => [entry.issueId, entry])),
      heads: new Map(heads.map((event) => [event.issueId, event])),
      pulls: Map.groupBy(yield* engine.pulls(ids), ({ issueId }) => issueId),
      people: new Map<string | null, Member>(people.map((member) => [member.id, member])),
    };
  });
}
type IssueFacts = Effect.Success<ReturnType<typeof issueFacts>>;

function issueCard(row: IssueCardRow, { counts, heads, pulls, people }: IssueFacts) {
  const progress = counts.get(row.id);
  const head = heads.get(row.id);
  const linked = pulls.get(row.id);
  return {
    identifier: row.identifier,
    type: row.type,
    title: row.title,
    summary: row.summary,
    state: { type: row.stateType, name: row.stateName },
    archivedAt: row.archivedAt === null ? null : time(row.archivedAt),
    lastActivityAt: time(row.lastActivityAt),
    parent:
      row.parentIdentifier === null || row.parentTitle === null
        ? null
        : { identifier: row.parentIdentifier, title: row.parentTitle },
    progress:
      row.type === "tracker" ? { total: progress?.total ?? 0, done: progress?.done ?? 0 } : null,
    assignee: cardMember(people.get(row.assigneeId)),
    owner: cardMember(people.get(row.ownerId)),
    priority: row.priority,
    dueDate: row.dueDate,
    readyForAgents: Boolean(row.readyForAgents),
    pullRequestSummary: linked ? pullRequestSummary(linked) : null,
    lastActivity: head ? cardActivity(head, people.get(head.actorId)) : null,
  };
}

function issueCards(engine: Engine, keys: readonly string[]) {
  const { rows, queries } = engine;
  return Effect.gen(function* () {
    if (!keys.length) return new Map<string, ReturnType<typeof issueCard>>();
    // A moved issue answers to its old key, which wins over an issue that has that key now.
    const moved = new Map(
      (yield* rows<{ identifier: string; id: string }>(queries.aliases(keys))).map(
        ({ identifier, id }) => [identifier, id],
      ),
    );
    const found = yield* rows<IssueCardRow>(
      queries.issues(
        [...new Set(moved.values())],
        keys.filter((key) => !moved.has(key)),
      ),
    );
    if (!found.length) return new Map<string, ReturnType<typeof issueCard>>();
    const facts = yield* issueFacts(engine, found);
    const cards = new Map(
      found.flatMap((row) => {
        const card = issueCard(row, facts);
        return [[row.id, card] as const, [row.identifier, card] as const];
      }),
    );
    return new Map(
      keys.flatMap((key) => {
        const card = cards.get(moved.get(key) ?? key);
        return card ? [[key, card] as const] : [];
      }),
    );
  });
}

function decisionCard(row: DecisionCardRow, designApproval: typeof DesignTarget.Type | null) {
  return {
    identifier: row.identifier,
    title: row.title,
    status: row.status,
    version: row.version,
    decidedOn: row.decidedOn,
    madeBy: named(row.makerName, row.makerRank),
    madeByAgentName: row.madeByAgentName,
    designApproval,
  };
}

const targetKey = (target: { readonly documentId: string; readonly issueId: string }) =>
  `${target.documentId}:${target.issueId}`.toLowerCase();

/** Each card under its ID and its identifier. */
function decisionCards(
  { policy, rows, queries }: Engine,
  ids: readonly string[],
  identifiers: readonly string[],
) {
  return Effect.gen(function* () {
    if (!ids.length && !identifiers.length)
      return new Map<string, ReturnType<typeof decisionCard>>();
    const found = (yield* rows<DecisionCardRow>(queries.decisions(ids, identifiers))).map(
      (row) => ({
        row,
        target: row.designApproval === null ? null : decodeTarget(row.designApproval),
      }),
    );
    const documents = found.flatMap(({ target }) =>
      target ? [target.documentId.toLowerCase()] : [],
    );
    // A scoped reader may see a decision without the document that it approves.
    const readable =
      policy && documents.length
        ? new Set(
            (yield* rows<{ documentId: string; issueId: string }>(
              queries.approvalTargets([...new Set(documents)]),
            )).map(targetKey),
          )
        : null;
    return new Map(
      found.flatMap(({ row, target }) => {
        const shown = target && (!readable || readable.has(targetKey(target))) ? target : null;
        const card = decisionCard(row, shown);
        return [[row.id, card] as const, [row.identifier, card] as const];
      }),
    );
  });
}

/** The uploads by client ID, with what their access rule asks. */
function sourcedUploads({ policy, rows, queries, uploads }: Engine) {
  return Effect.gen(function* () {
    const sources = [...new Set(uploads.flatMap((row) => row.sourceIssueId ?? []))];
    const readable = new Set(
      (sources.length ? yield* rows<{ id: string }>(queries.readableIssues(sources)) : []).map(
        ({ id }) => id,
      ),
    );
    return new Map(
      uploads.map((row) => [
        row.clientId,
        {
          row,
          scoped: policy !== null,
          sourceReadable: row.sourceIssueId !== null && readable.has(row.sourceIssueId),
        },
      ]),
    );
  });
}

function cardsWith(engine: Engine, keys: ReferenceKeys) {
  return Effect.gen(function* () {
    return {
      issues: yield* issueCards(engine, keys.issues),
      decisions: yield* decisionCards(engine, keys.decisionIds, keys.decisions),
      documents: new Map(
        (keys.documents.length
          ? yield* engine.rows<DocumentCardRow>(engine.queries.documents(keys.documents))
          : []
        ).map((card) => [card.reference, card]),
      ),
      uploads: yield* sourcedUploads(engine),
      pulls: new Map(
        (yield* resolvePullRequestsWith(
          engine.github,
          engine.organisationId,
          engine.policy,
          keys.pulls,
        )).map((card) => [`${card.repository}#${card.number}`, card]),
      ),
    };
  });
}

/**
 * The uploads asked for, and the reader's scope if any card depends on it. Everyone in the
 * organisation sees a verified upload that has no source issue, so those alone do not need it.
 */
function uploadsAndPolicy<E>(
  { uploads: ids, ...records }: ReferenceKeys,
  uploads: Query<readonly UploadRow[]>,
  scoped: Effect.Effect<InitiativePolicy | null, E>,
) {
  return Effect.gen(function* () {
    const found = ids.length ? yield* uploads : [];
    const needed =
      Object.values(records).some((keys) => keys.length > 0) ||
      found.some((row) => !row.chatSourceVerified || row.sourceIssueId !== null);
    return { uploads: found, policy: needed ? yield* scoped : null };
  });
}

/**
 * Reads what reference tiles show, in one snapshot and a number of statements that does not grow
 * with the number of references.
 */
export const readReferenceCards = (member: Member, keys: ReferenceKeys) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const { uploads, policy } = yield* uploadsAndPolicy(
              keys,
              tx
                .select()
                .from(postgres.uploads)
                .where(chatUploadsWhere(postgres, member.organisationId, keys.uploads)),
              postgresInitiativeAuthorisation(tx).scoped(member),
            );
            const projects = policy && readableProjectIds(member, policy);
            return yield* cardsWith(
              {
                organisationId: member.organisationId,
                policy,
                rows: postgresRows(tx),
                queries: referenceCardQueries(
                  postgres,
                  member.organisationId,
                  projects && {
                    projects,
                    issueExists: (id) => readableIssueExists(member, policy, id),
                  },
                  (value) => sql`floor(extract(epoch from ${value}) * 1000)`,
                ),
                progress: (ids) =>
                  readPostgresIssueProgress(tx, member.organisationId, ids, projects ?? undefined),
                heads: (ids) => readPostgresHeads(tx, member.organisationId, ids),
                pulls: (ids) => readPostgresPulls(tx, member.organisationId, ids, policy !== null),
                people: (ids) => mentionPeople(tx, member, ids),
                uploads,
                github: githubReadsPostgres(tx),
              },
              keys,
            );
          }),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const { uploads, policy } = yield* uploadsAndPolicy(
              keys,
              tx
                .select()
                .from(sqlite.uploads)
                .where(chatUploadsWhere(sqlite, member.organisationId, keys.uploads)),
              sqliteInitiativeAuthorisation(tx).scoped(member),
            );
            const projects = policy && readableProjectIdsSqlite(member, policy);
            const snapshots = snapshotQueries(sqlite, member.organisationId);
            return yield* cardsWith(
              {
                organisationId: member.organisationId,
                policy,
                rows: sqliteRows(tx),
                queries: referenceCardQueries(
                  sqlite,
                  member.organisationId,
                  projects && {
                    projects,
                    issueExists: (id) => readableIssueExistsSqlite(member, policy, id),
                  },
                  (value) => value,
                ),
                progress: (ids) =>
                  readSqliteIssueProgress(tx, member.organisationId, ids, projects ?? undefined),
                heads: (ids) => headRowsQuery(tx, member.organisationId, ids),
                pulls: (ids) => pullRows(tx, snapshots, ids, policy !== null),
                people: (ids) => mentionPeopleSqlite(tx, member.organisationId, ids),
                uploads,
                github: githubReadsSqlite(tx),
              },
              keys,
            );
          }),
        ),
      ),
  });
