import { Effect } from "effect";
import { type Member } from "../../identity";
import { cursorAfter, cursorAnchor } from "../../paging";
import { person } from "../../projects";
import { problem, problemTypes, typedProblem } from "../../problems";
import type { IssueEvidenceAdd, IssueEvidenceEdit } from "../../issue-evidence-model";
import { dateTime, isUuid } from "../../validation";
import type { ScopedIssue, ScopedUser } from "../issue-scope/contract";
import { readableIssue, recordIssueActivity } from "../issue-scope/policy";
import { pendingUploadCutoff } from "../uploads/query";
import type { ReservedFile } from "../media-writes/contract";
import { readIssueProjectForWriteWith } from "../project-access/policy";
import type {
  IssueEvidenceImageRow,
  IssueEvidenceReadStore,
  IssueEvidenceRow,
  IssueEvidenceSnapshot,
  IssueEvidenceStore,
} from "./contract";

/** The most screenshots one entry can hold, counting those still uploading. */
export const issueEvidenceImageMaximum = 12;

export type IssueEvidencePageQuery = {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
};

/** An evidence screenshot's bytes are served from its entry's own route, never an issue media route. */
export const issueEvidenceImageUrl = (
  row: Pick<IssueEvidenceImageRow, "id" | "issueId" | "evidenceId">,
) => `/api/v1/issues/${row.issueId}/evidence/${row.evidenceId}/images/${row.id}`;

export function issueEvidenceImageDto(row: IssueEvidenceImageRow, callerId: string) {
  return {
    id: row.id,
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    url: issueEvidenceImageUrl(row),
    ...(row.uploadedById === callerId && row.idempotencyKey !== null
      ? { idempotencyKey: row.idempotencyKey }
      : {}),
  };
}

function issueEvidenceDto(
  row: IssueEvidenceRow,
  images: readonly IssueEvidenceImageRow[],
  profiles: ReadonlyMap<string, ScopedUser>,
  canEdit: boolean,
  callerId: string,
) {
  return {
    id: row.id,
    issueId: row.issueId,
    title: row.title,
    note: row.note,
    media: images.map((image) => issueEvidenceImageDto(image, callerId)),
    mediaRevision: row.mediaRevision,
    pullRequestUrl: row.pullRequestUrl,
    commitSha: row.commitSha,
    createdBy: person(profiles.get(row.createdById))!,
    updatedBy: row.updatedById ? person(profiles.get(row.updatedById)) : null,
    relayedCrew: row.relayedCrew ?? null,
    source: row.source,
    createdAt: dateTime(row.createdAt),
    updatedAt: dateTime(row.updatedAt),
    version: row.version,
    canEdit,
  };
}

/** An agent changes only the entries it added; a person with write access may change any. */
const mayChange = (member: Member, row: IssueEvidenceRow) =>
  !member.agentRank || row.createdById === member.id;

/** Builds entry DTOs with their ready screenshots and the profiles of the people they name. */
export function issueEvidenceDtos(
  store: Pick<IssueEvidenceReadStore, "images" | "profiles">,
  member: Member,
  rows: readonly IssueEvidenceRow[],
  writable: boolean,
) {
  return Effect.gen(function* () {
    if (!rows.length) return [];
    const live = rows.filter((row) => row.removedAt === null).map((row) => row.id);
    const images = live.length ? yield* store.images(member.organisationId, live) : [];
    return yield* dtosWithImages(store, member, rows, images, writable);
  });
}

/** Builds entry DTOs from screenshots already read, such as a transition's snapshot. */
function dtosWithImages(
  store: Pick<IssueEvidenceReadStore, "profiles">,
  member: Member,
  rows: readonly IssueEvidenceRow[],
  images: readonly IssueEvidenceImageRow[],
  writable: boolean,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const byEntry = Map.groupBy(images, (image) => image.evidenceId);
    const ids = [
      ...new Set(
        rows
          .flatMap((row) => [row.createdById, row.updatedById])
          .filter((id): id is string => id != null),
      ),
    ];
    const profiles = new Map(
      (yield* store.profiles(organisationId, ids)).map((profile) => [profile.id, profile]),
    );
    return rows.map((row) =>
      issueEvidenceDto(
        row,
        row.removedAt === null ? (byEntry.get(row.id) ?? []) : [],
        profiles,
        writable && row.removedAt === null && mayChange(member, row),
        member.id,
      ),
    );
  });
}

/**
 * Whether the member may write to the issue's evidence at all: the write check, not failing, so
 * a reader sees `canEdit` false. A database failure still fails the read.
 */
