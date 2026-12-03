import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import { Database } from "./db";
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
import { isAdministrator, type Member } from "./identity";
import { initiativeMode } from "./initiative-policy";
import { lockIssues, readIssue } from "./issues";
import { mediaDescriptor, mediaRemoval, mediaUrl } from "./issue-media";
import { type ChatUploadInput } from "./media-contract";
import { byKey, page } from "./paging";
import { problem } from "./problems";
import { person, readProjectForWrite } from "./projects";
import { uploads, users } from "./schema";
import { Storage, storageOperation } from "./storage";
import { dateTime, isUuid } from "./validation";

type Row = typeof uploads.$inferSelect;
type Db = (typeof Database)["Service"];
type Kind = "image" | "file";
const maxChatBytes = 25_000_000;
const maxIssueBytes = 10_000_000;
const issueFileTypes: readonly string[] = [...fileTypes, ...imageTypes];
const chatExpiration = 30 * 86_400_000;
const chatUploadChunkBytes = 32_768;

const scope = (member: Member) => eq(uploads.organisationId, member.organisationId);
export const digest = (data: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");

function reference(id: string) {
  return `UPL-${Buffer.from(id.replaceAll("-", ""), "hex").toString("base64url")}`;
}
function uuidFromReference(value: string) {
  if (!/^UPL-[A-Za-z0-9_-]{22}$/u.test(value)) return null;
  const hex = Buffer.from(value.slice(4), "base64url").toString("hex");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return isUuid(id) && reference(id) === value ? id : null;
}
const objectKey = (row: Row) => `${row.organisationId}-${row.id}`;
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
  issueId: row.issueId!,
  uploadedBy: person(member)!,
  createdAt: dateTime(row.createdAt),
  relayedCrew: null,
});
function requireChatSource(db: Db, member: Member, row: Row) {
  return Effect.gen(function* () {
    if (
      !row.chatSourceVerified &&
      !isAdministrator(member) &&
      (yield* initiativeMode(db, member)) === "scoped"
    )
      return yield* Effect.fail(problem(404, "Upload not found."));
    if (row.sourceIssueId) yield* readIssue(db, member, row.sourceIssueId);
  });
}

function readChat(db: Db, member: Member, key: string) {
  return Effect.gen(function* () {
    const id = uuidFromReference(key);
    if (!id) return yield* Effect.fail(problem(404, "Upload not found."));
    const [row] = yield* db
      .select()
      .from(uploads)
      .where(and(scope(member), eq(uploads.clientId, id), eq(uploads.kind, "chat")));
    if (row) yield* requireChatSource(db, member, row);
    if (row?.expiresAt && row.expiresAt.valueOf() <= Date.now() && row.state !== "pending") {
      return yield* Effect.fail(problem(410, "This upload has expired."));
    }
    if (row?.state !== "ready") return yield* Effect.fail(problem(404, "Upload not found."));
    return row;
  });
}

function commitBlob(
  db: Db,
  store: (typeof Storage)["Service"],
  row: Row,
  bytes: Uint8Array,
  member: Member,
) {
  const finalise = (tx: Db) =>
    Effect.gen(function* () {
      if (row.issueId) {
        yield* lockIssues(tx, member);
        const issue = yield* readIssue(tx, member, row.issueId);
        const { project } = yield* readProjectForWrite(tx, member, issue.projectId);
        if (issue.archivedAt || project.archivedAt)
          return yield* Effect.fail(
            problem(409, "Unarchive the issue and project before uploading files."),
          );
      }
      const [ready] = yield* tx
        .update(uploads)
        .set({ state: "ready" })
        .where(
          and(
            eq(uploads.id, row.id),
            eq(uploads.organisationId, row.organisationId),
            eq(uploads.state, "pending"),
          ),
        )
        .returning();
      if (!ready)
        return yield* Effect.fail(
          problem(409, "The pending upload changed before it could be saved."),
        );
      return ready;
    });
  return Effect.gen(function* () {
    yield* storageOperation(() => store.put(objectKey(row), bytes));
    return yield* row.issueId ? db.transaction(finalise) : finalise(db);
  });
}

