import { and, eq, inArray, isNull, ne, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { ReadRows } from "../fleet-reads/queries";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";
import { readableIds } from "../initiative-access/query";
import type { ApprovalDocument, ApprovalReads } from "./policy";
import { Effect } from "effect";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import {
  homeIssueId,
  homeIssueJoin,
  issueDocumentJoin,
  type IssueDocumentTables,
} from "../documents/issue-home";

type ApprovalTargetTables = IssueDocumentTables &
  Pick<typeof postgres | typeof sqlite, "issues" | "projects">;

type Approval = Parameters<ApprovalReads["currentDocument"]>[1];
type ProjectApproval = { readonly projectId: string; readonly approval: Approval };

export type CachedApprovalReads = ApprovalReads & {
  readonly preloadTargets: (
    policy: InitiativePolicy | null,
    requests: readonly ProjectApproval[],
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  readonly preloadMembers: (ids: readonly string[]) => Effect.Effect<void, unknown>;
  readonly preloadDocumentTypes: (
    refs: readonly ApprovalTargetRef[],
  ) => Effect.Effect<void, unknown>;
  readonly preloadPlacements: (initiativeIds: readonly string[]) => Effect.Effect<void, unknown>;
};

export type ApprovalTargetRef = {
  readonly documentId: string;
  readonly issueId: string;
};

export const targetKey = (ref: ApprovalTargetRef) =>
  `${ref.documentId.toLowerCase()}:${ref.issueId.toLowerCase()}`;

const approvalKey = (projectId: string, { target, field }: Approval) =>
  `${projectId.toLowerCase()}:${targetKey(target)}:${target.documentRevision}:${field}`;

/**
 * Whether a decision asks for a document or design approval, as `approvalTarget` reads `choices`:
 * either field present and not null. `->>` reads a JSON field as text on both pinned engines, so a
 * stored JSON null counts as absent on each, as it does in `approvalTarget`.
 */
export const approvalDecision = (choices: SQLWrapper) =>
  sql`(${choices} ->> 'documentApproval' is not null or ${choices} ->> 'designApproval' is not null)`;

/**
 * The approval target's document and issue, bound to the caller's native columns.
 */
export function approvalTargetQueries<S extends ApprovalTargetTables>(schema: S) {
  const documents = column(schema, "documents");
  const metadata = column(schema, "issueDocuments");
  const issues = column(schema, "issues");
  const scope = (organisationId: string, target: ApprovalTargetRef) =>
    and(
      eq(documents.organisationId, organisationId),
      eq(documents.id, target.documentId.toLowerCase()),
      eq(documents.homeIssueId, target.issueId.toLowerCase()),
    );
  const type = { type: column(metadata, "type"), documentTypeId: column(documents, "typeId") };
  const reference = column(metadata, "reference");
  const current = (projectId: string | SQL, revision: number | SQL, kind: SQL) =>
    and(
      kind,
      eq(documents.revisionNumber, revision),
      isNull(documents.archivedAt),
      eq(issues.projectId, projectId),
      isNull(issues.archivedAt),
    );
  const metadataJoin = issueDocumentJoin(schema);
  const issueJoin = homeIssueJoin(schema);
  const { readableProjects, readableIssueExists } = readableIds(schema.projects, issues);
  return {
    type,
    metadataJoin,
    scope,
    issueId: homeIssueId(schema),
    reads(read: ReadRows, backend: "postgres" | "sqlite", member: Member) {
      const org = member.organisationId;
      const visible = (policy: InitiativePolicy) =>
        and(
          inArray(metadata.originalProjectId, readableProjects(member, policy)),
          readableIssueExists(member, policy, documents.homeIssueId),
        );
      const from = sql`from ${schema.documents} join ${schema.issueDocuments} on ${metadataJoin}`;
      const columns = sql`${reference} as reference, ${type.type} as type, ${type.documentTypeId} as "documentTypeId"`;
      const readable = new WeakMap<InitiativePolicy, Map<string, boolean>>();
      const currentDocuments = new Map<string, ApprovalDocument | undefined>();
      const visibilityCache = (policy: InitiativePolicy) => {
        const cached = readable.get(policy);
        if (cached) return cached;
        const cache = new Map<string, boolean>();
        readable.set(policy, cache);
        return cache;
      };
      return {
        canReadTarget: (policy: InitiativePolicy, ref: ApprovalTargetRef) => {
          const cache = visibilityCache(policy);
          const key = targetKey(ref);
          const cached = cache.get(key);
          if (cached !== undefined) return Effect.succeed(cached);
          return read<{ id: string }>(
            sql`select ${documents.id} ${from} where ${and(scope(org, ref), visible(policy))}`,
          ).pipe(
            Effect.map(([row]) => {
              cache.set(key, Boolean(row));
              return Boolean(row);
            }),
          );
        },
        currentDocument: (projectId: string, approval: Approval) => {
          const key = approvalKey(projectId, approval);
          if (currentDocuments.has(key)) return Effect.succeed(currentDocuments.get(key));
          const { target, field } = approval;
          return read<ApprovalDocument>(sql`select ${columns} ${from}
            join ${schema.issues} on ${issueJoin}
            where ${and(
              scope(org, target),
              current(
                projectId.toLowerCase(),
                target.documentRevision,
                field === "designApproval"
                  ? eq(metadata.type, "design")
                  : ne(metadata.type, "design"),
              ),
            )}`).pipe(Effect.map(([row]) => row));
        },
        preloadTargets: (policy: InitiativePolicy | null, requests: readonly ProjectApproval[]) => {
          if (!requests.length) return Effect.void;
          const entries = JSON.stringify(
            requests.map(({ projectId, approval: { target, field } }, index) => [
              projectId.toLowerCase(),
              target.documentId.toLowerCase(),
              target.issueId.toLowerCase(),
              target.documentRevision,
              field === "designApproval" ? 1 : 0,
              index,
            ]),
          );
          const postgres = backend === "postgres";
          const entriesTable = postgres
            ? sql`jsonb_array_elements(${entries}::jsonb) as entry(value)`
            : sql`json_each(${entries}) as entry`;
          // Start from the requested targets so SQLite does not scan the organisation's documents.
          const join = postgres ? sql`join` : sql`cross join`;
          const uuid = (value: SQL) => (postgres ? sql`cast(${value} as uuid)` : value);
          return read<
            ApprovalDocument & {
              position: number;
              readable: boolean | number | null;
              current: boolean | number | null;
            }
          >(sql`
            select cast(entry.value ->> 5 as integer) as position, ${columns},
              ${policy ? visible(policy) : sql`true`} as readable,
              (${current(
                uuid(sql`entry.value ->> 0`),
                sql`cast(entry.value ->> 3 as integer)`,
                sql`(${type.type} = 'design') = (cast(entry.value ->> 4 as integer) <> 0)`,
              )}) as current
            from ${entriesTable}
            ${join} ${schema.documents} on ${documents.organisationId} = ${org}
              and ${documents.id} = ${uuid(sql`entry.value ->> 1`)} and ${documents.homeIssueId} = ${uuid(sql`entry.value ->> 2`)}
            ${join} ${schema.issueDocuments} on ${metadataJoin}
            ${join} ${schema.issues} on ${issueJoin}`).pipe(
            Effect.map((rows) => {
              const cache = policy ? visibilityCache(policy) : undefined;
              for (const { projectId, approval } of requests) {
                cache?.set(targetKey(approval.target), false);
                currentDocuments.set(approvalKey(projectId, approval), undefined);
              }
              for (const { position, readable, current, ...document } of rows) {
                const { projectId, approval } = requests[position]!;
                cache?.set(targetKey(approval.target), Boolean(readable));
                if (current) currentDocuments.set(approvalKey(projectId, approval), document);
              }
            }),
          );
        },
      };
    },
  };
}
