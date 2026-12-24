import { Effect } from "effect";
import { type Member } from "../../identity";
import { cursorAfter, cursorAnchor } from "../../paging";
import { person } from "../../projects";
import { problem, problemTypes, staleMediaRevision, typedProblem } from "../../problems";
import {
  type SavePullRequestEvidence,
  type EvidencePreconditions,
  issueEvidenceImageMaximum,
  type IssueEvidenceAdd,
  type IssueEvidenceEdit,
} from "../../issue-evidence-model";
import { issueActivityInput } from "../issue-activity/activity";
import { dateTime, isUuid } from "../../validation";
import type { ScopedUser } from "../issue-scope/contract";
import { readableIssue, recordIssueActivity } from "../issue-scope/policy";
import { pendingUploadCutoff } from "../uploads/query";
import type { ReservedFile } from "../media-writes/contract";
import { readIssueProjectForWriteWith } from "../project-access/policy";
import type {
  IssueEvidenceImageChange,
  IssueEvidenceImageRow,
  IssueEvidenceReadStore,
  IssueEvidenceRow,
  IssueEvidenceSnapshot,
  IssueEvidenceStore,
} from "./contract";

export type EvidenceImageReservation = ReservedFile & {
  readonly id: string;
  readonly idempotencyKey?: string | undefined;
};
export type EvidenceImageBatch = {
  readonly issueId: string;
  readonly rows: readonly IssueEvidenceImageRow[];
  readonly retryId: string | null;
};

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
  issueId: string,
  evidenceId: string,
) {
  return Effect.gen(function* () {
    const row = isUuid(evidenceId)
      ? yield* store.entry(member.organisationId, issueId, evidenceId)
      : undefined;
    if (!row) return yield* Effect.fail(missingEntry());
    return row;
  });
}

function changeableEntry(
  store: IssueEvidenceStore,
  member: Member,
  issueId: string,
  evidenceId: string,
  preconditions: EvidencePreconditions = {},
) {
  return Effect.gen(function* () {
    const row = yield* scopedEntry(store, member, issueId, evidenceId);
    yield* requireLiveOwner(member, row);
    yield* checkEvidencePreconditions(row, preconditions);
    return row;
  });
}

function requireLiveOwner(member: Member, row: IssueEvidenceRow) {
  if (row.removedAt) return Effect.fail(missingEntry());
  if (!mayChange(member, row))
    return Effect.fail(problem(403, "An agent may change only the evidence it added."));
  return Effect.void;
}

const checkEvidenceVersion = (row: IssueEvidenceRow, version: number) =>
  version === row.version
    ? Effect.void
    : Effect.fail(problem(409, "The evidence version is stale.", row.version));

function checkMediaRevision(row: IssueEvidenceRow, expectedMediaRevision?: number) {
  return expectedMediaRevision === undefined || row.mediaRevision === expectedMediaRevision
    ? Effect.void
    : Effect.fail(staleMediaRevision(row.mediaRevision));
}

function checkEvidencePreconditions(
  row: IssueEvidenceRow,
  { version, expectedMediaRevision }: EvidencePreconditions,
) {
  return Effect.gen(function* () {
    if (version !== undefined) yield* checkEvidenceVersion(row, version);
    yield* checkMediaRevision(row, expectedMediaRevision);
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
    const row = yield* scopedEntry(store, member, issue.id, evidenceId);
    if (row.removedAt) return yield* Effect.fail(missingEntry());
    const writable =
      !issue.archivedAt && (yield* mayWriteEvidenceInProject(store, member, project));
    const [dto] = yield* issueEvidenceDtos(store, member, [row], writable);
    return dto!;
  });
}

/** Carries the saved entry back through the upload lifecycle when a keyed write replays. */
const evidenceWriteReplayed = (entry: ReturnType<typeof issueEvidenceDto>) => ({
  _tag: "EvidenceWriteReplayed" as const,
  entry,
});

const reusedAddKey = () =>
  typedProblem(
    409,
    problemTypes.idempotencyKeyReused,
    "This idempotency key already added evidence to another issue. Use a new key.",
  );