export const createChatUpload = (member: Member, input: typeof ChatUploadInput.Type) =>
  Effect.gen(function* () {
    const bytes = Buffer.from(input.base64, "base64");
    if (bytes.toString("base64") !== input.base64)
      return yield* Effect.fail(problem(400, "Supply canonical base64 file bytes."));
    return yield* storeChatUpload(member, input, bytes);
  });

function storeChatUpload(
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
    const db = yield* Database;
    const store = yield* Storage;
    const sha256 = digest(bytes);
    const [newRow] = yield* db
      .insert(uploads)
      .values({
        organisationId: member.organisationId,
        uploadedById: member.id,
        kind: "chat",
        clientId: input.uploadId,
        sourceIssueId,
        chatSourceVerified: true,
        fileName: input.fileName,
        contentType: input.contentType,
        sizeBytes: bytes.length,
        sha256,
        expiresAt: new Date(Date.now() + chatExpiration),
      })
      .onConflictDoNothing({ target: [uploads.organisationId, uploads.clientId] })
      .returning();
    if (!newRow) {
      const [current] = yield* db
        .select()
        .from(uploads)
        .where(and(scope(member), eq(uploads.clientId, input.uploadId)));
      if (
        current?.uploadedById !== member.id ||
        current.sourceIssueId !== sourceIssueId ||
        current.fileName !== input.fileName ||
        current.contentType !== input.contentType ||
        current.sha256 !== sha256
      ) {
        return yield* Effect.fail(problem(409, "An upload with that ID already exists."));
      }
      yield* requireChatSource(db, member, current);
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
    return chatDto(yield* commitBlob(db, store, newRow, bytes, member));
  });
}

export const chatUpload = (member: Member, ref: string) =>
  Effect.flatMap(Database, (db) =>
    Effect.map(readChat(db, member, isUuid(ref) ? reference(ref) : ref), chatDto),
  );

