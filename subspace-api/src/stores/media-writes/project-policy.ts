import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import type { UploadRow } from "../media-reads/contract";
import type { MediaWriteOps, ReservedFile, UploadScope } from "./contract";
import { inNamedProject } from "../project-lookup/lookup";
import { insertReserved } from "./policy";

export const projectAttachmentNotFound = Effect.fail(problem(404, "Project attachment not found."));

/**
 * The project the member may write: readable under their initiative scope, and Contributor access
 * or more where a scope applies. Call it inside the caller's write transaction.
 */
function writableProject(ops: MediaWriteOps, member: Member, reference: string) {
  return Effect.gen(function* () {
    const project = yield* ops.readableProject(member, reference);
    if (!project) return yield* Effect.fail(problem(404, "Project not found."));
    yield* ops.requireProjectWrite(member, project);
    return project;
  });
}

const unarchiveProject = (action: string) =>
  Effect.fail(problem(409, `Unarchive the project before ${action} its files.`));

const projectFileSummaries = {
  "project.attachmentAdded": "Project attachment added.",
  "project.attachmentDeleted": "Project attachment deleted.",
} as const;

function projectFileAudit(action: keyof typeof projectFileSummaries, row: UploadRow) {
  return {
    action,
    entityType: "ProjectAttachment",
    entityId: row.id,
    projectId: row.projectId,
    summary: projectFileSummaries[action],
    changes: {
      fileName: row.fileName,
      contentType: row.contentType,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
    },
  };
}

export function reserveProjectMedia(
  ops: MediaWriteOps,
  member: Member,
  reference: string,
  file: ReservedFile,
  reuseOriginal: boolean,
) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const project = yield* writableProject(ops, member, reference);
    if (project.archivedAt) return yield* unarchiveProject("uploading");
    const owner = { issueId: null, projectId: project.id };
    return yield* insertReserved(ops, member, owner, "project", file, reuseOriginal);
  });
}

/** Publishes a reserved project file and audits it. The project is re-checked in the same transaction. */
export function publishProjectMedia(ops: MediaWriteOps, member: Member, row: UploadRow) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const project = yield* writableProject(ops, member, row.projectId!);
    if (project.archivedAt) return yield* unarchiveProject("uploading");
    const ready = yield* ops.markReady(row);
    if (ready) yield* ops.audit(member, projectFileAudit("project.attachmentAdded", ready));
    return ready;
  });
}

/**
 * Deletes a project's ready file, found by its ID and authorised by its own project. A named
 * project must own the file, and a project the member cannot read hides it. A file already
 * deleted gives false.
 */
export function removeProjectMedia(
  ops: MediaWriteOps,
  member: Member,
  id: string,
  reference?: string,
) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const scope: UploadScope = { organisationId: member.organisationId, id, kind: "project" };
    const row = yield* ops.lockUpload(scope);
    const project =
      row?.projectId && row.state !== "pending"
        ? yield* ops.readableProject(member, row.projectId)
        : undefined;
    if (!row || !project || !inNamedProject(project, reference))
      return yield* projectAttachmentNotFound;
    yield* ops.requireProjectWrite(member, project);
    if (member.agentRank && row.uploadedById !== member.id)
      return yield* Effect.fail(problem(403, "Agents may delete only their own project files."));
    if (row.state === "deleted") return false;
    if (project.archivedAt) return yield* unarchiveProject("deleting");
    yield* ops.setState(scope, "deleted");
    yield* ops.audit(member, projectFileAudit("project.attachmentDeleted", row));
    return true;
  });
}