export function mayWriteEvidenceInProject(
  store: Pick<IssueEvidenceReadStore, "requireProjectWrite">,
  member: Member,
  project: { readonly id: string; readonly initiativeId: string | null; archivedAt: Date | null },
) {
  if (project.archivedAt) return Effect.succeed(false);
  return store.requireProjectWrite(member, project).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => "status" in error,
      () => Effect.succeed(false),
    ),
  );
}

const missingIssue = () => typedProblem(404, problemTypes.issueNotFound, "Issue not found.");
const missingEntry = () => typedProblem(404, problemTypes.evidenceNotFound, "Evidence not found.");
const missingImage = () =>
  typedProblem(404, problemTypes.evidenceImageNotFound, "Evidence screenshot not found.");

const evidenceReadIssue = (store: IssueEvidenceReadStore, member: Member, reference: string) =>
  readableIssue(store, member, reference).pipe(
    Effect.mapError((error) =>
      "status" in error && error.status === 404 ? missingIssue() : error,
    ),
  );

/** Resolves the canonical issue and checks project write access under the organisation lock. */
function lockedEvidenceIssue(store: IssueEvidenceStore, member: Member, reference: string) {
  return Effect.gen(function* () {
    const found = yield* store.issueByReference(member.organisationId, reference);
    if (!found) return yield* Effect.fail(missingIssue());
    const issue = yield* store.lockIssue(member.organisationId, found);
    if (!issue) return yield* Effect.fail(missingIssue());
    const { project } = yield* readIssueProjectForWriteWith(store, member, issue).pipe(
      Effect.mapError((error) =>
        "status" in error && error.status === 404 ? missingIssue() : error,
      ),
    );
    return { issue, archived: Boolean(issue.archivedAt || project.archivedAt) };
  });
}

const archivedEvidence = () =>
  problem(409, "Unarchive the issue and project before changing evidence.");

function evidenceIssue(store: IssueEvidenceStore, member: Member, reference: string) {
  return Effect.gen(function* () {
    yield* store.lockIssues(member.organisationId);
    const { issue, archived } = yield* lockedEvidenceIssue(store, member, reference);
    if (archived) return yield* Effect.fail(archivedEvidence());
    return issue;
  });
}

function scopedEntry(
  store: IssueEvidenceReadStore,
  member: Member,
  issue: ScopedIssue,
  evidenceId: string,
) {
  return Effect.gen(function* () {
    const row = isUuid(evidenceId)
      ? yield* store.entry(member.organisationId, issue.id, evidenceId)
      : undefined;
    if (!row) return yield* Effect.fail(missingEntry());
    return row;
  });
}

function changeableEntry(
  store: IssueEvidenceStore,
  member: Member,
  issue: ScopedIssue,
  evidenceId: string,
) {
  return Effect.gen(function* () {
    const row = yield* scopedEntry(store, member, issue, evidenceId);
    if (row.removedAt) return yield* Effect.fail(missingEntry());
    if (!mayChange(member, row))
      return yield* Effect.fail(problem(403, "An agent may change only the evidence it added."));
    return row;
  });
}

/** The new value of a field an edit changes, or undefined to leave it as it is. */
const changedValue = <T>(wanted: T | undefined, current: T) =>
  wanted !== undefined && wanted !== current ? wanted : undefined;

function entryDto(store: IssueEvidenceReadStore, member: Member, row: IssueEvidenceRow) {
  return Effect.map(issueEvidenceDtos(store, member, [row], true), ([dto]) => dto!);
}

/** The entry DTO of a screenshot transition's snapshot, without reading its screenshots again. */
function snapshotDto(
  store: IssueEvidenceReadStore,
  member: Member,
  { entry, images }: IssueEvidenceSnapshot,
) {
  return Effect.map(dtosWithImages(store, member, [entry], images, true), ([dto]) => dto!);
}

export function listIssueEvidence(
  store: IssueEvidenceReadStore,
  member: Member,
  reference: string,
  query: IssueEvidencePageQuery,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const { issue, project } = yield* evidenceReadIssue(store, member, reference);
    const filter = { org: organisationId, issueEvidence: issue.id };
    const after = yield* cursorAnchor(filter, query.cursor);
    if (after !== undefined && !isUuid(after))
      return yield* Effect.fail(problem(400, "The cursor is invalid for these filters."));
    const limit = query.limit ?? 50;
    const rows = yield* store.entries(organisationId, issue.id, limit + 1, after);
    const items = rows.slice(0, limit);
    const writable =
      !issue.archivedAt && (yield* mayWriteEvidenceInProject(store, member, project));
    const last = items.at(-1);
    return {
      items: yield* issueEvidenceDtos(store, member, items, writable),
      nextCursor: rows.length > limit && last ? cursorAfter(filter, last.id) : null,
    };
  });
}

