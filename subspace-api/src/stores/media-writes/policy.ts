import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import type { UploadRow } from "../media-reads/contract";
import type { MediaKind, MediaWriteOps, NewUpload, ReservedFile, UploadScope } from "./contract";

/** The issue the member may write, with its project. Call it inside the caller's write transaction. */
function writableIssue(ops: MediaWriteOps, member: Member, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* ops.readableIssue(member, reference);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    const found = yield* ops.projectByReference(member.organisationId, issue.projectId);
    if (!found) return yield* Effect.fail(problem(404, "Project not found."));
    yield* ops.requireProjectWrite(member, found.project);
    return { issue, project: found.project };
  });
}

export function reserveIssueMedia(
  ops: MediaWriteOps,
  member: Member,
  reference: string,
  kind: MediaKind,
  file: ReservedFile,
  reuseOriginal = false,
) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const { issue, project } = yield* writableIssue(ops, member, reference);
    if (issue.archivedAt || project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the issue and project before uploading files."),
      );
    const owner = { issueId: issue.id, projectId: null };
    return yield* insertReserved(ops, member, owner, kind, file, reuseOriginal);
  });
}

/** Registers the pending row of a file its owner's checks have already allowed. */
function insertReserved(
  ops: MediaWriteOps,
  member: Member,
  owner: Pick<NewUpload, "issueId" | "projectId">,
  kind: MediaKind,
  file: ReservedFile,
  reuseOriginal: boolean,
) {
  return Effect.gen(function* () {
    const upload: NewUpload = {
      organisationId: member.organisationId,
      kind,
      uploadedById: member.id,
      ...owner,
      fileName: file.name,
      contentType: file.contentType,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
    };
    if (reuseOriginal) {
      const existing = yield* ops.findOriginal(upload);
      if (existing?.state === "pending")
        return yield* Effect.fail(problem(409, "This attachment is already being saved."));
      if (existing) return existing;
    }
    const row = yield* ops.insertPending(upload);
    if (!row) return yield* Effect.fail(problem(500, "The file could not be registered."));
    return row;
  });
}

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

export function reserveProjectMedia(
  ops: MediaWriteOps,
  member: Member,
  reference: string,
  file: ReservedFile,
) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const project = yield* writableProject(ops, member, reference);
    if (project.archivedAt) return yield* unarchiveProject("uploading");
    const owner = { issueId: null, projectId: project.id };
    return yield* insertReserved(ops, member, owner, "file", file, false);
  });
}

/** Publishes a reserved project file and audits it. The project is re-checked in the same transaction. */
function publishProjectMedia(ops: MediaWriteOps, member: Member, row: UploadRow) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const project = yield* writableProject(ops, member, row.projectId!);
    if (project.archivedAt) return yield* unarchiveProject("uploading");
    const ready = yield* ops.markReady(row);
    if (ready) yield* ops.audit(member, projectFileAudit("project.attachmentAdded", ready));
    return ready;
  });
}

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

/** Deletes a project's ready file. A file already deleted gives false; any other file is not found. */
export function removeProjectMedia(
  ops: MediaWriteOps,
  member: Member,
  reference: string,
  id: string,
) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const project = yield* writableProject(ops, member, reference);
    const scope: UploadScope = {
      organisationId: member.organisationId,
      id,
      kind: "file",
      owner: "project",
      projectId: project.id,
    };
    const row = yield* ops.lockUpload(scope);
    if (row?.state === "deleted") return false;
    if (row?.state !== "ready")
      return yield* Effect.fail(problem(404, "Project attachment not found."));
    if (project.archivedAt) return yield* unarchiveProject("deleting");
    yield* ops.setState(scope, "deleted");
    yield* ops.audit(member, projectFileAudit("project.attachmentDeleted", row));
    return true;
  });
}

/**
 * Publishes a reserved file. The row's own issue or project is re-checked, so the upload cannot
 * outlive an archive or a loss of access.
 */
export function publishMedia(ops: MediaWriteOps, member: Member, row: UploadRow) {
  return row.projectId
    ? publishProjectMedia(ops, member, row)
    : publishIssueMedia(ops, member, row);
}

function publishIssueMedia(ops: MediaWriteOps, member: Member, row: UploadRow) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const { issue, project } = yield* writableIssue(ops, member, row.issueId!);
    if (issue.archivedAt || project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the issue and project before uploading files."),
      );
    return yield* ops.markReady(row);
  });
}

export function removeIssueMedia(
  ops: MediaWriteOps,
  member: Member,
  id: string,
  kind: MediaKind,
  recoverable: boolean,
) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const scope: UploadScope = { organisationId: member.organisationId, id, kind, owner: "issue" };
    const row = yield* ops.lockUpload(scope);
    if (!row || row.state === "pending")
      return yield* Effect.fail(problem(404, "Issue file not found."));
    const { issue } = yield* writableIssue(ops, member, row.issueId!);
    if (row.state === "deleted" || (recoverable && row.state === "removed")) return false;
    const removal = (yield* ops.removal(issue, [row.id]))(row.id);
    if (removal === "archived")
      return yield* Effect.fail(problem(409, "Unarchive the issue before deleting its files."));
    if (removal === "linked")
      return yield* Effect.fail(
        problem(409, "The file is referenced by an issue, comment or document."),
      );
    yield* ops.setState(scope, recoverable ? "removed" : "deleted");
    return true;
  });
}

export function restoreIssueMedia(
  ops: MediaWriteOps,
  member: Member,
  reference: string,
  id: string,
) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const { issue } = yield* writableIssue(ops, member, reference);
    const scope: UploadScope = {
      organisationId: member.organisationId,
      id,
      kind: "file",
      owner: "issue",
      issueId: issue.id,
    };
    const row = yield* ops.lockUpload(scope);
    if (!row || (row.state !== "removed" && row.state !== "ready"))
      return yield* Effect.fail(problem(404, "Issue attachment not found."));
    if (row.state === "ready") return false;
    if (issue.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the issue before restoring attachments."));
    yield* ops.setState(scope, "ready");
    return true;
  });
}
