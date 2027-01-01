import { and, eq, inArray, isNull, sql, type SQLWrapper } from "drizzle-orm";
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
type CurrentDocument = ApprovalDocument & {
  projectId: string;
  revision: number;
  active: boolean | number;
};

function currentApproval(
  row: CurrentDocument | undefined,
  projectId: string,
  { target, field }: Approval,
) {
  if (
    row?.active &&
    row.projectId === projectId.toLowerCase() &&
    row.revision === target.documentRevision &&
    (row.type === "design") === (field === "designApproval")
  ) {
    const { reference, type, documentTypeId } = row;
    return { reference, type, documentTypeId };
  }
  return undefined;
}

export type CachedApprovalReads = ApprovalReads & {
  readonly preloadTargets: (
    policy: InitiativePolicy | null,
    refs: readonly ApprovalTargetRef[],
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
  const metadataJoin = issueDocumentJoin(schema);
  const issueJoin = homeIssueJoin(schema);
  const { readableProjects } = readableIds(schema.projects, issues);
  return {
    type,
    metadataJoin,
    scope,
    issueId: homeIssueId(schema),
    reads(read: ReadRows, backend: "postgres" | "sqlite", member: Member) {
      const org = member.organisationId;
      const visible = (policy: InitiativePolicy) => {
        const projects = readableProjects(member, policy);
        return and(
          inArray(metadata.originalProjectId, projects),
          inArray(issues.projectId, projects),
        );
      };
      const joins = sql`join ${schema.issueDocuments} on ${metadataJoin}
        join ${schema.issues} on ${issueJoin}`;
      const from = sql`from ${schema.documents} ${joins}`;
      const columns = sql`${reference} as reference, ${type.type} as type, ${type.documentTypeId} as "documentTypeId",
        ${issues.projectId} as "projectId", ${documents.revisionNumber} as revision,
        (${isNull(documents.archivedAt)} and ${isNull(issues.archivedAt)}) as active`;
      const readable = new WeakMap<InitiativePolicy, Map<string, boolean>>();
      const currentDocuments = new Map<string, CurrentDocument | undefined>();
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
          const key = targetKey(approval.target);
          if (currentDocuments.has(key))
            return Effect.succeed(currentApproval(currentDocuments.get(key), projectId, approval));
          return read<CurrentDocument>(
            sql`select ${columns} ${from} where ${scope(org, approval.target)}`,
          ).pipe(Effect.map(([row]) => currentApproval(row, projectId, approval)));
        },
        preloadTargets: (policy: InitiativePolicy | null, refs: readonly ApprovalTargetRef[]) => {
          if (!refs.length) return Effect.void;
          const ids = JSON.stringify([...new Set(refs.map((ref) => ref.documentId.toLowerCase()))]);
          // Start from the requested IDs so SQLite does not scan the organisation's documents.
          const entries =
            backend === "postgres"
              ? sql`jsonb_array_elements_text(${ids}::jsonb) as entry(value) join ${schema.documents}
                on ${documents.id} = cast(entry.value as uuid)`
              : sql`json_each(${ids}) as entry cross join ${schema.documents}
                on ${documents.id} = entry.value`;
          return read<
            CurrentDocument & ApprovalTargetRef & { readable: boolean | number | null }
          >(sql`
            select ${columns}, ${documents.id} as "documentId", ${documents.homeIssueId} as "issueId",
              ${policy ? visible(policy) : sql`true`} as readable
            from ${entries} ${joins}
            where ${documents.organisationId} = ${org}`).pipe(
            Effect.map((rows) => {
              const found = new Map(rows.map((row) => [targetKey(row), row]));
              const cache = policy ? visibilityCache(policy) : undefined;
              for (const ref of refs) {
                const key = targetKey(ref);
                const row = found.get(key);
                cache?.set(key, Boolean(row?.readable));
                currentDocuments.set(key, row);
              }
            }),
          );
        },
      };
    },
  };
}
