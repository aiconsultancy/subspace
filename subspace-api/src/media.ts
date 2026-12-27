import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { onBackend } from "./db/selected";
import { DocumentTextUnavailable, documentText } from "./document-text";
import {
  chatTypes,
  excel,
  imageTypes,
  issueFileTypes,
  maxChatBytes,
  maxImageBytes,
  maxIssueBytes,
  mermaid,
  pdf,
  validContent,
  word,
} from "./file-validation";
import { resolvePullRequests } from "./github";
import { type Member } from "./identity";
import { issueMediaReference, mediaDescriptor, mediaUrl } from "./issue-media";
import type { AttachmentInput, ChatUploadInput } from "./media-contract";
import { ascendingTimeKey, byKey, page } from "./paging";
import { problem } from "./problems";
import { parsePullRequestReference } from "./project-repositories";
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
import type {
  MediaWriteStore,
  ReservedFile,
  UploadReservation,
} from "./stores/media-writes/contract";
import { mediaWriteStorePostgres } from "./stores/media-writes/postgres";
import { mediaWriteStoreSqlite } from "./stores/media-writes/sqlite";
import { purgeUploadsPostgres } from "./stores/upload-cleanup/postgres";
import { purgeUploadsSqlite } from "./stores/upload-cleanup/sqlite";
import {
  chatUploadReferencePrefix,
  shortReference,
  uuidFromShortReference,
} from "./short-reference";
import { writeReservedUploads } from "./upload-write";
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

const chatExpiration = 30 * 86_400_000;
const uploadChunkBytes = 32_768;

export const digest = (data: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");

const reference = (id: string) => shortReference(chatUploadReferencePrefix, id);
const uuidFromReference = (value: string) =>
  uuidFromShortReference(chatUploadReferencePrefix, value);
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
  relayedCrew: row.relayedCrew,
});

type ChatSourceReads = Pick<MediaReadStore, "readableIssue" | "scopedAccess">;
type FindChatUpload = Pick<ChatUploadStore, "findByClientId">;

/** The issue the member can read, or the 404 the read path reports for an unreadable one. */
const requireReadableIssue = (media: ChatSourceReads, member: Member, reference: string) =>
  Effect.flatMap(media.readableIssue(member, reference), (issue) =>
    issue ? Effect.succeed(issue) : Effect.fail(problem(404, "Issue not found.")),
  );

/**
 * A chat upload not verified from its chat source is hidden from anyone whose initiative scope limits
 * them. A shared attachment also needs its source issue to remain readable.
 */
function requireChatSource(media: ChatSourceReads, member: Member, row: Row) {
  return Effect.gen(function* () {
    if (!row.chatSourceVerified && (yield* media.scopedAccess(member)))
      return yield* Effect.fail(problem(404, "Upload not found."));
    if (row.sourceIssueId) yield* requireReadableIssue(media, member, row.sourceIssueId);
  });
}