function verifiedBytes(row: Row) {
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

function readBytes(row: Row) {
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
  Effect.flatMap(Database, (db) => Effect.flatMap(readChat(db, member, ref), readBytes));

export const readChatUpload = (member: Member, ref: string, offset: number) =>
  Effect.gen(function* () {
    const row = yield* readChat(yield* Database, member, ref);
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

export const resolveUploads = (member: Member, refs: readonly string[]) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const items = yield* Effect.forEach(refs, (reference) =>
      readChat(db, member, reference).pipe(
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

export const deleteChat = (member: Member, ref: string) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const row = yield* readChat(db, member, isUuid(ref) ? reference(ref) : ref);
    if (row.uploadedById !== member.id) {
      return yield* Effect.fail(problem(403, "Only the uploader may delete this upload."));
    }
    yield* db
      .update(uploads)
      .set({ state: "deleted" })
      .where(and(scope(member), eq(uploads.id, row.id)));
    return true;
  });

export const issueMedia = (
  member: Member,
  ref: string,
  kind: Kind | "all",
  query: { limit?: number; cursor?: string },
  state: "ready" | "removed" = "ready",
) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const issue = yield* readIssue(db, member, ref);
    const rows = yield* db
      .select({ upload: uploads, uploader: users })
      .from(uploads)
      .innerJoin(
        users,
        and(eq(users.organisationId, member.organisationId), eq(users.id, uploads.uploadedById)),
      )
      .where(
        and(
          scope(member),
          eq(uploads.issueId, issue.id),
          kind === "all" ? undefined : eq(uploads.kind, kind),
          eq(uploads.state, state),
        ),
      );
    const key = ({ upload }: (typeof rows)[number]) => `${dateTime(upload.createdAt)}:${upload.id}`;
    const result = yield* page(
      rows.sort(byKey(key)),
      {
        org: member.organisationId,
        media: issue.id,
        kind,
        ...(state === "removed" ? { state } : {}),
      },
      key,
      query.limit,
      query.cursor,
    );
    return { ...result, issue };
  });

export const listImages = (
  member: Member,
  ref: string,
  query: { limit?: number; cursor?: string },
) =>
  Effect.map(issueMedia(member, ref, "image", query), ({ items, nextCursor }) => ({
    items: items.map(({ upload, uploader }) => imageDto(upload, uploader)),
    nextCursor,
  }));

export const listFiles = (
  member: Member,
  ref: string,
  query: { limit?: number; cursor?: string },
) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const { items, nextCursor, issue } = yield* issueMedia(member, ref, "file", query);
    const removal = yield* mediaRemoval(
      db,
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
  });

export const listAttachments = (
  member: Member,
  issue: string,
  query: { limit?: number; cursor?: string },
) =>
  Effect.map(issueMedia(member, issue, "all", query), ({ items, nextCursor }) => ({
    items: items.map(({ upload }) => mediaDescriptor(upload)),
    nextCursor,
  }));

export const listRemovedFiles = (
  member: Member,
  issue: string,
  query: { limit?: number; cursor?: string },
) =>
  Effect.map(issueMedia(member, issue, "file", query, "removed"), ({ items, nextCursor }) => ({
    items: items.map(({ upload }) => mediaDescriptor(upload)),
    nextCursor,
  }));

export const addIssueMedia = (
  member: Member,
  ref: string,
  kind: Kind,
  file: { path: string; name: string; contentType: string },
) =>
  Effect.gen(function* () {
    const local = Bun.file(file.path);
    const image = kind === "image";
    const allowed: readonly string[] = image ? imageTypes : issueFileTypes;
    if (
      local.size > (image ? 10 * 1024 * 1024 : maxIssueBytes) ||
      !allowed.includes(file.contentType)
    ) {
      return yield* Effect.fail(problem(400, "This file type or size is not supported."));
    }
    const bytes = Buffer.from(yield* storageOperation(() => local.arrayBuffer()));
    return yield* storeIssueMedia(member, ref, kind, file, bytes);
  });

function storeIssueMedia(
  member: Member,
  ref: string,
  kind: Kind,
  file: { name: string; contentType: string },
  bytes: Buffer,
  reuseOriginal = false,
) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const store = yield* Storage;
    if (!validContent(file.name, file.contentType, bytes)) {
      return yield* Effect.fail(problem(400, "The file does not match its name and media type."));
    }
    const sha256 = digest(bytes);
    const [row] = yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* lockIssues(tx, member);
        const issue = yield* readIssue(tx, member, ref);
        const { project } = yield* readProjectForWrite(tx, member, issue.projectId);
        if (issue.archivedAt || project.archivedAt)
          return yield* Effect.fail(
            problem(409, "Unarchive the issue and project before uploading files."),
          );
        if (reuseOriginal) {
          const existing = yield* tx
            .select()
            .from(uploads)
            .where(
              and(
                scope(member),
                eq(uploads.issueId, issue.id),
                eq(uploads.kind, kind),
                eq(uploads.uploadedById, member.id),
                eq(uploads.fileName, file.name),
                eq(uploads.contentType, file.contentType),
                eq(uploads.sha256, sha256),
                or(eq(uploads.state, "ready"), eq(uploads.state, "pending")),
              ),
            )
            .orderBy(sql`(${uploads.state} = 'ready') desc`, asc(uploads.createdAt))
            .limit(1);
          if (existing[0]?.state === "pending")
            return yield* Effect.fail(problem(409, "This attachment is already being saved."));
          if (existing.length) return existing;
        }
        return yield* tx
          .insert(uploads)
          .values({
            organisationId: member.organisationId,
            kind,
            uploadedById: member.id,
            issueId: issue.id,
            fileName: file.name,
            contentType: file.contentType,
            sizeBytes: bytes.length,
            sha256,
          })
          .returning();
      }),
    );
    if (!row) return yield* Effect.fail(problem(500, "The file could not be registered."));
    if (row.state === "ready") return row;
    const commit = commitBlob(db, store, row, bytes, member);
    if (!reuseOriginal) return yield* commit;
    return yield* commit.pipe(
      Effect.tapError(() => discardFailedIssueCopy(db, store, row).pipe(Effect.ignore)),
    );
  });
}

