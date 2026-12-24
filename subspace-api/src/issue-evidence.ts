import { Effect, Schema } from "effect";
import { Multipart } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { withCrew } from "./crew";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import { imageTypes, maxImageBytes, validContent } from "./file-validation";
import { CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import {
  SavePullRequestEvidence,
  AddIssueEvidence,
  EditIssueEvidence,
  type EvidencePreconditions,
  IssueEvidence,
  type IssueEvidenceAdd,
  type IssueEvidenceEdit,
  IssueEvidenceImageUpload,
  RemoveIssueEvidence,
} from "./issue-evidence-model";
import {
  chatUploadFile,
  type ChatUploadSource,
  readChatUploadSource,
  readBytes,
  storeReservedFile,
  uploadedBytes,
  type UploadedFile,
  viewableImage,
} from "./media";
import { mediaBody } from "./media-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem } from "./problems";
import { uploadWriteLease } from "./storage";
import { chatUploadStorePostgres } from "./stores/chat-uploads/postgres";
import { chatUploadStoreSqlite } from "./stores/chat-uploads/sqlite";
import { sqliteInitiativeAuthorisation } from "./stores/initiative-access/sqlite";
import { mediaReadStorePostgres } from "./stores/media-reads/postgres";
import { readableIssueSqlite } from "./stores/media-reads/sqlite";
import type { IssueEvidenceReadStore, IssueEvidenceStore } from "./stores/issue-evidence/contract";
import {
  savePullRequestEvidence,
  addIssueEvidence,
  type EvidenceImageBatch,
  type EvidenceImageReservation,
  type IssueEvidencePageQuery,
  listIssueEvidence,
  publishIssueEvidenceImage,
  readIssueEvidenceEntry,
  readIssueEvidenceImage,
  removeIssueEvidence,
  removeIssueEvidenceImage,
  replayIssueEvidenceAdd,
  replayIssueEvidenceEdit,
  reserveIssueEvidenceImage,
  reserveIssueEvidenceImages,
  reserveNewIssueEvidenceImages,
  updateIssueEvidence,
} from "./stores/issue-evidence/policy";
import {
  postgresIssueEvidenceReadStore,
  postgresIssueEvidenceStore,
} from "./stores/issue-evidence/postgres";
import {
  sqliteIssueEvidenceReadStore,
  sqliteIssueEvidenceStore,
} from "./stores/issue-evidence/sqlite";
import { uploadCleanupPostgres } from "./stores/upload-cleanup/postgres";
import { uploadCleanupSqlite } from "./stores/upload-cleanup/sqlite";
import { writeReservedUploads } from "./upload-write";
import { IdempotencyKey, isUuid, MediaRevision, pageOf, PageQuery, Ref, Uuid } from "./validation";

const readOnly = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

/**
 * Runs a read in one snapshot on the selected engine, so the access check and the rows it guards
 * see the same state even when the issue moves between them.
 */
export const readIssueEvidenceWith = <A, E>(
  read: (store: IssueEvidenceReadStore) => Effect.Effect<A, E>,
) =>
  onBackend({
    postgres: (db) => db.transaction((tx) => read(postgresIssueEvidenceReadStore(tx)), readOnly),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(db.transaction((tx) => read(sqliteIssueEvidenceReadStore(tx)))),
  });

type ReadChatSource = (
  member: Member,
  source: ChatUploadSource,
) => ReturnType<typeof readChatUploadSource>;

/** Runs a write in one transaction on the selected engine, with its issue activity. */
export const writeIssueEvidenceWith = <A, E>(
  write: (store: IssueEvidenceStore, readSource: ReadChatSource) => Effect.Effect<A, E>,
) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        write(postgresIssueEvidenceStore(tx), (member, source) =>
          readChatUploadSource(
            mediaReadStorePostgres(tx),
            chatUploadStorePostgres(tx),
            member,
            source,
          ),
        ),
      ),
    sqlite: (activity) =>
      activity.withIssueActivity((tx, append) =>
        write(sqliteIssueEvidenceStore(tx, append), (member, source) =>
          readChatUploadSource(
            {
              readableIssue: (member, ref) => readableIssueSqlite(tx, member, ref),
              scopedAccess: (member) =>
                sqliteInitiativeAuthorisation(tx)
                  .scoped(member)
                  .pipe(Effect.map((policy) => policy !== null)),
            },
            chatUploadStoreSqlite(tx),
            member,
            source,
          ),
        ),
      ),
  });

export const listEvidence = (member: Member, reference: string, query: IssueEvidencePageQuery) =>
  readIssueEvidenceWith((store) => listIssueEvidence(store, member, reference, query));

