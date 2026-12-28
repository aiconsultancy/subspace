import { Effect } from "effect";
import { documentFieldProblem } from "../../core-documents/fields";
import type { SaveDocument } from "../../core-documents/schemas";
import type { NewTemplate, TemplateQuery } from "../../core-documents/template-schemas";
import { isAdministrator, type Member } from "../../identity";
import { byKey, page } from "../../paging";
import { problem } from "../../problems";
import { dateTime, dateTimeOrNull } from "../../validation";
import { canManageProject, waitingForInitiative } from "../initiative-access/policy";
import { requestedType } from "./changes";
import type {
  DocumentHome,
  OwnedTemplate,
  ProjectDocumentEdits,
  ProjectDocumentReads,
  ProjectDocumentStore,
  TemplateProject,
  TemplateRow,
} from "./contract";
import { requireProjectManager } from "./rights";

const canManage = ({ actor, policy }: ProjectDocumentReads, project: TemplateProject | null) =>
  project ? canManageProject(project, policy, actor) : isAdministrator(actor);

const requireManager = (tx: ProjectDocumentEdits, projectId: string | null) => {
  if (projectId) return Effect.asVoid(requireProjectManager(tx, projectId));
  return isAdministrator(tx.actor)
    ? Effect.void
    : Effect.fail(problem(403, "Organisation templates require an organisation admin."));
};

function summary(
  reads: ProjectDocumentReads,
  { template, project }: OwnedTemplate<Omit<TemplateRow, "content">>,
) {
  const { id, projectId, title, typeId, version, updatedAt, archivedAt } = template;
  return {
    id,
    home: projectId ? { kind: "project" as const, projectId } : { kind: "organisation" as const },
    title,
    documentTypeId: typeId,
    version,
    updatedAt: dateTime(updatedAt),
    archivedAt: dateTimeOrNull(archivedAt),
    canManage: canManage(reads, project),
  };
}

/** Those who may manage a template also see it once it is archived. */
const find = (reads: ProjectDocumentReads, id: string) =>
  Effect.flatMap(reads.template(id.toLowerCase()), (row) =>
    row && (row.template.archivedAt === null || canManage(reads, row.project))
      ? Effect.succeed(row)
      : Effect.fail(problem(404, "Document template not found.")),
  );

const readTemplate = (reads: ProjectDocumentReads, id: string) =>
  Effect.map(find(reads, id), (row) => ({
    ...summary(reads, row),
    content: row.template.content,
  }));

export function listTemplatesWith(
  store: ProjectDocumentStore,
  member: Member,
  { homeKind, homeId, includeArchived = false, limit = 25, cursor }: typeof TemplateQuery.Type,
) {
  if ((homeKind === undefined) !== (homeId === undefined))
    return Effect.fail(documentFieldProblem("homeId"));
  return store.reads(member, (reads) =>
    Effect.gen(function* () {
      if (reads.policy?.waiting) return yield* Effect.fail(waitingForInitiative());
      const project =
        homeKind === "project" && homeId ? (yield* reads.project(homeId)).project : null;
      const rows = yield* reads.templates(homeKind && (project?.id ?? null));
      const items = rows
        .map((row) => summary(reads, row))
        .filter((row) => row.archivedAt === null || (includeArchived && row.canManage));
      const key = (row: (typeof items)[number]) => `${row.title.toLowerCase()}:${row.id}`;
      const scope = { org: member.organisationId, templates: homeKind, homeId, includeArchived };
      const list = yield* page(items.sort(byKey(key)), scope, key, limit, cursor);
      return { ...list, canManage: canManage(reads, project) };
    }),
  );
}

export const readTemplateWith = (store: ProjectDocumentStore, member: Member, id: string) =>
  store.reads(member, (reads) =>
    reads.policy?.waiting ? Effect.fail(waitingForInitiative()) : readTemplate(reads, id),
  );

/** The active template that a new document in this home copies. */
export const templateFor = (tx: ProjectDocumentEdits, id: string, home: DocumentHome) =>
  Effect.flatMap(tx.template(id.toLowerCase()), (row) => {
    const applies =
      row?.template.archivedAt === null && (!row.project || row.project.id === home.id);
    return applies ? Effect.succeed(row.template) : Effect.fail(documentFieldProblem("templateId"));
  });

export const createTemplateWith = (
  store: ProjectDocumentStore,
  member: Member,
  { home, title, content, documentTypeId }: typeof NewTemplate.Type,
) =>
  store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const projectId = home.kind === "project" ? home.projectId.toLowerCase() : null;
      yield* requireManager(tx, projectId);
      const typeId = yield* requestedType(tx, documentTypeId);
      const id = crypto.randomUUID();
      yield* tx.insertTemplate({ id, projectId, title, content, typeId });
      return yield* readTemplate(tx, id);
    }),
  );

export const editTemplateWith = (
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  { title, content, version, documentTypeId }: typeof SaveDocument.Type,
) =>
  store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const { template } = yield* find(tx, id);
      yield* requireManager(tx, template.projectId);
      if (template.version !== version)
        return yield* Effect.fail(
          problem(409, "The document template version is stale.", template.version),
        );
      if (template.archivedAt)
        return yield* Effect.fail(problem(409, "Unarchive the template before editing it."));
      const typeId = yield* requestedType(tx, documentTypeId, template.typeId);
      yield* tx.updateTemplate(template.id, { title, content, typeId, version: version + 1 });
      return yield* readTemplate(tx, id);
    }),
  );

export const archiveTemplateWith = (
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  archive: boolean,
) =>
  store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const { template } = yield* find(tx, id);
      yield* requireManager(tx, template.projectId);
      if (archive !== (template.archivedAt !== null))
        yield* tx.updateTemplate(template.id, {
          archivedAt: archive ? new Date() : null,
          version: template.version + 1,
        });
      return yield* readTemplate(tx, id);
    }),
  );