export function readIssueEvidenceEntry(
  store: IssueEvidenceReadStore,
  member: Member,
  reference: string,
  evidenceId: string,
) {
  return Effect.gen(function* () {
    const { issue, project } = yield* evidenceReadIssue(store, member, reference);
    const row = yield* scopedEntry(store, member, issue, evidenceId);
    if (row.removedAt) return yield* Effect.fail(missingEntry());
    const writable =
      !issue.archivedAt && (yield* mayWriteEvidenceInProject(store, member, project));
    const [dto] = yield* issueEvidenceDtos(store, member, [row], writable);
    return dto!;
  });
}

export function addIssueEvidence(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  input: IssueEvidenceAdd,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const { idempotencyKey } = input;
    yield* store.lockIssues(organisationId);
    // The requested issue is resolved and checked first, so a key is never replayed elsewhere.
    const { issue, archived } = yield* lockedEvidenceIssue(store, member, reference);
    const saved =
      idempotencyKey === undefined
        ? undefined
        : yield* store.replayEntry(organisationId, member.id, idempotencyKey);
    if (saved) {
      if (saved.issueId !== issue.id)
        return yield* Effect.fail(
          typedProblem(
            409,
            problemTypes.idempotencyKeyReused,
            "This idempotency key already added evidence to another issue. Use a new key.",
          ),
        );
      if (saved.removedAt)
        return yield* Effect.fail(
          typedProblem(
            410,
            problemTypes.evidenceRemoved,
            "The evidence this request added has since been removed.",
          ),
        );
      const [dto] = yield* issueEvidenceDtos(store, member, [saved], !archived);
      return dto!;
    }
    if (archived) return yield* Effect.fail(archivedEvidence());
    const row = yield* store.insert(organisationId, issue.id, {
      title: input.title,
      note: input.note ?? null,
      pullRequestUrl: input.pullRequestUrl ?? null,
      commitSha: input.commitSha ?? null,
      createdById: member.id,
      idempotencyKey,
      source: member.source ?? "rest",
      relayedCrew: member.relayedCrew ?? null,
    });
    if (!row) return yield* Effect.fail(problem(500, "The evidence could not be saved."));
    yield* recordIssueActivity(store, member, issue.id, "evidence.added", {
      evidenceId: row.id,
    });
    return yield* entryDto(store, member, row);
  });
}

export function editIssueEvidence(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  input: IssueEvidenceEdit,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const issue = yield* evidenceIssue(store, member, reference);
    const row = yield* changeableEntry(store, member, issue, evidenceId);
    if (input.version !== row.version)
      return yield* Effect.fail(problem(409, "The evidence version is stale.", row.version));
    const { title, note, pullRequestUrl, commitSha } = input;
    if ([title, note, pullRequestUrl, commitSha].every((value) => value === undefined))
      return yield* Effect.fail(problem(400, "Supply a field to change."));
    const changed = {
      title: changedValue(title, row.title),
      note: changedValue(note, row.note),
      pullRequestUrl: changedValue(pullRequestUrl, row.pullRequestUrl),
      commitSha: changedValue(commitSha, row.commitSha),
    };
    if (Object.values(changed).every((value) => value === undefined))
      return yield* entryDto(store, member, row);
    const updated = yield* store.update(organisationId, issue.id, row.id, {
      ...changed,
      version: row.version + 1,
      updatedById: member.id,
    });
    if (!updated) return yield* Effect.fail(missingEntry());
    yield* recordIssueActivity(store, member, issue.id, "evidence.edited", {
      evidenceId: row.id,
    });
    return yield* entryDto(store, member, updated);
  });
}

export function removeIssueEvidence(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  version: number,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const issue = yield* evidenceIssue(store, member, reference);
    const row = yield* changeableEntry(store, member, issue, evidenceId);
    if (version !== row.version)
      return yield* Effect.fail(problem(409, "The evidence version is stale.", row.version));
    const removed = yield* store.removeEntry(organisationId, issue.id, row.id, {
      version: row.version + 1,
      removedById: member.id,
    });
    if (!removed) return yield* Effect.fail(missingEntry());
    yield* recordIssueActivity(store, member, issue.id, "evidence.removed", {
      evidenceId: row.id,
    });
    return yield* snapshotDto(store, member, removed);
  });
}

/**
 * Registers a pending screenshot on a live entry the member may change, within the entry's limit.
 * The bytes are written after this transaction commits, and `publishIssueEvidenceImage` makes the
 * screenshot ready. A keyed retry is looked up first, for the caller on the entry, so a replay
 * answers the same whatever has happened to the entry since; only a fresh reservation needs a live
 * entry the caller may change.
 */