export const addEvidence = (member: Member, reference: string, input: IssueEvidenceAdd) =>
  writeIssueEvidenceWith((store) => addIssueEvidence(store, member, reference, input)).pipe(
    Effect.catchTag("EvidenceWriteReplayed", ({ entry }) => Effect.succeed(entry)),
  );

export const editEvidence = (
  member: Member,
  reference: string,
  evidenceId: string,
  input: IssueEvidenceEdit,
) =>
  writeIssueEvidenceWith((store) =>
    updateIssueEvidence(store, member, reference, evidenceId, input),
  );

export const removeEvidence = (
  member: Member,
  reference: string,
  evidenceId: string,
  version: number,
) =>
  writeIssueEvidenceWith((store) =>
    removeIssueEvidence(store, member, reference, evidenceId, version),
  );

export const removeEvidenceImage = (
  member: Member,
  reference: string,
  evidenceId: string,
  mediaId: string,
) =>
  writeIssueEvidenceWith((store) =>
    removeIssueEvidenceImage(store, member, reference, evidenceId, mediaId),
  );

const evidenceUploadCleanup = onBackend({
  postgres: (db) => Effect.succeed(uploadCleanupPostgres(db)),
  sqlite: ({ db }) => Effect.succeed(uploadCleanupSqlite(db)),
});

const checkImageMetadata = (contentType: string, sizeBytes: number) =>
  sizeBytes > maxImageBytes || !imageTypes.some((type) => type === contentType)
    ? Effect.fail(problem(400, "This file type or size is not supported."))
    : Effect.void;

const checkImageBytes = (file: { name: string; contentType: string }, bytes: Buffer) =>
  validContent(file.name, file.contentType, bytes)
    ? Effect.succeed(bytes)
    : Effect.fail(problem(400, "The file does not match its name and media type."));

const chatScreenshots = (member: Member, references: readonly string[]) =>
  Effect.forEach(references, (ref) =>
    Effect.gen(function* () {
      const { source, file, loadBytes } = yield* chatUploadFile(member, ref);
      yield* checkImageMetadata(file.contentType, file.sizeBytes);
      return {
        source,
        file,
        loadBytes: Effect.flatMap(loadBytes, (bytes) => checkImageBytes(file, bytes)),
      };
    }),
  );

type ScreenshotSource = Effect.Success<ReturnType<typeof chatScreenshots>>[number];

/** Owns the reservation and finishes publishing or releasing it even if the request disconnects. */
function saveEvidenceImages<A extends { id: string }, PublishError, ReserveError>(
  member: Member,
  sources: readonly ScreenshotSource[],
  reserve: (
    store: IssueEvidenceStore,
    files: readonly EvidenceImageReservation[],
  ) => Effect.Effect<EvidenceImageBatch, ReserveError>,
  publish: (
    store: IssueEvidenceStore,
    issueId: string,
    mediaIds: readonly string[],
  ) => Effect.Effect<A, PublishError>,
) {
  return Effect.gen(function* () {
    // A batch shares its creation time. Assign ascending IDs to preserve input order on both engines.
    const ids = sources.map(() => crypto.randomUUID()).sort();
    const byId = new Map<string, ScreenshotSource>(
      sources.map((source, index) => [ids[index]!, source]),
    );
    const files = [...byId].map(([id, { file }]) => ({ ...file, id }));
    const cleanup = yield* evidenceUploadCleanup;
    return yield* writeReservedUploads(
      writeIssueEvidenceWith((store) => reserve(store, files)).pipe(
        Effect.map(({ issueId, rows, retryId }) => ({
          kind: "reserved" as const,
          pending: rows.map((row) => ({
            row,
            loadBytes: byId.get(row.id)!.loadBytes,
            renewLease: writeIssueEvidenceWith((store) =>
              Effect.gen(function* () {
                yield* store.lockIssues(member.organisationId);
                const lease = uploadWriteLease();
                if (yield* store.renewImageLease(row, lease)) return lease;
                return yield* Effect.fail(
                  problem(409, "The pending upload changed before it could be saved."),
                );
              }),
            ),
          })),
          publish: writeIssueEvidenceWith((store, readSource) =>
            Effect.gen(function* () {
              yield* store.lockIssues(member.organisationId);
              for (const { source } of sources) yield* readSource(member, source);
              const result = yield* publish(
                store,
                issueId,
                rows.map(({ id }) => id),
              );
              if (retryId !== null)
                yield* store.writeRetries.complete(member.organisationId, retryId, result.id);
              return result;
            }),
          ),
        })),
      ),
      cleanup,
      { finishOnDisconnect: true },
    );
  });
}

