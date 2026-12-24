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

const summaries = {
  "issue.attachmentAdded": "Issue attachment added.",
  "issue.attachmentRemoved": "Issue attachment removed.",
  "issue.attachmentRestored": "Issue attachment restored.",
  "issue.attachmentDeleted": "Issue attachment deleted.",
} as const;

/** Called under the organisation write lock before and after storing the blob. */
export function requireUploadIssue(ops: MediaWriteOps, member: Member, reference: string) {
  return Effect.gen(function* () {
    const { issue, project } = yield* writableIssue(ops, member, reference);
    if (issue.archivedAt || project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the issue and project before uploading files."),
      );
    return issue;
  });
}

export function issueMediaAudit(
  action: keyof typeof summaries,
  row: UploadRow,
  projectId: string,
  projectAttachmentId?: string,
) {
  return {
    action,
    entityType: "IssueAttachment",
    entityId: row.id,
    projectId,
    summary: summaries[action],
    changes: {
      issueId: row.issueId,
      kind: row.kind,
      ...(projectAttachmentId && { projectAttachmentId }),
    },
  };
}

/** An import must still belong to the issue's project on both sides of the blob write. */
function requireProjectFile(
  ops: MediaWriteOps,
  member: Member,
  projectId: string,
  id: string,
  sha256: string,
) {
  return Effect.gen(function* () {
    const source = yield* ops.lockUpload({
      organisationId: member.organisationId,
      id,
      kind: "project",
    });
    if (
      !source ||
      source.state !== "ready" ||
      source.projectId !== projectId ||
      source.sha256 !== sha256
    )
      return yield* Effect.fail(problem(404, "Project attachment not found."));
  });
}

export function reserveIssueMedia(
  ops: MediaWriteOps,
  member: Member,
  reference: string,
  kind: MediaKind,
  file: ReservedFile,
  reuseOriginal = false,
  projectAttachmentId?: string,
) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const issue = yield* requireUploadIssue(ops, member, reference);
    if (projectAttachmentId)
      yield* requireProjectFile(ops, member, issue.projectId, projectAttachmentId, file.sha256);
    const owner = { issueId: issue.id, projectId: null };
    return yield* insertReserved(ops, member, owner, kind, file, reuseOriginal);
  });
}

/** Registers the pending row of a file its owner's checks have already allowed. */
export function insertReserved(
  ops: MediaWriteOps,
  member: Member,
  owner: Pick<NewUpload, "issueId" | "projectId">,
  kind: NewUpload["kind"],
  file: ReservedFile,
  reuseOriginal: boolean,
) {
  return Effect.gen(function* () {
    const upload: NewUpload = {
      organisationId: member.organisationId,
      kind,
      uploadedById: member.id,
      relayedCrew: member.relayedCrew ?? null,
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
      if (existing?.state === "ready") return { kind: "replay", published: existing } as const;
    }
    const row = yield* ops.insertPending(upload);
    if (!row) return yield* Effect.fail(problem(500, "The file could not be registered."));
    return { kind: "reserved", row } as const;
  });
}

/**
 * Publishes a reserved issue file. The row's own issue is re-checked, so the upload cannot outlive
 * an archive or a loss of access.
 */
export function publishIssueMedia(
  ops: MediaWriteOps,
  member: Member,
  row: UploadRow,
  projectAttachmentId?: string,
) {
  return Effect.gen(function* () {
    yield* ops.lockIssues(member.organisationId);
    const issue = yield* requireUploadIssue(ops, member, row.issueId!);
    if (projectAttachmentId)
      yield* requireProjectFile(ops, member, issue.projectId, projectAttachmentId, row.sha256);
    const ready = yield* ops.markReady(row);
    if (ready)
      yield* ops.audit(
        member,
        issueMediaAudit("issue.attachmentAdded", ready, issue.projectId, projectAttachmentId),
      );
    return ready;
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
    const scope: UploadScope = { organisationId: member.organisationId, id, kind };
    const row = yield* ops.lockUpload(scope);
    if (!row || row.state === "pending")
      return yield* Effect.fail(problem(404, "Issue file not found."));
    const { issue, project } = yield* writableIssue(ops, member, row.issueId!);
    if (row.state === "deleted" || (recoverable && row.state === "removed")) return false;
    const projectArchived = project.archivedAt !== null;
    const removal = (yield* ops.removal({ ...issue, projectArchived }, [row.id]))(row.id);
    if (removal === "archived")
      return yield* Effect.fail(
        problem(
          409,
          projectArchived
            ? "Unarchive the project before deleting issue files."
            : "Unarchive the issue before deleting its files.",
        ),
      );
    if (removal === "linked")
      return yield* Effect.fail(
        problem(409, "The file is referenced by an issue, comment or document."),
      );
    yield* ops.setState(scope, recoverable ? "removed" : "deleted");
    const action = recoverable ? "issue.attachmentRemoved" : "issue.attachmentDeleted";
    yield* ops.audit(member, issueMediaAudit(action, row, issue.projectId));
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
    const { issue, project } = yield* writableIssue(ops, member, reference);
    const scope: UploadScope = {
      organisationId: member.organisationId,
      id,
      kind: "file",
      issueId: issue.id,
    };
    const row = yield* ops.lockUpload(scope);
    if (!row || (row.state !== "removed" && row.state !== "ready"))
      return yield* Effect.fail(problem(404, "Issue attachment not found."));
    if (row.state === "ready") return false;
    if (issue.archivedAt)
      return yield* Effect.fail(problem(409, "Unarchive the issue before restoring attachments."));
    if (project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the project before restoring issue files."),
      );
    yield* ops.setState(scope, "ready");
    yield* ops.audit(member, issueMediaAudit("issue.attachmentRestored", row, issue.projectId));
    return true;
  });
}
