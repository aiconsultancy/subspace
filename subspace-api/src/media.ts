import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { onBackend } from "./db/selected";
import { DocumentTextUnavailable, documentText } from "./document-text";
import {
  chatTypes,
  excel,
  fileTypes,
  imageTypes,
  pdf,
  validContent,
  word,
} from "./file-validation";
import { type Member } from "./identity";
import { issueMediaReference, mediaDescriptor, mediaUrl } from "./issue-media";
import { type ChatUploadInput } from "./media-contract";
import { byKey, page } from "./paging";
import { problem } from "./problems";
import { person } from "./projects";
import type { uploads } from "./schema";
import { Storage, storageOperation, uploadObjectKey as objectKey } from "./storage";
import type { ChatUploadStore } from "./stores/chat-uploads/contract";
import { chatUploadStorePostgres } from "./stores/chat-uploads/postgres";
import { chatUploadStoreSqlite } from "./stores/chat-uploads/sqlite";
import type {
  IssueMediaScope,
  MediaFilter,
  MediaReadStore,
  MediaRow,
} from "./stores/media-reads/contract";
import { mediaReadStorePostgres } from "./stores/media-reads/postgres";
import { mediaReadStoreSqlite } from "./stores/media-reads/sqlite";
import type { MediaWriteStore, ReservedFile } from "./stores/media-writes/contract";
import { mediaWriteStorePostgres } from "./stores/media-writes/postgres";
import { mediaWriteStoreSqlite } from "./stores/media-writes/sqlite";
import { purgeUploadsPostgres } from "./stores/upload-cleanup/postgres";
import { purgeUploadsSqlite } from "./stores/upload-cleanup/sqlite";
import { dateTime, isUuid } from "./validation";

type Row = typeof uploads.$inferSelect;
type Kind = "image" | "file";
type Stores = {
  readonly chats: ChatUploadStore;
  readonly reads: MediaReadStore;
  readonly writes: MediaWriteStore;
};

/** Runs one operation on the selected engine's stores. The API must provide SelectedDatabase. */
export const withStores = <A, E, R>(use: (stores: Stores) => Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) =>
      use({
        chats: chatUploadStorePostgres(db),
        reads: mediaReadStorePostgres(db),
        writes: mediaWriteStorePostgres(db),
      }),
    sqlite: ({ db }) =>
      use({
        chats: chatUploadStoreSqlite(db),
        reads: mediaReadStoreSqlite(db),
        writes: mediaWriteStoreSqlite(db),
      }),
  });

const maxChatBytes = 25_000_000;
/** The largest file an issue or a project takes. */
export const maxIssueBytes = 10_000_000;
/** The types an issue's or a project's files may have: documents and images. */
export const issueFileTypes: readonly string[] = [...fileTypes, ...imageTypes];
const chatExpiration = 30 * 86_400_000;
const chatUploadChunkBytes = 32_768;