function discardFailedIssueCopy(db: Db, store: (typeof Storage)["Service"], row: Row) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      const filter = and(
        eq(uploads.organisationId, row.organisationId),
        eq(uploads.id, row.id),
        eq(uploads.state, "pending"),
      );
      const [pending] = yield* tx
        .select({ id: uploads.id })
        .from(uploads)
        .where(filter)
        .for("update");
      if (!pending) return;
      yield* storageOperation(() => store.delete(objectKey(row)));
      yield* tx.delete(uploads).where(filter);
    }),
  );
}

export const addImage = (member: Member, ref: string, file: Parameters<typeof addIssueMedia>[3]) =>
  Effect.map(addIssueMedia(member, ref, "image", file), (row) => imageDto(row, member));

export const addFile = (member: Member, ref: string, file: Parameters<typeof addIssueMedia>[3]) =>
  Effect.map(addIssueMedia(member, ref, "file", file), mediaDescriptor);

const readIssueMedia = (member: Member, id: string, kind?: Kind) =>
  Effect.gen(function* () {
    const db = yield* Database;
    const [row] = yield* db
      .select()
      .from(uploads)
      .where(
        and(
          scope(member),
          eq(uploads.id, id),
          kind ? eq(uploads.kind, kind) : or(eq(uploads.kind, "image"), eq(uploads.kind, "file")),
          eq(uploads.state, "ready"),
        ),
      );
    if (!row?.issueId) return yield* Effect.fail(problem(404, "Issue file not found."));
    yield* readIssue(db, member, row.issueId);
    return row;
  });

export const issueBytes = (member: Member, id: string, kind: Kind) =>
  Effect.flatMap(readIssueMedia(member, id, kind), readBytes);

/** An MCP image result is carried as an image block, separate from JSON tool results. */
export class MediaImage {
  constructor(
    readonly mimeType: string,
    readonly data: string,
  ) {}
}

export const viewImage = (member: Member, kind: "attachment" | "chatUpload", ref: string) =>
  Effect.gen(function* () {
    if (kind === "attachment" && !isUuid(ref))
      return yield* Effect.fail(problem(400, "Use an attachment media UUID."));
    const row =
      kind === "attachment"
        ? yield* readIssueMedia(member, ref)
        : yield* readChat(yield* Database, member, isUuid(ref) ? reference(ref) : ref);
    if (!imageTypes.some((type) => type === row.contentType))
      return yield* Effect.fail(problem(400, "Choose a PNG, JPEG, GIF or WebP image."));
    if (row.sizeBytes > 3_750_000)
      return yield* Effect.fail(
        problem(400, "For visual inspection, attach a preview of at most 3.75 MB."),
      );
    return yield* modelImage(row.contentType, yield* verifiedBytes(row));
  });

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

export const shareAttachment = (member: Member, mediaId: string, uploadId: string) =>
  Effect.gen(function* () {
    const row = yield* readIssueMedia(member, mediaId);
    const contentType = chatTypes.find((type) => type === row.contentType);
    if (!contentType)
      return yield* Effect.fail(problem(400, "This file type cannot be shared in chat."));
    return yield* storeChatUpload(
      member,
      { uploadId, fileName: row.fileName, contentType },
      Buffer.from(yield* verifiedBytes(row)),
      row.issueId,
    );
  });

