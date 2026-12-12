import { Effect } from "effect";
import { type Member } from "../../identity";
import { cursorAfter, cursorAnchor } from "../../paging";
import { person } from "../../projects";
import { problem } from "../../problems";
import {
  issueEvidenceImageMaximum,
  type IssueEvidenceAdd,
  type IssueEvidenceEdit,
} from "../../issue-evidence-model";
import { dateTime, isUuid } from "../../validation";
import { issueActivityInput } from "../issue-activity/activity";
import type { ScopedUser } from "../issue-scope/contract";
import { readableIssue, recordIssueActivity, writableIssue } from "../issue-scope/policy";
import type { ReservedFile } from "../media-writes/contract";
import type {
  IssueEvidenceImageRow,
  IssueEvidenceReadStore,
  IssueEvidenceRow,
  IssueEvidenceStore,
} from "./contract";

export type EvidenceImageReservation = ReservedFile & { readonly id: string };
export type EvidenceImageBatch = {
  readonly issueId: string;
  readonly rows: readonly IssueEvidenceImageRow[];
};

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
export function issueEvidenceDtos(
  store: Pick<IssueEvidenceReadStore, "images" | "profiles">,
  member: Member,
  rows: readonly IssueEvidenceRow[],
  writable: boolean,
) {
  return Effect.gen(function* () {
    if (!rows.length) return [];
    const { organisationId } = member;
    const live = rows.filter((row) => row.removedAt === null).map((row) => row.id);
    const images = live.length ? yield* store.images(organisationId, live) : [];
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

/** The issue an evidence change applies to, under the write lock. */
const evidenceIssue = (store: IssueEvidenceStore, member: Member, reference: string) =>
  writableIssue(store, member, reference, "evidence");

/** A live entry the member may change, under the write lock. */
function changeableEntry(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  version?: number,
) {
  return Effect.gen(function* () {
    const issue = yield* evidenceIssue(store, member, reference);
    const row = isUuid(evidenceId)
      ? yield* store.entry(member.organisationId, issue.id, evidenceId)
      : undefined;
    if (!row || row.removedAt) return yield* Effect.fail(problem(404, "Evidence not found."));
    if (!mayChange(member, row))
      return yield* Effect.fail(problem(403, "An agent may change only the evidence it added."));
    if (version !== undefined && version !== row.version)
      return yield* Effect.fail(problem(409, "The evidence version is stale.", row.version));
    return row;
  });
}

/** The new value of a field an edit changes, or undefined to leave it as it is. */
const changedValue = <T>(wanted: T | undefined, current: T) =>
  wanted !== undefined && wanted !== current ? wanted : undefined;

function entryDto(store: IssueEvidenceReadStore, member: Member, row: IssueEvidenceRow) {
  return Effect.map(issueEvidenceDtos(store, member, [row], true), ([dto]) => dto!);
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
    const writable =
      !issue.archivedAt && (yield* mayWriteEvidenceInProject(store, member, project));
    const last = items.at(-1);
    return {
      items: yield* issueEvidenceDtos(store, member, items, writable),
      nextCursor: rows.length > limit && last ? cursorAfter(filter, last.id) : null,
    };
  });
}

export function addIssueEvidence(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  input: IssueEvidenceAdd,
  mediaIds: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const issue = yield* evidenceIssue(store, member, reference);
    yield* checkImageCapacity(mediaIds.length);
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
    yield* publishReservedImages(store, row, null, mediaIds);
    yield* recordIssueActivity(store, member, issue.id, "evidence.added", {
      evidenceId: row.id,
    });
    return yield* entryDto(store, member, row);
  });
}

export function removeIssueEvidence(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  version: number,
) {
  return Effect.flatMap(changeableEntry(store, member, reference, evidenceId, version), (row) =>
    withdrawIssueEvidence(store, member, row),
  );
}

function withdrawIssueEvidence(store: IssueEvidenceStore, member: Member, row: IssueEvidenceRow) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const removed = yield* store.markRemoved(organisationId, row.issueId, row.id, {
      version: row.version + 1,
      removedById: member.id,
    });
    if (!removed) return yield* Effect.fail(problem(404, "Evidence not found."));
    yield* store.deleteImages(organisationId, row.id);
    yield* recordIssueActivity(store, member, row.issueId, "evidence.removed", {
      evidenceId: row.id,
    });
    return yield* entryDto(store, member, removed);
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
    if (removals.some((id) => !ready.has(id)))
      return yield* Effect.fail(problem(404, "Evidence screenshot not found."));
    return { active: active.length - removals.length, ready: ready.size - removals.length };
  });
}