export const digest = (data: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");

/**
 * A short, URL-safe reference to a UUID: a fixed prefix of three capitals and a hyphen, then the
 * UUID's 16 bytes in base64url. It names a record without granting access to it.
 */
export function shortReference(prefix: string, id: string) {
  return `${prefix}${Buffer.from(id.replaceAll("-", ""), "hex").toString("base64url")}`;
}

/** The UUID a short reference with this prefix names, or null for anything else. */
export function uuidFromShortReference(prefix: string, value: string) {
  if (value.length !== prefix.length + 22 || !value.startsWith(prefix)) return null;
  if (!/^[A-Za-z0-9_-]{22}$/u.test(value.slice(prefix.length))) return null;
  const hex = Buffer.from(value.slice(prefix.length), "base64url").toString("hex");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return isUuid(id) && shortReference(prefix, id) === value ? id : null;
}

const chatReferencePrefix = "UPL-";
const reference = (id: string) => shortReference(chatReferencePrefix, id);
const uuidFromReference = (value: string) => uuidFromShortReference(chatReferencePrefix, value);
const url = (row: Row) =>
  row.kind === "chat" ? `/api/v1/chat/uploads/${reference(row.clientId!)}/content` : mediaUrl(row);

const fileFacts = (row: Row) => ({
  fileName: row.fileName,
  contentType: row.contentType,
  sizeBytes: row.sizeBytes,
  sha256: row.sha256,
  url: url(row),
});
const chatDto = (row: Row) => ({
  ...fileFacts(row),
  id: row.clientId!,
  reference: reference(row.clientId!),
  uploadedByUserId: row.uploadedById,
  expiresAt: dateTime(row.expiresAt!),
  createdAt: dateTime(row.createdAt),
});
const imageDto = (row: Row, member: Member) => ({
  ...fileFacts(row),
  id: row.id,
  markdownReference: issueMediaReference(row.id),
  issueId: row.issueId!,
  uploadedBy: person(member)!,
  createdAt: dateTime(row.createdAt),
  relayedCrew: null,
});

/** The issue the member can read, or the 404 the read path reports for an unreadable one. */
const requireReadableIssue = (media: MediaReadStore, member: Member, reference: string) =>
  Effect.flatMap(media.readableIssue(member, reference), (issue) =>
    issue ? Effect.succeed(issue) : Effect.fail(problem(404, "Issue not found.")),
  );

/**
 * A chat upload not verified from its chat source is hidden from anyone whose initiative scope limits
 * them. A shared attachment also needs its source issue to remain readable.
 */
function requireChatSource(media: MediaReadStore, member: Member, row: Row) {
  return Effect.gen(function* () {
    if (!row.chatSourceVerified && (yield* media.scopedAccess(member)))
      return yield* Effect.fail(problem(404, "Upload not found."));
    if (row.sourceIssueId) yield* requireReadableIssue(media, member, row.sourceIssueId);
  });
}

function readChat(media: MediaReadStore, chats: ChatUploadStore, member: Member, key: string) {
  return Effect.gen(function* () {
    const id = uuidFromReference(key);
    if (!id) return yield* Effect.fail(problem(404, "Upload not found."));
    const row = yield* chats.findByClientId(member.organisationId, id, "chat");
    if (row) yield* requireChatSource(media, member, row);
    if (row?.expiresAt && row.expiresAt.valueOf() <= Date.now() && row.state !== "pending") {
      return yield* Effect.fail(problem(410, "This upload has expired."));
    }
    if (row?.state !== "ready") return yield* Effect.fail(problem(404, "Upload not found."));
    return row;
  });
}

/**
 * If the row was deleted while its bytes were in flight, the cleanup may have claimed it and removed
 * the blob before this write landed. Only a verified deleted row loses its blob; a ready or pending
 * row keeps its bytes, and a failure here is logged without changing the request's outcome.
 */
function releaseDeletedBlob(
  stateOf: ChatUploadStore["stateOf"],
  store: (typeof Storage)["Service"],
  row: Row,
) {
  return stateOf(row).pipe(
    Effect.flatMap((state) =>
      state === "deleted" ? storageOperation(() => store.delete(objectKey(row))) : Effect.void,
    ),
    Effect.catch(() => Effect.logWarning("A blob of a deleted upload could not be removed.")),
  );
}

/**
 * Writes the bytes, then finalises the row in its own transaction. Storage never runs inside that
 * transaction. A failure that leaves the row unpublished releases the blob only if the row is
 * verified deleted; pending and ready rows keep their bytes.
 */
function commitBlob<E, R>(
  finalise: (row: Row) => Effect.Effect<Row | undefined, E, R>,
  stateOf: ChatUploadStore["stateOf"],
  store: (typeof Storage)["Service"],
  row: Row,
  bytes: Uint8Array,
) {
  const release = releaseDeletedBlob(stateOf, store, row);
  return Effect.gen(function* () {
    yield* storageOperation(() => store.put(objectKey(row), bytes)).pipe(
      Effect.catch((error) => release.pipe(Effect.andThen(Effect.fail(error)))),
    );
    const ready = yield* finalise(row).pipe(
      Effect.catch((error) => release.pipe(Effect.andThen(Effect.fail(error)))),
    );
    if (ready) return ready;
    yield* release;
    return yield* Effect.fail(problem(409, "The pending upload changed before it could be saved."));
  });
}

export const createChatUploadWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  input: typeof ChatUploadInput.Type,
) =>
  Effect.gen(function* () {
    const bytes = Buffer.from(input.base64, "base64");
    if (bytes.toString("base64") !== input.base64)
      return yield* Effect.fail(problem(400, "Supply canonical base64 file bytes."));
    return yield* storeChatUpload(media, chats, member, input, bytes);
  });