function readChat(media: ChatSourceReads, chats: FindChatUpload, member: Member, key: string) {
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

function commitBlob<Published, ReserveError, ReserveServices, E, R>(
  reserve: Effect.Effect<UploadReservation<Row, Published>, ReserveError, ReserveServices>,
  publish: (row: Row) => Effect.Effect<Published | undefined, E, R>,
  cleanup: ChatUploadStore["cleanup"],
  bytes: Uint8Array,
  finishOnDisconnect = false,
) {
  return writeReservedUploads(
    Effect.map(reserve, (reservation) =>
      reservation.kind === "replay"
        ? reservation
        : {
            kind: "reserved" as const,
            pending: [{ row: reservation.row, loadBytes: Effect.succeed(bytes) }],
            publish: Effect.flatMap(publish(reservation.row), (ready) =>
              ready
                ? Effect.succeed(ready)
                : Effect.fail(problem(409, "The pending upload changed before it could be saved.")),
            ),
          },
    ),
    cleanup,
    { finishOnDisconnect },
  );
}

/** The bytes of a file an MCP client sent as base64, refusing any but the canonical encoding. */
export function canonicalBase64(base64: string) {
  const bytes = Buffer.from(base64, "base64");
  return bytes.toString("base64") === base64
    ? Effect.succeed(bytes)
    : Effect.fail(problem(400, "Supply canonical base64 file bytes."));
}

export const createChatUploadWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  input: typeof ChatUploadInput.Type,
) =>
  Effect.flatMap(canonicalBase64(input.base64), (bytes) =>
    storeChatUpload(media, chats, member, input, bytes),
  );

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
    const sha256 = digest(bytes);
    const reserve = chats.reserve({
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
    const existing = Effect.gen(function* () {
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
      return current;
    });
    const row = yield* commitBlob(
      Effect.gen(function* () {
        const row = yield* reserve;
        return row
          ? ({ kind: "reserved", row } as const)
          : ({ kind: "replay", published: yield* existing } as const);
      }),
      chats.markReady,
      chats.cleanup,
      bytes,
    );
    return chatDto(row);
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

export function verifiedBytes(row: Row, cancellable = false) {
  return Effect.gen(function* () {
    const store = yield* Storage;
    const bytes = yield* storageOperation((signal) =>
      store.get(objectKey(row), cancellable ? signal : undefined),
    ).pipe(Effect.mapError(() => problem(503, "The file is temporarily unavailable.")));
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

function bytePage(row: Row, offset: number) {
  return Effect.gen(function* () {
    if (offset > row.sizeBytes)
      return yield* Effect.fail(problem(400, "The byte offset exceeds the file size."));
    const length = Math.min(uploadChunkBytes, row.sizeBytes - offset);
    const wholeFile = offset === 0 && length === row.sizeBytes;
    const chunk = yield* wholeFile ? verifiedBytes(row) : readRange(row, offset, length);
    const nextOffset = offset + length;
    return { chunk, wholeFile, nextOffset: nextOffset < row.sizeBytes ? nextOffset : null };
  });
}

export const readChatUploadWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  ref: string,
  offset: number,
) =>
  Effect.gen(function* () {
    const row = yield* readChat(media, chats, member, ref);
    const { chunk, wholeFile, nextOffset } = yield* bytePage(row, offset);
    return {
      ...fileFacts(row),
      reference: ref,
      offset,
      nextOffset,
      ...(wholeFile && row.contentType.startsWith("text/")
        ? { text: new TextDecoder().decode(chunk) }
        : { base64: Buffer.from(chunk).toString("base64") }),
    };
  });

export const readChatUpload = (member: Member, ref: string, offset: number) =>
  withStores(({ chats, reads }) => readChatUploadWith(reads, chats, member, ref, offset));

export const resolveChatUploadWith = (
  media: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  reference: string,
) =>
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
  );

export const resolveReferences = (member: Member, refs: readonly string[]) =>
  withStores(({ chats, reads }) =>
    Effect.gen(function* () {
      const parsed = refs.map((reference) => ({
        reference,
        pull: parsePullRequestReference(reference),
      }));
      const requests = parsed.flatMap(({ pull }) =>
        pull && pull.number <= 2147483647 ? [pull] : [],
      );
      const cards = requests.length ? yield* resolvePullRequests(member, requests) : [];
      const pulls = new Map(
        cards.map((card) => [`${card.repository.toLowerCase()}#${card.number}`, card]),
      );
      const items = yield* Effect.forEach(
        parsed,
        Effect.fnUntraced(function* ({ reference, pull }) {
          if (!pull) return yield* resolveChatUploadWith(reads, chats, member, reference);
          const pullRequest = pulls.get(reference.toLowerCase()) ?? null;
          return {
            reference,
            kind: "pullRequest" as const,
            status: pullRequest ? ("available" as const) : ("missing" as const),
            pullRequest,
          };
        }),
      );
      return { items };
    }),
  );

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
    const key = ({ upload }: MediaRow) => ascendingTimeKey(upload.createdAt, upload.id);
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
        { ...issue, projectArchived: items.some((row) => row.projectArchivedAt !== null) },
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

const issueUploadLimits = {
  image: { allowed: imageTypes, maxBytes: maxImageBytes },
  file: { allowed: issueFileTypes, maxBytes: maxIssueBytes },
};

const addIssueMedia = (
  writes: MediaWriteStore,
  member: Member,
  ref: string,
  kind: Kind,
  file: UploadedFile,
) =>
  Effect.gen(function* () {
    const { allowed, maxBytes } = issueUploadLimits[kind];
    const bytes = yield* uploadedBytes(file, allowed, maxBytes);
    return yield* storeIssueMedia(writes, member, ref, kind, file, bytes);
  });

type FileReservation<Published, ReserveError, ReserveServices, PublishError, PublishServices> = {
  readonly reserve: (
    file: ReservedFile,
  ) => Effect.Effect<UploadReservation<Row, Published>, ReserveError, ReserveServices>;
  readonly publish: (
    row: Row,
  ) => Effect.Effect<Published | undefined, PublishError, PublishServices>;
  readonly cleanup: MediaWriteStore["cleanup"];
};

/** Validates and stores a file through the reservation and write lifecycle shared by media uploads. */
export function storeReservedFile<
  Published,
  ReserveError,
  ReserveServices,
  PublishError,
  PublishServices,
>(
  steps: FileReservation<Published, ReserveError, ReserveServices, PublishError, PublishServices>,
  file: { name: string; contentType: string },
  bytes: Buffer,
  { finishOnDisconnect }: { readonly finishOnDisconnect: boolean },
) {
  return Effect.gen(function* () {
    if (!validContent(file.name, file.contentType, bytes)) {
      return yield* Effect.fail(problem(400, "The file does not match its name and media type."));
    }
    const { name, contentType } = file;
    return yield* commitBlob(
      steps.reserve({ name, contentType, sizeBytes: bytes.length, sha256: digest(bytes) }),
      steps.publish,
      steps.cleanup,
      bytes,
      finishOnDisconnect,
    );
  });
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
      cleanup: writes.cleanup,
    },
    file,
    bytes,
    { finishOnDisconnect: reuseOriginal },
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

/** Direct MCP uploads share multipart validation and publication, with safe retries per author. */
export const uploadIssueMedia = (member: Member, ref: string, kind: Kind, input: AttachmentInput) =>
  withStores(({ writes }) =>
    Effect.gen(function* () {
      const bytes = yield* canonicalBase64(input.base64);
      const { allowed, maxBytes } = issueUploadLimits[kind];
      if (bytes.length > maxBytes || !allowed.some((type) => type === input.contentType))
        return yield* Effect.fail(problem(400, "This file type or size is not supported."));
      const file = { name: input.fileName, contentType: input.contentType };
      const row = yield* storeIssueMedia(writes, member, ref, kind, file, bytes, true);
      return kind === "image" ? imageDto(row, member) : mediaDescriptor(row);
    }),
  );

const readIssueMedia = (media: MediaReadStore, member: Member, id: string, kind?: Kind) =>
  Effect.gen(function* () {
    const row = yield* media.readyMedia(member.organisationId, id, kind);
    if (!row?.issueId) return yield* Effect.fail(problem(404, "Issue file not found."));
    yield* requireReadableIssue(media, member, row.issueId);
    return row;
  });

/** Return exact bytes even for short text, where decoding could strip a BOM. */
export const readAttachment = (member: Member, id: string, offset: number) =>
  withStores(({ reads }) =>
    Effect.gen(function* () {
      const row = yield* readIssueMedia(reads, member, id);
      const { chunk, nextOffset } = yield* bytePage(row, offset);
      return {
        ...mediaDescriptor(row),
        offset,
        nextOffset,
        base64: Buffer.from(chunk).toString("base64"),
      };
    }),
  );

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
      const { file, loadBytes } = yield* chatUploadFileWith(reads, chats, member, ref);
      if (
        file.sizeBytes > maxIssueBytes ||
        !issueFileTypes.some((type) => type === file.contentType)
      )
        return yield* Effect.fail(
          problem(400, "This file type or size cannot be attached to an issue."),
        );
      return mediaDescriptor(
        yield* storeIssueMedia(writes, member, issue, "file", file, yield* loadBytes, true),
      );
    }),
  );