function evidenceAddTarget(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  idempotencyKey: string | undefined,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    yield* store.lockIssues(organisationId);
    // The requested issue is resolved and checked first, so a key is never replayed elsewhere.
    const { issue, archived } = yield* lockedEvidenceIssue(store, member, reference);
    const saved =
      idempotencyKey === undefined
        ? undefined
        : yield* store.replayEntry(organisationId, member.id, idempotencyKey);
    if (saved) {
      if (saved.issueId !== issue.id) return yield* Effect.fail(reusedAddKey());
      if (saved.removedAt)
        return yield* Effect.fail(
          typedProblem(
            410,
            problemTypes.evidenceRemoved,
            "The evidence this request added has since been removed.",
          ),
        );
      const [entry] = yield* issueEvidenceDtos(store, member, [saved], !archived);
      return { issueId: issue.id, replay: entry!, prior: undefined };
    }
    const prior =
      idempotencyKey === undefined
        ? undefined
        : yield* store.writeRetries.find(organisationId, member.id, idempotencyKey, null);
    if (prior && prior.issueId !== issue.id) return yield* Effect.fail(reusedAddKey());
    if (archived) return yield* Effect.fail(archivedEvidence());
    return { issueId: issue.id, replay: undefined, prior };
  });
}

export const replayIssueEvidenceAdd = (
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  key: string,
) => Effect.map(evidenceAddTarget(store, member, reference, key), ({ replay }) => replay);

export function addIssueEvidence(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  input: IssueEvidenceAdd,
  mediaIds: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const { idempotencyKey } = input;
    const { issueId, replay } = yield* evidenceAddTarget(store, member, reference, idempotencyKey);
    if (replay) {
      if (mediaIds.length) return yield* Effect.fail(evidenceWriteReplayed(replay));
      return replay;
    }
    yield* checkImageCapacity(mediaIds.length);
    const row = yield* store.insert(organisationId, issueId, {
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
    const published = yield* changeImages(store, row, { publish: { reservedFor: null, mediaIds } });
    yield* recordIssueActivity(store, member, issueId, "evidence.added", { evidenceId: row.id });
    return yield* snapshotDto(store, member, published);
  });
}

/** A stale preview cannot create a second entry or remove another edit's cards. */
export function savePullRequestEvidence(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  input: Omit<typeof SavePullRequestEvidence.Type, "relayedCrew">,
) {
  return Effect.gen(function* () {
    const issue = yield* evidenceIssue(store, member, reference);
    const { expectedActorId, expected, removeMediaIds, idempotencyKey, ...fields } = input;
    if (expectedActorId !== member.id)
      return yield* Effect.fail(problem(409, "The publishing account changed."));
    const rows = yield* store.entries(
      member.organisationId,
      issue.id,
      2,
      undefined,
      fields.pullRequestUrl,
    );
    if (!expected && !rows.length && !removeMediaIds.length) {
      // A retry key may belong to a withdrawn entry or one moved to a different PR.
      if (
        idempotencyKey &&
        (yield* replayIssueEvidenceAdd(store, member, issue.id, idempotencyKey))
      )
        return yield* Effect.fail(reusedAddKey());
      return yield* addIssueEvidence(
        store,
        member,
        issue.id,
        idempotencyKey ? { ...fields, idempotencyKey } : fields,
      );
    }
    if (!expected || rows.length !== 1 || rows[0]?.id !== expected.id)
      return yield* Effect.fail(problem(409, "The PR evidence changed. Preview it again."));
    return yield* updateIssueEvidence(
      store,
      member,
      issue.id,
      expected.id,
      { ...fields, version: expected.version, expectedMediaRevision: expected.mediaRevision },
      [],
      [...new Set(removeMediaIds.map((id) => id.toLowerCase()))],
    );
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
    const issue = yield* evidenceIssue(store, member, reference);
    const row = yield* changeableEntry(store, member, issue.id, evidenceId, { version });
    return yield* withdrawIssueEvidence(store, member, row);
  });
}

function withdrawIssueEvidence(store: IssueEvidenceStore, member: Member, row: IssueEvidenceRow) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const removed = yield* store.removeEntry(organisationId, row.issueId, row.id, {
      version: row.version + 1,
      removedById: member.id,
    });
    if (!removed) return yield* Effect.fail(missingEntry());
    yield* recordIssueActivity(store, member, row.issueId, "evidence.removed", {
      evidenceId: row.id,
    });
    return yield* snapshotDto(store, member, removed);
  });
}

function checkImageCapacity(count: number) {
  return count > issueEvidenceImageMaximum
    ? Effect.fail(
        problem(
          409,
          `An evidence entry can have at most ${issueEvidenceImageMaximum} screenshots.`,
        ),
      )
    : Effect.void;
}