export const createChatUpload = (member: Member, input: typeof ChatUploadInput.Type) =>
  withStores(({ chats, reads }) => createChatUploadWith(reads, chats, member, input));

function storeChatUpload(
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  input: Omit<typeof ChatUploadInput.Type, "base64">,
  bytes: Buffer,
  sourceIssueId: string | null = null,
) {
  return Effect.gen(function* () {
    if (
      bytes.length > maxChatBytes ||
      !validContent(input.fileName, input.contentType, bytes, true)
    ) {
      return yield* Effect.fail(
        problem(
          400,
          "The upload must contain supported file bytes matching its name and media type.",
        ),
      );
    }
    const store = yield* Storage;
    const sha256 = digest(bytes);
    const newRow = yield* chats.reserve({
      organisationId: member.organisationId,
      uploadedById: member.id,
      clientId: input.uploadId,
      sourceIssueId,
      chatSourceVerified: true,
      fileName: input.fileName,
      contentType: input.contentType,
      sizeBytes: bytes.length,
      sha256,
      expiresAt: new Date(Date.now() + chatExpiration),
    });
    if (!newRow) {
      const current = yield* chats.findByClientId(member.organisationId, input.uploadId);
      if (
        current?.uploadedById !== member.id ||
        current.sourceIssueId !== sourceIssueId ||
        current.fileName !== input.fileName ||
        current.contentType !== input.contentType ||
        current.sha256 !== sha256
      ) {
        return yield* Effect.fail(problem(409, "An upload with that ID already exists."));
      }
      yield* requireChatSource(media, member, current);
      if (current.expiresAt && current.expiresAt.valueOf() <= Date.now()) {
        return yield* Effect.fail(problem(410, "This upload has expired."));
      }
      if (current.state !== "ready")
        return yield* Effect.fail(
          problem(
            409,
            "The upload is currently unavailable. If a pending upload stays unavailable after checking its ID, start a new share with a new UUID.",
          ),
        );
      return chatDto(current);
    }
    return chatDto(yield* commitBlob(chats.markReady, chats.stateOf, store, newRow, bytes));
  });
}

export const chatUploadWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  ref: string,
) => Effect.map(readChat(media, chats, member, isUuid(ref) ? reference(ref) : ref), chatDto);

export const chatUpload = (member: Member, ref: string) =>
  withStores(({ chats, reads }) => chatUploadWith(reads, chats, member, ref));

export function verifiedBytes(row: Row) {
  return Effect.gen(function* () {
    const store = yield* Storage;
    const bytes = yield* storageOperation(() => store.get(objectKey(row))).pipe(
      Effect.mapError(() => problem(503, "The file is temporarily unavailable.")),
    );
    if (bytes.byteLength !== row.sizeBytes || digest(bytes) !== row.sha256) {
      return yield* Effect.fail(problem(503, "The file could not be verified."));
    }
    return bytes;
  });
}