/** Resolve the source with the chat read policy before copying any verified bytes. */
const chatUploadFileWith = (
  reads: MediaReadStore,
  chats: ChatUploadStore,
  member: Member,
  ref: string,
) =>
  Effect.map(readChat(reads, chats, member, isUuid(ref) ? reference(ref) : ref), (row) => ({
    source: { reference: reference(row.clientId!), uploadId: row.id },
    file: {
      name: row.fileName,
      contentType: row.contentType,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
    },
    loadBytes: Effect.map(verifiedBytes(row), (bytes) => Buffer.from(bytes)),
  }));

export type ChatUploadSource = { reference: string; uploadId: string };

export const readChatUploadSource = (
  reads: ChatSourceReads,
  chats: FindChatUpload,
  member: Member,
  source: ChatUploadSource,
) =>
  Effect.flatMap(readChat(reads, chats, member, source.reference), (row) =>
    row.id === source.uploadId
      ? Effect.succeed(row)
      : Effect.fail(problem(404, "Upload not found.")),
  );

export const chatUploadFile = (member: Member, ref: string) =>
  withStores(({ reads, chats }) =>
    Effect.map(chatUploadFileWith(reads, chats, member, ref), ({ source, file }) => ({
      source,
      file,
      loadBytes: withStores(({ reads, chats }) =>
        Effect.flatMap(readChatUploadSource(reads, chats, member, source), (current) =>
          verifiedBytes(current, true),
        ),
      ).pipe(Effect.map((bytes) => Buffer.from(bytes))),
    })),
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
    if (
      row.contentType !== "text/markdown" &&
      row.contentType !== "text/plain" &&
      row.contentType !== mermaid
    )
      return yield* Effect.fail(
        problem(400, "Choose a plain-text, Markdown, Mermaid, DOCX, XLSX or PDF file."),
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