function reserveImages(
  store: IssueEvidenceStore,
  member: Member,
  issueId: string,
  evidenceId: string | null,
  files: readonly EvidenceImageReservation[],
) {
  return Effect.gen(function* () {
    const pending = yield* store.reserveImages(
      member.organisationId,
      issueId,
      evidenceId,
      files.map(({ id, name, contentType, sizeBytes, sha256 }) => ({
        id,
        fileName: name,
        contentType,
        sizeBytes,
        sha256,
        uploadedById: member.id,
      })),
    );
    if (pending.length !== files.length)
      return yield* Effect.fail(problem(500, "The screenshot could not be registered."));
    return { issueId, rows: pending } satisfies EvidenceImageBatch;
  });
}

/** A new entry's reservations belong to its issue until the entry and its media are published. */
export function reserveNewIssueEvidenceImages(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  files: readonly EvidenceImageReservation[],
) {
  return Effect.gen(function* () {
    const issue = yield* evidenceIssue(store, member, reference);
    yield* checkImageCapacity(files.length);
    return yield* reserveImages(store, member, issue.id, null, files);
  });
}

export function reserveIssueEvidenceImages(
  store: IssueEvidenceStore,
  member: Member,
  reference: string,
  evidenceId: string,
  files: readonly EvidenceImageReservation[],
  version?: number,
  removals: readonly string[] = [],
) {
  return Effect.gen(function* () {
    const row = yield* changeableEntry(store, member, reference, evidenceId, version);
    const { active } = yield* imageCountsAfterRemovals(store, row, removals);
    yield* checkImageCapacity(active + files.length);
    return yield* reserveImages(store, member, row.issueId, row.id, files);
  });
}

export function publishIssueEvidenceImage(
  store: IssueEvidenceStore,
  member: Member,
  issueId: string,
  evidenceId: string,
  mediaId: string,
) {
  return Effect.gen(function* () {
    const row = yield* changeableEntry(store, member, issueId, evidenceId);
    const [ready] = yield* publishReservedImages(store, row, row.id, [mediaId]);
    yield* recordEvidenceEdits(store, member, row, [mediaId], []);
    return issueEvidenceImageDto(ready!);
  });
}

function publishReservedImages(
  store: IssueEvidenceStore,
  row: IssueEvidenceRow,
  reservedFor: string | null,
  mediaIds: readonly string[],
) {
  return Effect.gen(function* () {
    if (!mediaIds.length) return [];
    const ready = yield* store.publishImages(
      row.organisationId,
      row.issueId,
      reservedFor,
      row.id,
      mediaIds,
    );
    if (ready.length !== mediaIds.length)
      return yield* Effect.fail(
        problem(409, "The pending upload changed before it could be saved."),
      );
    return ready;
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
    const row = yield* changeableEntry(store, member, reference, evidenceId);
    const removals = [mediaId.toLowerCase()];
    yield* imageCountsAfterRemovals(store, row, removals);
    yield* store.deleteImages(row.organisationId, row.id, removals);
    yield* recordEvidenceEdits(store, member, row, [], removals);
    return yield* entryDto(store, member, row);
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
    const row = yield* changeableEntry(store, member, reference, evidenceId, input.version);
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

    if (editsImages) {
      yield* publishReservedImages(store, row, row.id, additions);
      const { ready } = yield* imageCountsAfterRemovals(store, row, removals);
      yield* checkImageCapacity(ready);
    }
    if (removals.length) yield* store.deleteImages(row.organisationId, row.id, removals);
    const updated = yield* store.update(member.organisationId, row.issueId, row.id, {
      ...text,
      version: row.version + 1,
      updatedById: member.id,
    });
    if (!updated) return yield* Effect.fail(problem(404, "Evidence not found."));
    yield* recordEvidenceEdits(store, member, row, additions, removals, textChanged);
    return yield* entryDto(store, member, updated);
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
    const route = entry && (yield* readableIssue(store, member, entry.reference));
    const image = isUuid(mediaId)
      ? yield* store.servedImage(member.organisationId, mediaId)
      : undefined;
    if (
      !image?.issueId ||
      (entry &&
        (image.issueId !== route?.issue.id || image.evidenceId !== entry.evidenceId.toLowerCase()))
    )
      return yield* Effect.fail(problem(404, "Evidence screenshot not found."));
    if (!route) yield* readableIssue(store, member, image.issueId);
    return image;
  });
}
