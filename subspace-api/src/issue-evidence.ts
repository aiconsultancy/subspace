import { Effect, Schema } from "effect";
import { Multipart } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { withCrew } from "./crew";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import { imageTypes } from "./file-validation";
import { CurrentMember, type Member } from "./identity";
import {
  AddIssueEvidence,
  EditIssueEvidence,
  IssueEvidence,
  type IssueEvidenceAdd,
  type IssueEvidenceEdit,
  IssueEvidenceImageUpload,
  RemoveIssueEvidence,
} from "./issue-evidence-model";
import {
  maxImageBytes,
  readBytes,
  storeReservedFile,
  uploadedBytes,
  type UploadedFile,
} from "./media";
import { mediaBody } from "./media-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import type { IssueEvidenceReadStore, IssueEvidenceStore } from "./stores/issue-evidence/contract";
import {
  addIssueEvidence,
  editIssueEvidence,
  type IssueEvidencePageQuery,
  listIssueEvidence,
  publishIssueEvidenceImage,
  readIssueEvidenceEntry,
  readIssueEvidenceImage,
  removeIssueEvidence,
  removeIssueEvidenceImage,
  reserveIssueEvidenceImage,
} from "./stores/issue-evidence/policy";
import {
  postgresIssueEvidenceReadStore,
  postgresIssueEvidenceStore,
} from "./stores/issue-evidence/postgres";
import {
  sqliteIssueEvidenceReadStore,
  sqliteIssueEvidenceStore,
} from "./stores/issue-evidence/sqlite";
import { mediaWriteStorePostgres } from "./stores/media-writes/postgres";
import { mediaWriteStoreSqlite } from "./stores/media-writes/sqlite";
import { IdempotencyKey, pageOf, PageQuery, Ref, Uuid } from "./validation";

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

/** Runs a write in one transaction on the selected engine, with its issue activity. */
export const writeIssueEvidenceWith = <A, E>(
  write: (store: IssueEvidenceStore) => Effect.Effect<A, E>,
) =>
  onBackend({
    postgres: (db) => db.transaction((tx) => write(postgresIssueEvidenceStore(tx))),
    sqlite: (activity) =>
      activity.withIssueActivity((tx, append) => write(sqliteIssueEvidenceStore(tx, append))),
  });

export const listEvidence = (member: Member, reference: string, query: IssueEvidencePageQuery) =>
  readIssueEvidenceWith((store) => listIssueEvidence(store, member, reference, query));

export const addEvidence = (member: Member, reference: string, input: IssueEvidenceAdd) =>
  writeIssueEvidenceWith((store) => addIssueEvidence(store, member, reference, input));

export const editEvidence = (
  member: Member,
  reference: string,
  evidenceId: string,
  input: IssueEvidenceEdit,
) =>
  writeIssueEvidenceWith((store) => editIssueEvidence(store, member, reference, evidenceId, input));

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

/** The upload state read and pending discard every stored file uses, on the selected engine. */
const fileUploads = onBackend({
  postgres: (db) => Effect.succeed(mediaWriteStorePostgres(db)),
  sqlite: ({ db }) => Effect.succeed(mediaWriteStoreSqlite(db)),
});

/**
 * Stores a checked screenshot on an entry: the reservation, the blob write outside any
 * transaction, then publication with its activity. The save runs to its end, and a failure
 * discards the pending screenshot, so it never holds one of the entry's places.
 */
export const storeEvidenceImage = (
  member: Member,
  reference: string,
  evidenceId: string,
  file: { name: string; contentType: string },
  bytes: Buffer,
  idempotencyKey?: string,
) =>
  Effect.flatMap(fileUploads, (uploads) =>
    storeReservedFile(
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
            ),
          ),
        publish: (row) =>
          writeIssueEvidenceWith((store) => publishIssueEvidenceImage(store, member, row)),
        stateOf: uploads.stateOf,
        discardPending: uploads.discardPending,
      },
      file,
      bytes,
      { settle: true },
    ),
  );

export const addEvidenceImage = (
  member: Member,
  reference: string,
  evidenceId: string,
  file: UploadedFile,
  idempotencyKey?: string,
) =>
  Effect.flatMap(uploadedBytes(file, imageTypes, maxImageBytes), (bytes) =>
    storeEvidenceImage(member, reference, evidenceId, file, bytes, idempotencyKey),
  );

export const evidenceImageBytes = (
  member: Member,
  reference: string,
  evidenceId: string,
  mediaId: string,
) =>
  Effect.flatMap(
    readIssueEvidenceWith((store) =>
      readIssueEvidenceImage(store, member, reference, evidenceId, mediaId),
    ),
    readBytes,
  );

const params = { reference: Ref };
const entryParams = { ...params, evidenceId: Uuid };
const imageParams = { ...entryParams, mediaId: Uuid };
const evidenceImageFile = Schema.Struct({
  file: Multipart.SingleFileSchema,
  idempotencyKey: Schema.optionalKey(IdempotencyKey),
}).pipe(HttpApiSchema.asMultipart({ maxParts: 2, maxFileSize: maxImageBytes }));

export const issueEvidenceGroup = HttpApiGroup.make("issueEvidence")
  .add(
    HttpApiEndpoint.get("listIssueEvidence", "/issues/:reference/evidence", {
      params,
      query: PageQuery,
      success: pageOf(IssueEvidence),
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
        Effect.flatMap(CurrentMember, (member) => listEvidence(member, params.reference, query)),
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
    .handle("uploadIssueEvidenceImage", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          addEvidenceImage(
            member,
            params.reference,
            params.evidenceId,
            payload.file,
            payload.idempotencyKey,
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
