import { Effect } from "effect";
import { type Member } from "../../identity";
import { cursorAfter, cursorAnchor } from "../../paging";
import { person } from "../../projects";
import { problem } from "../../problems";
import type { IssueEvidenceAdd, IssueEvidenceEdit } from "../../issue-evidence-model";
import { dateTime, isUuid } from "../../validation";
import type { ScopedIssue, ScopedUser } from "../issue-scope/contract";
import { readableIssue, recordIssueActivity, writableIssue } from "../issue-scope/policy";
import type { ReservedFile } from "../media-writes/contract";
import type {
  IssueEvidenceImageRow,
  IssueEvidenceReadStore,
  IssueEvidenceRow,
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

export function issueEvidenceImageDto(row: IssueEvidenceImageRow) {
  return {
    id: row.id,
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    url: issueEvidenceImageUrl(row),
  };
}

function issueEvidenceDto(
  row: IssueEvidenceRow,
  images: readonly IssueEvidenceImageRow[],
  profiles: ReadonlyMap<string, ScopedUser>,
  canEdit: boolean,
) {
  return {
    id: row.id,
    issueId: row.issueId,
    title: row.title,
    note: row.note,
    media: images.map(issueEvidenceImageDto),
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
function issueEvidenceDtos(
  store: Pick<IssueEvidenceReadStore, "images" | "profiles">,
  member: Member,
  issueId: string,
  rows: readonly IssueEvidenceRow[],
  writable: boolean,
) {
  return Effect.gen(function* () {
    if (!rows.length) return [];
    const { organisationId } = member;
    const live = rows.filter((row) => row.removedAt === null).map((row) => row.id);
    const images = live.length ? yield* store.images(organisationId, issueId, live) : [];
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
      ),
    );
  });
}

/**
 * Whether the member may write to the issue's evidence at all: the write check, not failing, so
 * a reader sees `canEdit` false. A database failure still fails the read.
 */
function writableFor(
  store: IssueEvidenceReadStore,
  member: Member,
  issue: ScopedIssue,
  project: { readonly id: string; readonly initiativeId: string | null; archivedAt: Date | null },
) {
  if (issue.archivedAt || project.archivedAt) return Effect.succeed(false);
  return store.requireProjectWrite(member, project).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => "status" in error,
      () => Effect.succeed(false),
    ),
  );
}

/** The issue an evidence change applies to, under the write lock. */
const evidenceIssue = (store: IssueEvidenceStore, member: Member, reference: string) =>
  writableIssue(store, member, reference, "evidence");

/** A live entry the member may change, under the write lock. */
function changeableEntry(
  store: IssueEvidenceStore,
  member: Member,
  issue: ScopedIssue,
  evidenceId: string,
) {
  return Effect.gen(function* () {
    const row = isUuid(evidenceId)
      ? yield* store.entry(member.organisationId, issue.id, evidenceId)
      : undefined;
    if (!row || row.removedAt) return yield* Effect.fail(problem(404, "Evidence not found."));
    if (!mayChange(member, row))
      return yield* Effect.fail(problem(403, "An agent may change only the evidence it added."));
    return row;
  });
}

/** The new value of a field an edit changes, or undefined to leave it as it is. */
const changedValue = <T>(wanted: T | undefined, current: T) =>
  wanted !== undefined && wanted !== current ? wanted : undefined;

function entryDto(
  store: IssueEvidenceReadStore,
  member: Member,
  issueId: string,
  row: IssueEvidenceRow,
) {
  return Effect.map(issueEvidenceDtos(store, member, issueId, [row], true), ([dto]) => dto!);
}