/** One read validates every removal and counts all reservations and ready screenshots. */
function imageCountsAfterRemovals(
  store: IssueEvidenceStore,
  row: IssueEvidenceRow,
  removals: readonly string[],
) {
  return Effect.gen(function* () {
    const active = yield* store.activeImages(row.organisationId, row.id);
    const ready = new Set(active.filter(({ state }) => state === "ready").map(({ id }) => id));
    if (removals.some((id) => !ready.has(id))) return yield* Effect.fail(missingImage());
    return { active: active.length - removals.length, ready: ready.size - removals.length };
  });
}

function reserveImages(
  store: IssueEvidenceStore,
  member: Member,
  issueId: string,
  evidenceId: string | null,
  files: readonly EvidenceImageReservation[],
  batchKey?: string,
) {
  return Effect.gen(function* () {
    const pending = yield* store.reserveImages(
      member.organisationId,
      issueId,
      evidenceId,
      files.map(({ id, idempotencyKey, name, contentType, sizeBytes, sha256 }) => ({
        id,
        idempotencyKey,
        fileName: name,
        contentType,
        sizeBytes,
        sha256,
        uploadedById: member.id,
      })),
    );
    if (pending.length !== files.length)
      return yield* Effect.fail(problem(500, "The screenshot could not be registered."));
    const retryId = batchKey === undefined ? null : files[0]!.id;
    if (retryId !== null) {
      yield* store.writeRetries.reserve({
        id: retryId,
        organisationId: member.organisationId,
        issueId,
        actorId: member.id,
        key: batchKey!,
        targetId: evidenceId,
        mediaIds: files.map(({ id }) => id),
      });
    }
    return { issueId, rows: pending, retryId } satisfies EvidenceImageBatch;
  });
}

/** A new entry's reservations belong to its issue until the entry and its media are published. */
export function reserveNewIssueEvidenceImages(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  files: readonly EvidenceImageReservation[],
  key?: string,
) {
  return Effect.gen(function* () {
    const { issueId, replay, prior } = yield* evidenceAddTarget(store, member, reference, key);
    if (replay) return yield* Effect.fail(evidenceWriteReplayed(replay));
    if (prior) {
      if (yield* store.writeRetries.inProgress(member.organisationId, prior))
        return yield* Effect.fail(uploadInProgress());
      yield* store.writeRetries.discard(member.organisationId, prior);
    }
    yield* checkImageCapacity(files.length);
    return yield* reserveImages(store, member, issueId, null, files, key);
  });
}

export function reserveIssueEvidenceImages(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  files: readonly EvidenceImageReservation[],
  preconditions: EvidencePreconditions,
  removals: readonly string[],
  idempotencyKey?: string,
) {
  return Effect.gen(function* () {
    const { row, archived, replay } = yield* evidenceEditTarget(
      store,
      member,
      reference,
      evidenceId,
      idempotencyKey,
    );
    if (replay) {
      const entry = yield* replayedEntryDto(store, member, row, archived);
      return yield* Effect.fail(evidenceWriteReplayed(entry));
    }
    yield* checkEvidencePreconditions(row, preconditions);
    yield* reclaimExpiredEdits(store, row);
    const { active } = yield* imageCountsAfterRemovals(store, row, removals);
    yield* checkImageCapacity(active + files.length);
    return yield* reserveImages(store, member, row.issueId, row.id, files, idempotencyKey);
  });
}

function replayedEntryDto(
  store: IssueEvidenceReadStore,
  member: Member,
  row: IssueEvidenceRow,
  archived: boolean,
) {
  return Effect.map(issueEvidenceDtos(store, member, [row], !archived), ([entry]) => entry!);
}

export const replayIssueEvidenceEdit = (
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  key: string,
) =>
  Effect.flatMap(
    evidenceEditTarget(store, member, reference, evidenceId, key),
    ({ row, archived, replay }) =>
      replay ? replayedEntryDto(store, member, row, archived) : Effect.succeed(undefined),
  );

const uploadInProgress = () =>
  typedProblem(409, problemTypes.uploadInProgress, "The screenshot is still uploading. Try again.");

const evidenceScreenshotRemoved = () =>
  typedProblem(
    410,
    problemTypes.evidenceRemoved,
    "The screenshot this request uploaded has since been removed.",
  );

function imageWriteTarget(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  key?: string,
) {
  return Effect.gen(function* () {
    yield* store.lockIssues(member.organisationId);
    const { issue, archived } = yield* lockedEvidenceIssue(store, member, reference);
    if (archived && key === undefined) return yield* Effect.fail(archivedEvidence());
    const row = yield* scopedEntry(store, member, issue.id, evidenceId);
    return { row, archived };
  });
}

