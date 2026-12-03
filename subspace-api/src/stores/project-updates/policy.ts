import { Effect } from "effect";
import type { Member } from "../../identity";
import { markdownMentions, mentionStatuses, validatedMentionsWith } from "../../mentions";
import { byKey, page } from "../../paging";
import { problem } from "../../problems";
import { person } from "../../projects";
import { readProjectForWriteWith, readProjectWith } from "../project-access/policy";
import { dateTime, dateTimeOrNull } from "../../validation";
import type { ProjectUpdateReads, ProjectUpdateStore, UpdateHealth, UpdateRow } from "./contract";

export type ProjectUpdateListQuery = {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
  readonly includeContent?: boolean | undefined;
  readonly updateId?: string | undefined;
};

export type ProjectUpdateWrite =
  | { readonly create: { readonly body: string; readonly health: UpdateHealth } }
  | {
      readonly id: string;
      readonly edit: {
        readonly version: number;
        readonly body?: string | undefined;
        readonly health?: UpdateHealth | undefined;
      };
    }
  | { readonly id: string; readonly remove: number };

const updateKey = (row: UpdateRow) =>
  `${String(Number.MAX_SAFE_INTEGER - row.createdAt.valueOf()).padStart(16, "0")}:${row.id}`;

function newestFirst(store: ProjectUpdateReads, member: Member, projectId: string) {
  return Effect.map(store.updates(member.organisationId, projectId), (rows) =>
    [...rows].sort(byKey(({ row }) => updateKey(row))),
  );
}

/** Run inside the caller's write lock, so the project and its updates do not change under it. */
function writableProject(store: ProjectUpdateReads, member: Member, reference: string) {
  return Effect.gen(function* () {
    const { project, actor } = yield* readProjectForWriteWith(store, member, reference);
    if (project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the project before changing its planning records."),
      );
    return { project, actor };
  });
}

function updateDto(
  store: Pick<ProjectUpdateReads, "mentionPeople">,
  member: Member,
  row: UpdateRow,
  author: Member,
  previousHealth: UpdateHealth | null,
  includeContent: boolean,
) {
  return Effect.gen(function* () {
    const ids = includeContent ? markdownMentions(row.body).map(({ userId }) => userId) : [];
    const people = new Map(
      (yield* store.mentionPeople(member, ids)).map((entry) => [entry.id, entry]),
    );
    return {
      ...row,
      author: person(author)!,
      previousHealth,
      body: includeContent ? row.body : null,
      contentIncluded: includeContent,
      createdAt: dateTime(row.createdAt),
      updatedAt: dateTime(row.updatedAt),
      editedAt: dateTimeOrNull(row.editedAt),
      mentions: includeContent ? mentionStatuses(row.body, people) : [],
    };
  });
}

function planningAudit(
  store: Pick<ProjectUpdateStore, "audit">,
  member: Member,
  projectId: string,
  action: string,
  entityId: string,
) {
  return store.audit(member, {
    action,
    entityType: "ProjectUpdate",
    entityId,
    projectId,
    summary: "Changed a project planning record.",
    changes: {},
  });
}

export function listProjectUpdatesWith(
  store: ProjectUpdateReads,
  member: Member,
  reference: string,
  query: ProjectUpdateListQuery,
) {
  return Effect.gen(function* () {
    const { project } = yield* readProjectWith(store, member, reference);
    const rows = yield* newestFirst(store, member, project.id);
    const ordered = query.updateId ? rows.filter(({ row }) => row.id === query.updateId) : rows;
    const previous = new Map(
      rows.map(({ row }, index) => [row.id, rows[index + 1]?.row.health ?? null]),
    );
    const result = yield* page(
      ordered,
      { org: member.organisationId, projectUpdates: project.id, updateId: query.updateId },
      ({ row }) => updateKey(row),
      query.limit ?? 20,
      query.cursor,
    );
    return {
      ...result,
      items: yield* Effect.forEach(result.items, ({ row, author }) =>
        updateDto(
          store,
          member,
          row,
          author,
          previous.get(row.id) ?? null,
          query.includeContent !== false,
        ),
      ),
    };
  });
}

/** Run inside the caller's write lock; the update, project health and audit record commit together. */
export function changeProjectUpdateWith(
  store: ProjectUpdateStore,
  member: Member,
  reference: string,
  input: ProjectUpdateWrite,
) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const { project, actor } = yield* writableProject(store, member, reference);
    const rows = yield* newestFirst(store, member, project.id);
    const index = "id" in input ? rows.findIndex(({ row }) => row.id === input.id) : -1;
    const before = rows[index];
    if ("id" in input) {
      if (!before) return yield* Effect.fail(problem(404, "Project update not found."));
      if (
        before.author.id !== actor.id &&
        (actor.agentRank || (actor.role !== "admin" && project.leadId !== actor.id))
      )
        return yield* Effect.fail(
          problem(403, "Only the author, project lead or an administrator may change this update."),
        );
      const version = "remove" in input ? input.remove : input.edit.version;
      if (version !== before.row.version)
        return yield* Effect.fail(
          problem(409, "The project update version is stale.", before.row.version),
        );
    }
    if ("remove" in input) {
      yield* store.remove(org, project.id, input.id);
      if (!index) yield* store.setProjectHealth(org, project.id, rows[1]?.row.health ?? null);
      yield* planningAudit(store, member, project.id, "projectUpdateDeleted", input.id);
      return {
        update: yield* updateDto(store, member, before!.row, before!.author, null, true),
        outcome: "updated" as const,
        mentionOutcome: null,
      };
    }
    const fields = "create" in input ? input.create : input.edit;
    const text = fields.body?.trim() ?? before?.row.body;
    const health = fields.health ?? before?.row.health;
    const previousHealth = rows[index + 1]?.row.health ?? null;
    if (before && text === before.row.body && health === before.row.health)
      return {
        update: yield* updateDto(store, member, before.row, before.author, previousHealth, true),
        outcome: "unchanged" as const,
        mentionOutcome: null,
      };
    yield* validatedMentionsWith((ids) => store.mentionPeople(member, ids), text, before?.row.body);
    const row =
      "create" in input
        ? yield* store.insert(org, project.id, member.id, { body: text!, health: health! })
        : yield* store.save(org, project.id, input.id, {
            body: text!,
            health: health!,
            version: before!.row.version + 1,
          });
    if (!row) return yield* Effect.fail(problem(500, "The update could not be saved."));
    if (index <= 0) yield* store.setProjectHealth(org, project.id, row.health);
    yield* planningAudit(
      store,
      member,
      project.id,
      before ? "projectUpdateUpdated" : "projectUpdateCreated",
      row.id,
    );
    return {
      update: yield* updateDto(store, member, row, before?.author ?? member, previousHealth, true),
      outcome: before ? ("updated" as const) : ("created" as const),
      mentionOutcome: null,
    };
  });
}