export function addEvidenceFromUploads(
  member: Member,
  reference: string,
  input: IssueEvidenceAdd,
  uploads: readonly string[],
) {
  if (!uploads.length) return addEvidence(member, reference, input);
  const save = Effect.gen(function* () {
    const { idempotencyKey } = input;
    if (idempotencyKey !== undefined) {
      const replay = yield* writeIssueEvidenceWith((store) =>
        replayIssueEvidenceAdd(store, member, reference, idempotencyKey),
      );
      if (replay) return replay;
    }
    const sources = yield* chatScreenshots(member, uploads);
    return yield* saveEvidenceImages(
      member,
      sources,
      (store, files) =>
        reserveNewIssueEvidenceImages(store, member, reference, files, idempotencyKey),
      (store, issueId, mediaIds) => addIssueEvidence(store, member, issueId, input, mediaIds),
    );
  });
  return Effect.catchTag(save, "EvidenceWriteReplayed", ({ entry }) => Effect.succeed(entry));
}

export function editEvidenceFromUploads(
  member: Member,
  reference: string,
  evidenceId: string,
  input: IssueEvidenceEdit,
  addUploads: readonly string[],
  removeMediaIds: readonly string[],
  idempotencyKey?: string,
) {
  const removals = [...new Set(removeMediaIds.map((id) => id.toLowerCase()))];
  const publish = (store: IssueEvidenceStore, issueId: string, mediaIds: readonly string[]) =>
    updateIssueEvidence(store, member, issueId, evidenceId, input, mediaIds, removals);
  if (!addUploads.length) return writeIssueEvidenceWith((store) => publish(store, reference, []));
  const save = Effect.gen(function* () {
    if (idempotencyKey !== undefined) {
      const replay = yield* writeIssueEvidenceWith((store) =>
        replayIssueEvidenceEdit(store, member, reference, evidenceId, idempotencyKey),
      );
      if (replay) return replay;
    }
    const sources = yield* chatScreenshots(member, addUploads);
    return yield* saveEvidenceImages(
      member,
      sources,
      (store, files) =>
        reserveIssueEvidenceImages(
          store,
          member,
          reference,
          evidenceId,
          files,
          input,
          removals,
          idempotencyKey,
        ),
      publish,
    );
  });
  return Effect.catchTag(save, "EvidenceWriteReplayed", ({ entry }) => Effect.succeed(entry));
}

export const addEvidenceImage = (
  member: Member,
  reference: string,
  evidenceId: string,
  file: UploadedFile,
  idempotencyKey?: string,
  preconditions: EvidencePreconditions = {},
) =>
  Effect.gen(function* () {
    const bytes = yield* uploadedBytes(file, imageTypes, maxImageBytes);
    yield* checkImageMetadata(file.contentType, bytes.length);
    const cleanup = yield* evidenceUploadCleanup;
    return yield* storeReservedFile(
      {
        reserve: (reserved) =>
          writeIssueEvidenceWith((store) =>
            reserveIssueEvidenceImage(
              store,
              member,
              reference,
              evidenceId,
              reserved,
              idempotencyKey,
              preconditions,
            ),
          ),
        publish: (row) =>
          writeIssueEvidenceWith((store) =>
            publishIssueEvidenceImage(
              store,
              member,
              row.issueId!,
              row.evidenceId!,
              row.id,
              preconditions,
            ),
          ),
        cleanup,
      },
      file,
      bytes,
      { finishOnDisconnect: true },
    );
  });

export const evidenceImageBytes = (
  member: Member,
  reference: string,
  evidenceId: string,
  mediaId: string,
) =>
  Effect.flatMap(
    readIssueEvidenceWith((store) =>
      readIssueEvidenceImage(store, member, mediaId, { reference, evidenceId }),
    ),
    readBytes,
  );

export const viewEvidenceImage = (member: Member, mediaId: string) =>
  isUuid(mediaId)
    ? Effect.flatMap(
        readIssueEvidenceWith((store) => readIssueEvidenceImage(store, member, mediaId)),
        viewableImage,
      )
    : Effect.fail(problem(400, "Use an evidence media UUID."));

const params = { reference: Ref };
const entryParams = { ...params, evidenceId: Uuid };
const imageParams = { ...entryParams, mediaId: Uuid };
const DecimalField = Schema.String.check(Schema.isPattern(/^[0-9]+$/u)).pipe(
  Schema.decodeTo(Schema.NumberFromString),
);
const evidenceImageFile = Schema.Struct({
  file: Multipart.SingleFileSchema,
  expectedActorId: Schema.optionalKey(Uuid),
  idempotencyKey: Schema.optionalKey(IdempotencyKey),
  version: Schema.optionalKey(DecimalField.pipe(Schema.decodeTo(Version))),
  expectedMediaRevision: Schema.optionalKey(DecimalField.pipe(Schema.decodeTo(MediaRevision))),
}).pipe(HttpApiSchema.asMultipart({ maxParts: 5, maxFileSize: maxImageBytes }));