function evidenceEditTarget(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  key?: string,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const { row, archived } = yield* imageWriteTarget(store, member, reference, evidenceId, key);
    const prior =
      key === undefined
        ? undefined
        : yield* store.writeRetries.find(organisationId, member.id, key, row.id);
    if (prior?.resultId) {
      if (row.removedAt || !(yield* store.writeRetries.hasFirstImage(organisationId, prior)))
        return yield* Effect.fail(evidenceScreenshotRemoved());
      return { row, archived, replay: true };
    }
    if (prior && (yield* store.writeRetries.inProgress(organisationId, prior)))
      return yield* Effect.fail(uploadInProgress());
    yield* requireLiveOwner(member, row);
    if (archived) return yield* Effect.fail(archivedEvidence());
    return { row, archived, replay: false };
  });
}

function reclaimExpiredEdits(store: IssueEvidenceStore, row: IssueEvidenceRow) {
  return Effect.gen(function* () {
    const { organisationId, id } = row;
    for (const retry of yield* store.writeRetries.pendingEdits(organisationId, id)) {
      if (!(yield* store.writeRetries.inProgress(organisationId, retry)))
        yield* store.writeRetries.discard(organisationId, retry);
    }
  });
}

function evidenceImageTarget(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  idempotencyKey?: string,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const { row, archived } = yield* imageWriteTarget(
      store,
      member,
      reference,
      evidenceId,
      idempotencyKey,
    );
    const saved =
      idempotencyKey === undefined
        ? undefined
        : yield* store.replayImage(organisationId, row.id, member.id, idempotencyKey);
    if (saved?.state === "ready") return { row, archived, replay: saved, expired: undefined };
    if (saved && saved.state !== "pending") return yield* Effect.fail(evidenceScreenshotRemoved());
    if (saved) {
      const now = new Date();
      const inProgress = saved.writeLeaseUntil
        ? saved.writeLeaseUntil > now
        : saved.createdAt >= pendingUploadCutoff(now);
      if (inProgress) return yield* Effect.fail(uploadInProgress());
    }
    yield* requireLiveOwner(member, row);
    if (archived) return yield* Effect.fail(archivedEvidence());
    return { row, archived, replay: undefined, expired: saved };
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

export function reserveIssueEvidenceImage(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  file: ReservedFile,
  idempotencyKey?: string,
  { version, expectedMediaRevision }: EvidencePreconditions = {},
) {
  return Effect.gen(function* () {
    const { row, replay, expired } = yield* evidenceImageTarget(
      store,
      member,
      reference,
      evidenceId,
      idempotencyKey,
    );
    // A replay can match after its upload advanced the media revision. The text guard still applies.
    if (version !== undefined) yield* checkEvidenceVersion(row, version);
    if (replay) {
      const published = yield* imageSnapshot(store, member, row, replay);
      return { kind: "replay", published } as const;
    }
    yield* checkMediaRevision(row, expectedMediaRevision);
    if (expired) yield* store.discardPendingImage(expired);
    yield* reclaimExpiredEdits(store, row);
    const { active } = yield* imageCountsAfterRemovals(store, row, []);
    yield* checkImageCapacity(active + 1);
    const batch = yield* reserveImages(store, member, row.issueId, row.id, [
      { ...file, id: crypto.randomUUID(), idempotencyKey },
    ]);
    return { kind: "reserved", row: batch.rows[0]! } as const;
  });
}

export function publishIssueEvidenceImage(
  store: IssueEvidenceStore,
  member: Member,
  issueId: string,
  evidenceId: string,
  mediaId: string,
  preconditions: EvidencePreconditions,
) {
  return Effect.gen(function* () {
    const issue = yield* evidenceIssue(store, member, issueId);
    // Another writer may have changed the entry while this upload wrote its blob.
    const row = yield* changeableEntry(store, member, issue.id, evidenceId, preconditions);
    const published = yield* changeImages(store, row, {
      publish: { reservedFor: row.id, mediaIds: [mediaId] },
    });
    yield* recordEvidenceEdits(store, member, row, [mediaId], []);
    return uploadedImageDto(member, published.published[0]!, published);
  });
}

/**
 * Publishes and removes screenshots in one store transition, which also advances the media
 * revision. A reservation that is no longer pending fails the whole write.
 */
function changeImages(
  store: IssueEvidenceStore,
  row: IssueEvidenceRow,
  change: IssueEvidenceImageChange,
) {
  return Effect.gen(function* () {
    const snapshot = yield* store.changeImages(row.organisationId, row.issueId, row.id, change);
    if (snapshot.published.length !== (change.publish?.mediaIds.length ?? 0))
      return yield* Effect.fail(
        problem(409, "The pending upload changed before it could be saved."),
      );
    return snapshot;
  });
}

function recordEvidenceEdits(
  store: IssueEvidenceStore,
  member: Member,
  row: IssueEvidenceRow,
  additions: readonly string[],
  removals: readonly string[],
  textChanged = false,
) {
  const changes = [
    ...(textChanged ? [{ evidenceId: row.id }] : []),
    ...removals.map((removedMediaId) => ({ evidenceId: row.id, removedMediaId })),
    ...additions.map((addedMediaId) => ({ evidenceId: row.id, addedMediaId })),
  ];
  if (!changes.length) return Effect.void;
  return Effect.gen(function* () {
    yield* store.touchIssue(member.organisationId, row.issueId);
    for (const change of changes) {
      yield* store.recordActivity(
        issueActivityInput(member, row.issueId, "evidence.edited", change),
      );
    }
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
    const issue = yield* evidenceIssue(store, member, reference);
    const row = yield* changeableEntry(store, member, issue.id, evidenceId);
    const removals = [mediaId.toLowerCase()];
    yield* imageCountsAfterRemovals(store, row, removals);
    const removed = yield* changeImages(store, row, { remove: removals });
    yield* recordEvidenceEdits(store, member, row, [], removals);
    return yield* snapshotDto(store, member, removed);
  });
}

/** Applies an edit and any screenshot changes in the same transaction. */
export function updateIssueEvidence(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  input: IssueEvidenceEdit,
  additions: readonly string[] = [],
  removals: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const issue = yield* evidenceIssue(store, member, reference);
    const row = yield* changeableEntry(store, member, issue.id, evidenceId, input);
    const editsImages = additions.length > 0 || removals.length > 0;
    const text = {
      title: changedValue(input.title, row.title),
      note: changedValue(input.note, row.note),
      pullRequestUrl: changedValue(input.pullRequestUrl, row.pullRequestUrl),
      commitSha: changedValue(input.commitSha, row.commitSha),
    };
    const textChanged = Object.values(text).some((value) => value !== undefined);
    if (!editsImages && !textChanged) {
      if (
        [input.title, input.note, input.pullRequestUrl, input.commitSha].every(
          (value) => value === undefined,
        )
      )
        return yield* Effect.fail(problem(400, "Supply a field to change."));
      return yield* entryDto(store, member, row);
    }

    let images: IssueEvidenceSnapshot["images"] | undefined;
    if (editsImages) {
      const { ready } = yield* imageCountsAfterRemovals(store, row, removals);
      yield* checkImageCapacity(ready + additions.length);
      ({ images } = yield* changeImages(store, row, {
        publish: { reservedFor: row.id, mediaIds: additions },
        remove: removals,
      }));
    }
    const updated = yield* store.update(member.organisationId, row.issueId, row.id, {
      ...text,
      version: row.version + 1,
      updatedById: member.id,
    });
    if (!updated) return yield* Effect.fail(missingEntry());
    yield* recordEvidenceEdits(store, member, row, additions, removals, textChanged);
    return yield* images
      ? snapshotDto(store, member, { entry: updated, images })
      : entryDto(store, member, updated);
  });
}

/** A ready screenshot on a readable issue, scoped to the owning entry when named by the route. */
export function readIssueEvidenceImage(
  store: IssueEvidenceReadStore,
  member: Member,
  mediaId: string,
  entry?: { reference: string; evidenceId: string },
) {
  return Effect.gen(function* () {
    let owner: IssueEvidenceRow | undefined;
    if (entry) {
      const { issue } = yield* evidenceReadIssue(store, member, entry.reference);
      owner = yield* scopedEntry(store, member, issue.id, entry.evidenceId);
      if (owner.removedAt) return yield* Effect.fail(missingEntry());
    }
    const image = isUuid(mediaId)
      ? yield* store.servedImage(member.organisationId, mediaId)
      : undefined;
    if (
      !image?.issueId ||
      (owner && (image.issueId !== owner.issueId || image.evidenceId !== owner.id))
    )
      return yield* Effect.fail(missingImage());
    if (!owner)
      yield* readableIssue(store, member, image.issueId).pipe(
        Effect.mapError((error) =>
          "status" in error && error.status === 404 ? missingImage() : error,
        ),
      );
    return image;
  });
}