export function listIssueEvidence(
  store: IssueEvidenceReadStore,
  member: Member,
  reference: string,
  query: IssueEvidencePageQuery,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const { issue, project } = yield* readableIssue(store, member, reference);
    const filter = { org: organisationId, issueEvidence: issue.id };
    const after = yield* cursorAnchor(filter, query.cursor);
    if (after !== undefined && !isUuid(after))
      return yield* Effect.fail(problem(400, "The cursor is invalid for these filters."));
    const limit = query.limit ?? 50;
    const rows = yield* store.entries(organisationId, issue.id, limit + 1, after);
    const items = rows.slice(0, limit);
    const writable = yield* writableFor(store, member, issue, project);
    const last = items.at(-1);
    return {
      items: yield* issueEvidenceDtos(store, member, issue.id, items, writable),
      nextCursor: rows.length > limit && last ? cursorAfter(filter, last.id) : null,
    };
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
    const issue = yield* evidenceIssue(store, member, reference);
    const row = yield* store.insert(organisationId, issue.id, {
      title: input.title,
      note: input.note ?? null,
      pullRequestUrl: input.pullRequestUrl ?? null,
      commitSha: input.commitSha ?? null,
      createdById: member.id,
      source: member.source ?? "rest",
      relayedCrew: member.relayedCrew ?? null,
    });
    if (!row) return yield* Effect.fail(problem(500, "The evidence could not be saved."));
    yield* recordIssueActivity(store, member, issue.id, "evidence.added", {
      evidenceId: row.id,
    });
    return yield* entryDto(store, member, issue.id, row);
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
      return yield* entryDto(store, member, issue.id, row);
    const updated = yield* store.update(organisationId, issue.id, row.id, {
      ...changed,
      version: row.version + 1,
      updatedById: member.id,
    });
    if (!updated) return yield* Effect.fail(problem(404, "Evidence not found."));
    yield* recordIssueActivity(store, member, issue.id, "evidence.edited", {
      evidenceId: row.id,
    });
    return yield* entryDto(store, member, issue.id, updated);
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
    const removed = yield* store.markRemoved(organisationId, issue.id, row.id, {
      version: row.version + 1,
      removedById: member.id,
    });
    if (!removed) return yield* Effect.fail(problem(404, "Evidence not found."));
    yield* store.deleteImages(organisationId, row.id);
    yield* recordIssueActivity(store, member, issue.id, "evidence.removed", {
      evidenceId: row.id,
    });
    return yield* entryDto(store, member, issue.id, removed);
  });
}

/**
 * Registers a pending screenshot on a live entry the member may change, within the entry's limit.
 * The bytes are written after this transaction commits, and `publishIssueEvidenceImage` makes the
 * screenshot ready.
 */
export function reserveIssueEvidenceImage(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  file: ReservedFile,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const issue = yield* evidenceIssue(store, member, reference);
    const row = yield* changeableEntry(store, member, issue, evidenceId);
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
      fileName: file.name,
      contentType: file.contentType,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
    });
    if (!pending)
      return yield* Effect.fail(problem(500, "The screenshot could not be registered."));
    return pending;
  });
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
    const ready = yield* store.markImageReady(member.organisationId, pending.id);
    if (!ready) return undefined;
    yield* recordIssueActivity(store, member, issue.id, "evidence.edited", {
      evidenceId: row.id,
      addedMediaId: ready.id,
    });
    return ready;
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
    const image = isUuid(mediaId) ? yield* store.image(organisationId, row.id, mediaId) : undefined;
    if (!image || image.state !== "ready")
      return yield* Effect.fail(problem(404, "Evidence screenshot not found."));
    yield* store.deleteImages(organisationId, row.id, image.id);
    yield* recordIssueActivity(store, member, issue.id, "evidence.edited", {
      evidenceId: row.id,
      removedMediaId: image.id,
    });
    return yield* entryDto(store, member, issue.id, row);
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
    const { issue } = yield* readableIssue(store, member, reference);
    const image =
      isUuid(evidenceId) && isUuid(mediaId)
        ? yield* store.servedImage(member.organisationId, issue.id, evidenceId, mediaId)
        : undefined;
    if (!image) return yield* Effect.fail(problem(404, "Evidence screenshot not found."));
    return image;
  });
}
