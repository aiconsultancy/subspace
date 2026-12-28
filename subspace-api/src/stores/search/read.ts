import type { SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { onBackend } from "../../db/selected";
import { sqliteReadSnapshot } from "../../db/sqlite";
import type { Member } from "../../identity";
import { waitingForInitiative } from "../../initiative-policy";
import { answeredAt, type ProposalSigns } from "../decision-reads/contract";
import type { InitiativePolicy } from "../initiative-access/policy";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import type { decisionStatuses, issueTypes, stateTypes } from "../../schema";
import { readDocumentSnippets } from "../documents/snippets";
import { searchQueries } from "./queries";

export const searchKinds: ReadonlySet<string> = new Set([
  "issues",
  "decisions",
  "projects",
  "documents",
]);

interface SearchQuery {
  readonly q: string;
  readonly project?: string | undefined;
  readonly types?: string | undefined;
  readonly limit?: number | undefined;
}

interface RecordHit {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly projectKey: string;
}

interface IssueHit extends RecordHit {
  readonly type: (typeof issueTypes)[number];
  readonly stateName: string;
  readonly stateType: (typeof stateTypes)[number];
}

interface DecisionRow extends RecordHit, ProposalSigns {
  readonly status: (typeof decisionStatuses)[number];
  readonly decidedOn: string;
  /** As the database returns it: a date, or its text or number. */
  readonly outcomeAt: Date | string | number | null;
}

interface ProjectHit {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

type DocumentHit = Pick<RecordHit, "id" | "title">;

function decisionHit(row: DecisionRow) {
  const { hasChoices, humanResponseRequired, hasAnswerProvenance, outcomeAt, ...hit } = row;
  return {
    ...hit,
    answeredAt: answeredAt(
      { hasChoices, humanResponseRequired, hasAnswerProvenance },
      outcomeAt === null ? null : new Date(outcomeAt),
    ),
  };
}

type Read = <Row extends object>(
  statement: SQL,
) => Effect.Effect<readonly Row[], EffectDrizzleQueryError>;

function searchSnapshot<E>(
  backend: "postgres" | "sqlite",
  scope: Effect.Effect<InitiativePolicy | null, E>,
  read: Read,
  member: Member,
  query: SearchQuery,
) {
  return Effect.gen(function* () {
    const policy = yield* scope;
    if (policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    const limit = query.limit ?? 6;
    const kinds = query.types
      ? new Set(
          query.types
            .toLowerCase()
            .split(",")
            .map((kind) => kind.trim()),
        )
      : searchKinds;
    const statements = searchQueries(backend, member, policy, { ...query, limit });
    const issueRows = kinds.has("issues") ? yield* read<IssueHit>(statements.issues) : [];
    const decisionRows = kinds.has("decisions")
      ? yield* read<DecisionRow>(statements.decisions)
      : [];
    const projectRows = kinds.has("projects") ? yield* read<ProjectHit>(statements.projects) : [];
    const documentRows = kinds.has("documents")
      ? yield* read<DocumentHit>(statements.documents)
      : [];
    const group = <Row>(rows: readonly Row[]) => ({
      items: rows.slice(0, limit),
      hasMore: rows.length > limit,
    });
    const documents = group(documentRows);
    const snippets = yield* readDocumentSnippets(
      backend,
      read,
      member.organisationId,
      documents.items.map(({ id }) => id),
      query.q,
    );
    return {
      issues: group(issueRows),
      decisions: group(decisionRows.map(decisionHit)),
      projects: group(projectRows.map((row) => ({ ...row, archived: false }))),
      documents: {
        ...documents,
        items: documents.items.map((row) => ({ ...row, snippet: snippets.get(row.id) ?? null })),
      },
    };
  });
}

/** Read the caller's grants and all requested result groups in one database snapshot. */
export const search = (member: Member, query: SearchQuery) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          searchSnapshot(
            "postgres",
            postgresInitiativeAuthorisation(tx).scoped(member),
            (statement) => tx.execute(statement, "objects"),
            member,
            query,
          ),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          searchSnapshot(
            "sqlite",
            sqliteInitiativeAuthorisation(tx).scoped(member),
            (statement) => tx.all(statement),
            member,
            query,
          ),
        ),
      ),
  });
