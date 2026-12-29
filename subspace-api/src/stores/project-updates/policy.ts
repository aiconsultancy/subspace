import { withCrew } from "../../crew";
import { Effect } from "effect";
import type { Member } from "../../identity";
import { markdownMentions, mentionStatuses, validatedMentionsWith } from "../../mentions";
import { encodeInboxCursor, readInboxCursor } from "../../paging";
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
  | {
      readonly create: Pick<Member, "relayedCrew"> & {
        readonly body: string;
        readonly health: UpdateHealth;
      };
    }
  | {
      readonly id: string;
      readonly edit: Pick<Member, "relayedCrew"> & {
        readonly version: number;
        readonly body?: string | undefined;
        readonly health?: UpdateHealth | undefined;
      };
    }
  | (Pick<Member, "relayedCrew"> & { readonly id: string; readonly remove: number });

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
    const scope = {
      org: member.organisationId,
      projectUpdates: project.id,
      updateId: query.updateId,
    };
    const after = yield* readInboxCursor(scope, query.cursor);
    const limit = query.limit ?? 20;
    const includeContent = query.includeContent !== false;
    if (query.updateId) {
      const [entry] = yield* store.updates(member.organisationId, project.id, {
        updateId: query.updateId,
        after,
        limit: 1,
      });
      if (!entry) return { items: [], nextCursor: null };
      const [older] = yield* store.updates(member.organisationId, project.id, {
        after: { createdAt: entry.row.createdAt, id: entry.row.id },
        limit: 1,
      });
      return {
        nextCursor: null,
        items: [
          yield* updateDto(
            store,
            member,
            entry.row,
            entry.author,
            older?.row.health ?? null,
            includeContent,
          ),
        ],
      };
    }
    const rows = yield* store.updates(member.organisationId, project.id, {
      after,
      limit: limit + 1,
    });
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    const nextCursor =
      last !== undefined && rows.length > limit
        ? encodeInboxCursor(scope, { createdAt: last.row.createdAt, id: last.row.id })
        : null;
    return {
      nextCursor,
      items: yield* Effect.forEach(pageRows, ({ row, author }, index) =>
        updateDto(store, member, row, author, rows[index + 1]?.row.health ?? null, includeContent),
      ),
    };
  });
}

/** Run inside the caller's write lock; the update, project health and audit record commit together. */
export function changeProjectUpdateWith(
  store: ProjectUpdateStore,
  caller: Member,
  reference: string,
  input: ProjectUpdateWrite,
) {
  return Effect.gen(function* () {
    const attribution = "create" in input ? input.create : "edit" in input ? input.edit : input;
    const member = yield* withCrew(caller, attribution.relayedCrew);
    const org = member.organisationId;
    const { project, actor } = yield* writableProject(store, member, reference);
    const before =
      "id" in input
        ? (yield* store.updates(org, project.id, { updateId: input.id, limit: 1 }))[0]
        : undefined;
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
    const [latest] = yield* store.updates(org, project.id, { limit: 1 });
    const isLatest = before ? latest?.row.id === before.row.id : true;
    const previousHealth = before
      ? ((yield* store.updates(org, project.id, {
          after: { createdAt: before.row.createdAt, id: before.row.id },
          limit: 1,
        }))[0]?.row.health ?? null)
      : (latest?.row.health ?? null);
    if ("remove" in input) {
      yield* store.remove(org, project.id, input.id);
      if (isLatest) yield* store.setProjectHealth(org, project.id, previousHealth);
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
    if (isLatest) yield* store.setProjectHealth(org, project.id, row.health);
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