export const attachChatUpload = (member: Member, issue: string, ref: string) =>
  Effect.gen(function* () {
    const row = yield* readChat(yield* Database, member, isUuid(ref) ? reference(ref) : ref);
    if (row.sizeBytes > maxIssueBytes || !issueFileTypes.includes(row.contentType))
      return yield* Effect.fail(
        problem(400, "This file type or size cannot be attached to an issue."),
      );
    const bytes = Buffer.from(yield* verifiedBytes(row));
    const file = { name: row.fileName, contentType: row.contentType };
    return mediaDescriptor(yield* storeIssueMedia(member, issue, "file", file, bytes, true));
  });

export const mediaTextRange = (
  member: Member,
  ref: string,
  kind: "attachment" | "chatUpload",
  offset: number,
  limit: number,
) =>
  Effect.gen(function* () {
    const row =
      kind === "attachment"
        ? yield* readIssueMedia(member, ref, "file")
        : yield* readChat(yield* Database, member, isUuid(ref) ? reference(ref) : ref);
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

export const deleteMedia = (member: Member, id: string, kind: Kind, recoverable = false) =>
  Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* lockIssues(tx, member);
        const filter = and(scope(member), eq(uploads.id, id), eq(uploads.kind, kind));
        const [row] = yield* tx.select().from(uploads).where(filter).for("update");
        if (!row || row.state === "pending")
          return yield* Effect.fail(problem(404, "Issue file not found."));
        const issue = yield* readIssue(tx, member, row.issueId!);
        yield* readProjectForWrite(tx, member, issue.projectId);
        if (row.state === "deleted" || (recoverable && row.state === "removed")) return false;
        const removal = (yield* mediaRemoval(tx, issue, [row.id]))(row.id);
        if (removal === "archived")
          return yield* Effect.fail(problem(409, "Unarchive the issue before deleting its files."));
        if (removal === "linked")
          return yield* Effect.fail(
            problem(409, "The file is referenced by an issue, comment or document."),
          );
        yield* tx
          .update(uploads)
          .set({ state: recoverable ? "removed" : "deleted" })
          .where(filter);
        return true;
      }),
    );
  });

export const restoreFile = (member: Member, reference: string, id: string) =>
  Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* lockIssues(tx, member);
        const issue = yield* readIssue(tx, member, reference);
        yield* readProjectForWrite(tx, member, issue.projectId);
        const filter = and(
          scope(member),
          eq(uploads.issueId, issue.id),
          eq(uploads.id, id),
          eq(uploads.kind, "file"),
        );
        const [row] = yield* tx.select().from(uploads).where(filter).for("update");
        if (!row || (row.state !== "removed" && row.state !== "ready"))
          return yield* Effect.fail(problem(404, "Issue attachment not found."));
        if (row.state === "ready") return false;
        if (issue.archivedAt)
          return yield* Effect.fail(
            problem(409, "Unarchive the issue before restoring attachments."),
          );
        yield* tx.update(uploads).set({ state: "ready" }).where(filter);
        return true;
      }),
    );
  });

export const purgeUploads = Effect.gen(function* () {
  const db = yield* Database;
  const store = yield* Storage;
  const pendingCutoff = new Date(Date.now() - 3_600_000);
  const expired = yield* db
    .select()
    .from(uploads)
    .where(
      and(
        isNull(uploads.purgedAt),
        or(
          eq(uploads.state, "deleted"),
          lt(uploads.expiresAt, new Date()),
          and(eq(uploads.state, "pending"), lt(uploads.createdAt, pendingCutoff)),
        ),
      ),
    )
    .orderBy(asc(uploads.createdAt))
    .limit(100);
  yield* Effect.forEach(
    expired,
    (row) =>
      storageOperation(() => store.delete(objectKey(row))).pipe(
        Effect.flatMap(() =>
          db
            .update(uploads)
            .set({ state: "deleted", purgedAt: sql`now()` })
            .where(and(eq(uploads.organisationId, row.organisationId), eq(uploads.id, row.id))),
        ),
        Effect.catch(() => Effect.logWarning("An expired or deleted file could not be purged.")),
      ),
    { discard: true },
  );
});