export function reserveIssueEvidenceImage(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  file: ReservedFile,
  idempotencyKey?: string,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    yield* store.lockIssues(organisationId);
    const { issue, archived } = yield* lockedEvidenceIssue(store, member, reference);
    if (idempotencyKey !== undefined) {
      const entry = yield* scopedEntry(store, member, issue, evidenceId);
      const saved = yield* store.replayImage(organisationId, entry.id, member.id, idempotencyKey);
      if (saved?.state === "pending") {
        if (saved.createdAt >= pendingUploadCutoff(new Date()))
          return yield* Effect.fail(
            typedProblem(
              409,
              problemTypes.uploadInProgress,
              "The screenshot is still uploading. Try again.",
            ),
          );
        yield* store.discardPendingImage(saved);
      } else if (saved?.state === "ready") {
        const published = yield* imageSnapshot(store, member, entry, saved);
        return { kind: "replay", published } as const;
      } else if (saved) {
        return yield* Effect.fail(
          typedProblem(
            410,
            problemTypes.evidenceRemoved,
            "The screenshot this request uploaded has since been removed.",
          ),
        );
      }
    }
    const row = yield* changeableEntry(store, member, issue, evidenceId);
    if (archived) return yield* Effect.fail(archivedEvidence());
    if ((yield* store.imageCount(organisationId, row.id)) >= issueEvidenceImageMaximum)
      return yield* Effect.fail(
        problem(
          409,
          `An evidence entry can have at most ${issueEvidenceImageMaximum} screenshots.`,
        ),
      );
    const pending = yield* store.insertPendingImage(organisationId, issue.id, {
      evidenceId: row.id,
      uploadedById: member.id,
      idempotencyKey,
      fileName: file.name,
      contentType: file.contentType,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
    });
    if (!pending)
      return yield* Effect.fail(problem(500, "The screenshot could not be registered."));
    return { kind: "reserved", row: pending } as const;
  });
}

/** A screenshot with its entry's media at a revision, as an upload and its replay answer. */
const uploadedImageDto = (
  member: Member,
  image: IssueEvidenceImageRow,
  { entry, images }: IssueEvidenceSnapshot,
) => ({
  ...issueEvidenceImageDto(image, member.id),
  mediaRevision: entry.mediaRevision,
  media: images.map((item) => issueEvidenceImageDto(item, member.id)),
});

function imageSnapshot(
  store: IssueEvidenceReadStore,
  member: Member,
  entry: IssueEvidenceRow,
  image: IssueEvidenceImageRow,
) {
  return Effect.map(store.images(member.organisationId, [entry.id]), (images) =>
    uploadedImageDto(member, image, { entry, images }),
  );
}

/**
 * Makes a reserved screenshot ready once its bytes are stored. The issue, the entry and the
 * member's right to change it are checked again in this transaction, so a screenshot cannot outlive
 * an archive or a removed entry.
 */
export function publishIssueEvidenceImage(
  store: IssueEvidenceStore,
  member: Member,
  pending: IssueEvidenceImageRow,
) {
  return Effect.gen(function* () {
    const issue = yield* evidenceIssue(store, member, pending.issueId!);
    const row = yield* changeableEntry(store, member, issue, pending.evidenceId!);
    const published = yield* store.publishImage(
      member.organisationId,
      issue.id,
      row.id,
      pending.id,
    );
    if (!published) return undefined;
    yield* recordIssueActivity(store, member, issue.id, "evidence.edited", {
      evidenceId: row.id,
      addedMediaId: published.image.id,
    });
    return uploadedImageDto(member, published.image, published);
  });
}

export function removeIssueEvidenceImage(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  mediaId: string,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const issue = yield* evidenceIssue(store, member, reference);
    const row = yield* changeableEntry(store, member, issue, evidenceId);
    const removed = isUuid(mediaId)
      ? yield* store.removeImage(organisationId, issue.id, row.id, mediaId)
      : undefined;
    if (!removed) return yield* Effect.fail(missingImage());
    yield* recordIssueActivity(store, member, issue.id, "evidence.edited", {
      evidenceId: row.id,
      removedMediaId: mediaId.toLowerCase(),
    });
    return yield* snapshotDto(store, member, removed);
  });
}

/** A ready screenshot of a live entry, on an issue the member can read, by its entry route. */
export function readIssueEvidenceImage(
  store: IssueEvidenceReadStore,
  member: Member,
  reference: string,
  evidenceId: string,
  mediaId: string,
) {
  return Effect.gen(function* () {
    const { issue } = yield* evidenceReadIssue(store, member, reference);
    const row = yield* scopedEntry(store, member, issue, evidenceId);
    if (row.removedAt) return yield* Effect.fail(missingEntry());
    const image = isUuid(mediaId)
      ? yield* store.servedImage(member.organisationId, issue.id, row.id, mediaId)
      : undefined;
    if (!image) return yield* Effect.fail(missingImage());
    return image;
  });
}