/** Serves a verified file with the headers every managed file uses. */
export function readBytes(row: Row) {
  return Effect.map(verifiedBytes(row), (bytes) =>
    HttpServerResponse.uint8Array(bytes, {
      contentType: row.contentType,
      headers: {
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(row.fileName)}`,
      },
    }),
  );
}

function readRange(row: Row, offset: number, length: number) {
  return Effect.gen(function* () {
    if (!length) return new Uint8Array();
    const store = yield* Storage;
    const bytes = yield* storageOperation(() => store.range(objectKey(row), offset, length)).pipe(
      Effect.mapError(() => problem(503, "The file is temporarily unavailable.")),
    );
    if (bytes.length !== length) return yield* Effect.fail(problem(503, "The file is incomplete."));
    return bytes;
  });
}

export const chatBytes = (member: Member, ref: string) =>
  withStores(({ chats, reads }) => Effect.flatMap(readChat(reads, chats, member, ref), readBytes));

export const readChatUploadWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  ref: string,
  offset: number,
) =>
  Effect.gen(function* () {
    const row = yield* readChat(media, chats, member, ref);
    if (offset > row.sizeBytes)
      return yield* Effect.fail(problem(400, "The byte offset exceeds the file size."));
    const length = Math.min(chatUploadChunkBytes, row.sizeBytes - offset);
    const wholeFile = offset === 0 && length === row.sizeBytes;
    const chunk = yield* wholeFile ? verifiedBytes(row) : readRange(row, offset, length);
    const nextOffset = offset + length;
    return {
      ...fileFacts(row),
      reference: ref,
      offset,
      nextOffset: nextOffset < row.sizeBytes ? nextOffset : null,
      ...(wholeFile && row.contentType.startsWith("text/")
        ? { text: new TextDecoder().decode(chunk) }
        : { base64: Buffer.from(chunk).toString("base64") }),
    };
  });

export const readChatUpload = (member: Member, ref: string, offset: number) =>
  withStores(({ chats, reads }) => readChatUploadWith(reads, chats, member, ref, offset));

export const resolveUploadsWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  refs: readonly string[],
) =>
  Effect.gen(function* () {
    const items = yield* Effect.forEach(refs, (reference) =>
      readChat(media, chats, member, reference).pipe(
        Effect.map((row) => ({
          reference,
          kind: "chatUpload" as const,
          status: "available" as const,
          upload: chatDto(row),
        })),
        Effect.catchIf(
          (error) => "status" in error,
          (error) =>
            Effect.succeed({
              reference,
              kind: "chatUpload" as const,
              status: error.status === 410 ? ("expired" as const) : ("missing" as const),
              upload: null,
            }),
        ),
      ),
    );
    return { items };
  });

export const resolveUploads = (member: Member, refs: readonly string[]) =>
  withStores(({ chats, reads }) => resolveUploadsWith(reads, chats, member, refs));

export const deleteChatWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  ref: string,
) =>
  Effect.gen(function* () {
    const row = yield* readChat(media, chats, member, isUuid(ref) ? reference(ref) : ref);
    if (row.uploadedById !== member.id) {
      return yield* Effect.fail(problem(403, "Only the uploader may delete this upload."));
    }
    yield* chats.markDeleted(row);
    return true;
  });

export const deleteChat = (member: Member, ref: string) =>
  withStores(({ chats, reads }) => deleteChatWith(reads, chats, member, ref));

type MediaQuery = { limit?: number; cursor?: string };
const images: MediaFilter = { kind: "image", state: "ready" };
const files: MediaFilter = { kind: "file", state: "ready" };
const attachments: MediaFilter = { kind: "all", state: "ready" };
const removedFiles: MediaFilter = { kind: "file", state: "removed" };

function issueMediaPage(
  mediaScope: IssueMediaScope,
  member: Member,
  filter: MediaFilter,
  query: MediaQuery,
) {
  return Effect.gen(function* () {
    const { issue } = mediaScope;
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    const key = ({ upload }: MediaRow) => `${dateTime(upload.createdAt)}:${upload.id}`;
    const result = yield* page(
      [...mediaScope.rows].sort(byKey(key)),
      {
        org: member.organisationId,
        media: issue.id,
        kind: filter.kind,
        ...(filter.state === "removed" ? { state: filter.state } : {}),
      },
      key,
      query.limit,
      query.cursor,
    );
    return { ...result, issue };
  });
}

export const listImagesWith = (
  media: MediaReadStore,
  member: Member,
  ref: string,
  query: MediaQuery,
) =>
  media.issueMedia(member, ref, images, (mediaScope) =>
    Effect.map(issueMediaPage(mediaScope, member, images, query), ({ items, nextCursor }) => ({
      items: items.map(({ upload, uploader }) => imageDto(upload, uploader)),
      nextCursor,
    })),
  );

export const listImages = (member: Member, ref: string, query: MediaQuery) =>
  withStores(({ reads }) => listImagesWith(reads, member, ref, query));

export const listFilesWith = (
  media: MediaReadStore,
  member: Member,
  ref: string,
  query: MediaQuery,
) =>
  media.issueMedia(member, ref, files, (mediaScope) =>
    Effect.gen(function* () {
      const { items, nextCursor, issue } = yield* issueMediaPage(mediaScope, member, files, query);
      const removal = yield* mediaScope.removal(
        issue,
        items.map(({ upload }) => upload.id),
      );
      return {
        items: items.map(({ upload }) => ({
          ...mediaDescriptor(upload),
          removal: removal(upload.id),
        })),
        nextCursor,
      };
    }),
  );

export const listFiles = (member: Member, ref: string, query: MediaQuery) =>
  withStores(({ reads }) => listFilesWith(reads, member, ref, query));

export const listAttachmentsWith = (
  media: MediaReadStore,
  member: Member,
  issue: string,
  query: MediaQuery,
) =>
  media.issueMedia(member, issue, attachments, (mediaScope) =>
    Effect.map(issueMediaPage(mediaScope, member, attachments, query), ({ items, nextCursor }) => ({
      items: items.map(({ upload }) => mediaDescriptor(upload)),
      nextCursor,
    })),
  );

export const listAttachments = (member: Member, issue: string, query: MediaQuery) =>
  withStores(({ reads }) => listAttachmentsWith(reads, member, issue, query));

export const listRemovedFilesWith = (
  media: MediaReadStore,
  member: Member,
  issue: string,
  query: MediaQuery,
) =>
  media.issueMedia(member, issue, removedFiles, (mediaScope) =>
    Effect.map(
      issueMediaPage(mediaScope, member, removedFiles, query),
      ({ items, nextCursor }) => ({
        items: items.map(({ upload }) => mediaDescriptor(upload)),
        nextCursor,
      }),
    ),
  );

export const listRemovedFiles = (member: Member, issue: string, query: MediaQuery) =>
  withStores(({ reads }) => listRemovedFilesWith(reads, member, issue, query));

export type UploadedFile = { path: string; name: string; contentType: string };

/** The largest image an issue or an evidence entry takes. */
export const maxImageBytes = 10 * 1024 * 1024;

/** Reads an uploaded file's bytes once its declared type and size are allowed. */
export function uploadedBytes(file: UploadedFile, allowed: readonly string[], maxBytes: number) {
  return Effect.gen(function* () {
    const local = Bun.file(file.path);
    if (local.size > maxBytes || !allowed.includes(file.contentType)) {
      return yield* Effect.fail(problem(400, "This file type or size is not supported."));
    }
    return Buffer.from(yield* storageOperation(() => local.arrayBuffer()));
  });
}

const addIssueMedia = (
  writes: MediaWriteStore,
  member: Member,
  ref: string,
  kind: Kind,
  file: UploadedFile,
) =>
  Effect.gen(function* () {
    const image = kind === "image";
    const bytes = yield* uploadedBytes(
      file,
      image ? imageTypes : issueFileTypes,
      image ? maxImageBytes : maxIssueBytes,
    );
    return yield* storeIssueMedia(writes, member, ref, kind, file, bytes);
  });

/** The steps of one stored file: its owner's reservation and publication, and the upload state. */
export type FileReservation<E, R = never> = {
  readonly reserve: (file: ReservedFile) => Effect.Effect<Row, E, R>;
  readonly publish: (row: Row) => Effect.Effect<Row | undefined, E, R>;
  readonly stateOf: ChatUploadStore["stateOf"];
  readonly discardPending: (row: Row) => Effect.Effect<void, unknown>;
};

/**
 * Checks the bytes against the file's name and type, reserves its row, writes the bytes and
 * publishes it. With `settle`, the save runs uninterrupted and a failure discards the pending row,
 * so no reservation outlives the request.
 */
export function storeReservedFile<E, R>(
  steps: FileReservation<E, R>,
  file: { name: string; contentType: string },
  bytes: Buffer,
  { settle }: { readonly settle: boolean },
) {
  const save = Effect.gen(function* () {
    const store = yield* Storage;
    if (!validContent(file.name, file.contentType, bytes)) {
      return yield* Effect.fail(problem(400, "The file does not match its name and media type."));
    }
    const row = yield* steps.reserve({
      name: file.name,
      contentType: file.contentType,
      sizeBytes: bytes.length,
      sha256: digest(bytes),
    });
    if (row.state === "ready") return row;
    const commit = commitBlob(steps.publish, steps.stateOf, store, row, bytes);
    if (!settle) return yield* commit;
    return yield* commit.pipe(Effect.tapError(() => Effect.ignore(steps.discardPending(row))));
  });
  return settle ? Effect.uninterruptible(save) : save;
}

function storeIssueMedia(
  writes: MediaWriteStore,
  member: Member,
  ref: string,
  kind: Kind,
  file: { name: string; contentType: string },
  bytes: Buffer,
  reuseOriginal = false,
) {
  return storeReservedFile(
    {
      reserve: (reserved) => writes.reserve(member, ref, kind, reserved, reuseOriginal),
      publish: (row) => writes.publish(member, row),
      stateOf: writes.stateOf,
      discardPending: writes.discardPending,
    },
    file,
    bytes,
    // Finish or release the reservation if the MCP caller disconnects during the blob write.
    { settle: reuseOriginal },
  );
}

export const addImageWith = (
  writes: MediaWriteStore,
  member: Member,
  ref: string,
  file: UploadedFile,
) => Effect.map(addIssueMedia(writes, member, ref, "image", file), (row) => imageDto(row, member));

export const addImage = (member: Member, ref: string, file: UploadedFile) =>
  withStores(({ writes }) => addImageWith(writes, member, ref, file));

export const addFileWith = (
  writes: MediaWriteStore,
  member: Member,
  ref: string,
  file: UploadedFile,
) => Effect.map(addIssueMedia(writes, member, ref, "file", file), mediaDescriptor);

export const addFile = (member: Member, ref: string, file: UploadedFile) =>
  withStores(({ writes }) => addFileWith(writes, member, ref, file));

const readIssueMedia = (media: MediaReadStore, member: Member, id: string, kind?: Kind) =>
  Effect.gen(function* () {
    const row = yield* media.readyMedia(member.organisationId, id, kind);
    if (!row?.issueId) return yield* Effect.fail(problem(404, "Issue file not found."));
    yield* requireReadableIssue(media, member, row.issueId);
    return row;
  });

export const issueBytesWith = (media: MediaReadStore, member: Member, id: string, kind?: Kind) =>
  Effect.flatMap(readIssueMedia(media, member, id, kind), readBytes);

export const issueBytes = (member: Member, id: string, kind?: Kind) =>
  withStores(({ reads }) => issueBytesWith(reads, member, id, kind));

/** An MCP image result is carried as an image block, separate from JSON tool results. */
export class MediaImage {
  constructor(
    readonly mimeType: string,
    readonly data: string,
  ) {}
}

export const viewImageWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  kind: "attachment" | "chatUpload",
  ref: string,
) =>
  Effect.gen(function* () {
    if (kind === "attachment" && !isUuid(ref))
      return yield* Effect.fail(problem(400, "Use an attachment media UUID."));
    const row =
      kind === "attachment"
        ? yield* readIssueMedia(media, member, ref)
        : yield* readChat(media, chats, member, isUuid(ref) ? reference(ref) : ref);
    return yield* viewableImage(row);
  });

/** A stored image as MCP image content, once its type and size suit a vision model. */
export function viewableImage(row: Row) {
  return Effect.gen(function* () {
    if (!imageTypes.some((type) => type === row.contentType))
      return yield* Effect.fail(problem(400, "Choose a PNG, JPEG, GIF or WebP image."));
    if (row.sizeBytes > 3_750_000)
      return yield* Effect.fail(
        problem(400, "For visual inspection, attach a preview of at most 3.75 MB."),
      );
    return yield* modelImage(row.contentType, yield* verifiedBytes(row));
  });
}

export const viewImage = (member: Member, kind: "attachment" | "chatUpload", ref: string) =>
  withStores(({ reads, chats }) => viewImageWith(reads, chats, member, kind, ref));

export function modelImage(contentType: string, bytes: Uint8Array) {
  return Effect.gen(function* () {
    const info = yield* Effect.tryPromise({
      try: () => new Bun.Image(bytes).metadata(),
      catch: () => problem(400, "The image header could not be read."),
    });
    const canvas = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const wideGif =
      info.format === "gif" &&
      (canvas.getUint16(6, true) > 4096 || canvas.getUint16(8, true) > 4096);
    if (bytes.length > 3_750_000 || info.width > 4096 || info.height > 4096 || wideGif)
      return yield* Effect.fail(
        problem(400, "Attach a preview of at most 3.75 MB and 4096 pixels per edge."),
      );
    return new MediaImage(contentType, Buffer.from(bytes).toString("base64"));
  });
}

export const shareAttachmentWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  mediaId: string,
  uploadId: string,
) =>
  Effect.gen(function* () {
    const row = yield* readIssueMedia(media, member, mediaId);
    const contentType = chatTypes.find((type) => type === row.contentType);
    if (!contentType)
      return yield* Effect.fail(problem(400, "This file type cannot be shared in chat."));
    return yield* storeChatUpload(
      media,
      chats,
      member,
      { uploadId, fileName: row.fileName, contentType },
      Buffer.from(yield* verifiedBytes(row)),
      row.issueId,
    );
  });

export const shareAttachment = (member: Member, mediaId: string, uploadId: string) =>
  withStores(({ reads, chats }) => shareAttachmentWith(reads, chats, member, mediaId, uploadId));

export const attachChatUpload = (member: Member, issue: string, ref: string) =>
  withStores(({ reads, chats, writes }) =>
    Effect.gen(function* () {
      const row = yield* readChat(reads, chats, member, isUuid(ref) ? reference(ref) : ref);
      if (row.sizeBytes > maxIssueBytes || !issueFileTypes.includes(row.contentType))
        return yield* Effect.fail(
          problem(400, "This file type or size cannot be attached to an issue."),
        );
      const bytes = Buffer.from(yield* verifiedBytes(row));
      const file = { name: row.fileName, contentType: row.contentType };
      return mediaDescriptor(
        yield* storeIssueMedia(writes, member, issue, "file", file, bytes, true),
      );
    }),
  );

export const mediaTextRangeWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  ref: string,
  kind: "attachment" | "chatUpload",
  offset: number,
  limit: number,
) =>
  Effect.gen(function* () {
    const row =
      kind === "attachment"
        ? yield* readIssueMedia(media, member, ref, "file")
        : yield* readChat(media, chats, member, isUuid(ref) ? reference(ref) : ref);
    return yield* textRange(row, offset, limit);
  });

/**
 * Up to `limit` bytes of a stored file's text from a UTF-8 byte offset: the file itself for plain
 * text and Markdown, or the text extracted from a DOCX, XLSX or PDF.
 */
export function textRange(row: Row, offset: number, limit: number) {
  return Effect.gen(function* () {
    if (row.contentType === word || row.contentType === excel || row.contentType === pdf) {
      const key = `${row.contentType}:${row.sha256}`;
      const store = yield* Storage;
      const load = verifiedBytes(row).pipe(
        Effect.provideService(Storage, store),
        Effect.mapError(({ detail }) => new DocumentTextUnavailable(detail)),
      );
      const projection = yield* Effect.tryPromise({
        try: () => documentText(key, row.contentType, () => Effect.runPromise(load)),
        catch: (error) =>
          error instanceof DocumentTextUnavailable
            ? problem(503, error.message)
            : problem(400, "The file could not be read within the document extraction limits."),
      });
      const size = projection.bytes.length;
      if (!size)
        return yield* Effect.fail(
          problem(
            400,
            row.contentType === pdf
              ? "This PDF has no extractable text. A scanned PDF needs OCR."
              : "This document has no extractable text.",
          ),
        );
      if (offset > size)
        return yield* Effect.fail(problem(400, "The offset is beyond the end of the text."));
      return {
        bytes: projection.bytes.subarray(offset, offset + limit),
        size,
        truncated: projection.truncated,
      };
    }
    if (row.contentType !== "text/markdown" && row.contentType !== "text/plain")
      return yield* Effect.fail(
        problem(400, "Choose a plain-text, Markdown, DOCX, XLSX or PDF file."),
      );
    const size = row.sizeBytes;
    if (offset > size)
      return yield* Effect.fail(problem(400, "The offset is beyond the end of the text."));
    const length = Math.min(limit, size - offset);
    return { bytes: yield* readRange(row, offset, length), size };
  });
}

export const mediaTextRange = (
  member: Member,
  ref: string,
  kind: "attachment" | "chatUpload",
  offset: number,
  limit: number,
) =>
  withStores(({ reads, chats }) =>
    mediaTextRangeWith(reads, chats, member, ref, kind, offset, limit),
  );

export const deleteMedia = (member: Member, id: string, kind: Kind, recoverable = false) =>
  withStores(({ writes }) => writes.remove(member, id, kind, recoverable));

export const restoreFile = (member: Member, reference: string, id: string) =>
  withStores(({ writes }) => writes.restore(member, reference, id));

export const purgeUploads = onBackend({
  postgres: (db) => purgeUploadsPostgres(db),
  sqlite: ({ db }) => purgeUploadsSqlite(db),
});