export const issueEvidenceGroup = HttpApiGroup.make("issueEvidence")
  .add(
    HttpApiEndpoint.get("listIssueEvidence", "/issues/:reference/evidence", {
      params,
      query: PageQuery,
      success: Schema.Struct({ ...pageOf(IssueEvidence).fields, guardedActorId: Uuid }),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("savePullRequestEvidence", "/issues/:reference/evidence/for-pr", {
      params,
      payload: SavePullRequestEvidence,
      success: IssueEvidence,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("addIssueEvidence", "/issues/:reference/evidence", {
      params,
      payload: AddIssueEvidence,
      success: IssueEvidence.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("getIssueEvidence", "/issues/:reference/evidence/:evidenceId", {
      params: entryParams,
      success: IssueEvidence,
      error: endpointErrors,
    }),
    HttpApiEndpoint.patch("editIssueEvidence", "/issues/:reference/evidence/:evidenceId", {
      params: entryParams,
      payload: EditIssueEvidence,
      success: IssueEvidence,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("removeIssueEvidence", "/issues/:reference/evidence/:evidenceId/remove", {
      params: entryParams,
      payload: RemoveIssueEvidence,
      success: IssueEvidence,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post(
      "uploadIssueEvidenceImage",
      "/issues/:reference/evidence/:evidenceId/images",
      {
        params: entryParams,
        payload: evidenceImageFile,
        success: IssueEvidenceImageUpload.pipe(HttpApiSchema.status(201)),
        error: endpointErrors,
      },
    ),
    HttpApiEndpoint.get(
      "issueEvidenceImageBytes",
      "/issues/:reference/evidence/:evidenceId/images/:mediaId",
      {
        params: imageParams,
        success: mediaBody,
        error: endpointErrors,
      },
    ),
    HttpApiEndpoint.post(
      "removeIssueEvidenceImage",
      "/issues/:reference/evidence/:evidenceId/images/:mediaId/remove",
      {
        params: imageParams,
        success: IssueEvidence,
        error: endpointErrors,
      },
    ),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

const withRelay = <A, E, R>(
  relayedCrew: { name: string; model: string } | null | undefined,
  use: (member: Member) => Effect.Effect<A, E, R>,
) => Effect.flatMap(CurrentMember, (member) => Effect.flatMap(withCrew(member, relayedCrew), use));

export const issueEvidenceHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof issueEvidenceGroup>,
) =>
  handlers
    .handle("listIssueEvidence", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          Effect.map(listEvidence(member, params.reference, query), (page) => ({
            ...page,
            guardedActorId: member.id,
          })),
        ),
      ),
    )
    .handle("savePullRequestEvidence", ({ params, payload: { relayedCrew, ...input } }) =>
      handleDb(
        withRelay(relayedCrew, (member) =>
          writeIssueEvidenceWith((store) =>
            savePullRequestEvidence(store, member, params.reference, input),
          ).pipe(Effect.catchTag("EvidenceWriteReplayed", ({ entry }) => Effect.succeed(entry))),
        ),
      ),
    )
    .handle("addIssueEvidence", ({ params, payload: { relayedCrew, ...input } }) =>
      handleDb(withRelay(relayedCrew, (member) => addEvidence(member, params.reference, input))),
    )
    .handle("getIssueEvidence", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          readIssueEvidenceWith((store) =>
            readIssueEvidenceEntry(store, member, params.reference, params.evidenceId),
          ),
        ),
      ),
    )
    .handle("editIssueEvidence", ({ params, payload: { relayedCrew, ...input } }) =>
      handleDb(
        withRelay(relayedCrew, (member) =>
          editEvidence(member, params.reference, params.evidenceId, input),
        ),
      ),
    )
    .handle("removeIssueEvidence", ({ params, payload }) =>
      handleDb(
        withRelay(payload.relayedCrew, (member) =>
          removeEvidence(member, params.reference, params.evidenceId, payload.version),
        ),
      ),
    )
    .handle(
      "uploadIssueEvidenceImage",
      ({ params, payload: { file, idempotencyKey, expectedActorId, ...preconditions } }) =>
        handleDb(
          Effect.flatMap(CurrentMember, (member) =>
            expectedActorId && expectedActorId !== member.id
              ? Effect.fail(problem(409, "The publishing account changed."))
              : addEvidenceImage(
                  member,
                  params.reference,
                  params.evidenceId,
                  file,
                  idempotencyKey,
                  preconditions,
                ),
          ),
        ),
    )
    .handle("issueEvidenceImageBytes", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          evidenceImageBytes(member, params.reference, params.evidenceId, params.mediaId),
        ),
      ),
    )
    .handle("removeIssueEvidenceImage", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          removeEvidenceImage(member, params.reference, params.evidenceId, params.mediaId),
        ),
      ),
    );
