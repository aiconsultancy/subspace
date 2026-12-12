import { Effect } from "effect";
import { imageTypes } from "./file-validation";
import { type Member } from "./identity";
import {
  issueFileTypes,
  maxIssueBytes,
  readBytes,
  shortReference,
  storeReservedFile,
  textRange,
  type UploadedFile,
  uploadedBytes,
  uuidFromShortReference,
  viewableImage,
  withStores,
} from "./media";
import type { ProjectAttachmentInput, ProjectAttachmentQuery } from "./media-contract";
import { byKey, page } from "./paging";
import { problem } from "./problems";
import { person } from "./projects";
import type { uploads } from "./schema";
import type { MediaReadStore, ProjectRow } from "./stores/media-reads/contract";
import type { MediaWriteStore } from "./stores/media-writes/contract";
import { pageBytes, textPage } from "./text-page";
import { dateTime, isUuid } from "./validation";

type Row = typeof uploads.$inferSelect;

/** The prefix of a project attachment's short reference, such as `ATT-AAECAwQFBgcICQoLDA0ODw`. */
export const projectAttachmentReferencePrefix = "ATT-";

/** The short reference a person can paste into chat for an agent to resolve. */
export const projectAttachmentReference = (id: string) =>
  shortReference(projectAttachmentReferencePrefix, id);

/** The attachment ID a UUID or short reference names, or null for anything else. */
export function projectAttachmentId(value: string) {
  if (isUuid(value)) return value.toLowerCase();
  return uuidFromShortReference(projectAttachmentReferencePrefix, value);
}

const projectAttachmentUrl = (row: Row) =>
  `/api/v1/projects/${row.projectId}/attachments/${row.id}/content`;

function projectAttachmentDto(row: Row, uploader: Member, project: Pick<ProjectRow, "archivedAt">) {
  return {
    id: row.id,
    reference: projectAttachmentReference(row.id),
    projectId: row.projectId!,
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    url: projectAttachmentUrl(row),
    uploadedBy: person(uploader)!,
    createdAt: dateTime(row.createdAt),
    removal: project.archivedAt ? ("archived" as const) : ("available" as const),
  };
}

/** Newest first sorts by the time remaining to the latest representable instant, then by ID. */
const newestKey = (row: Row) =>
  `${String(Number.MAX_SAFE_INTEGER - row.createdAt.valueOf()).padStart(16, "0")}:${row.id}`;
const oldestKey = (row: Row) => `${dateTime(row.createdAt)}:${row.id}`;

export const listProjectAttachmentsWith = (
  media: MediaReadStore,
  member: Member,
  reference: string,
  query: typeof ProjectAttachmentQuery.Type,
) =>
  Effect.gen(function* () {
    const uploadedById =
      query.uploadedBy === undefined
        ? undefined
        : query.uploadedBy === "me"
          ? member.id
          : query.uploadedBy.toLowerCase();
    const order = query.order ?? "newest";
    const key = order === "newest" ? newestKey : oldestKey;
    return yield* media.projectMedia(member, reference, { uploadedById }, ({ project, rows }) =>
      Effect.gen(function* () {
        if (!project) return yield* Effect.fail(problem(404, "Project not found."));
        const sorted = [...rows].sort(byKey(({ upload }) => key(upload)));
        const { items, nextCursor } = yield* page(
          sorted,
          { org: member.organisationId, project: project.id, uploadedById, order },
          ({ upload }) => key(upload),
          query.limit,
          query.cursor,
        );
        return {
          items: items.map(({ upload, uploader }) =>
            projectAttachmentDto(upload, uploader, project),
          ),
          nextCursor,
        };
      }),
    );
  });

export const listProjectAttachments = (
  member: Member,
  reference: string,
  query: typeof ProjectAttachmentQuery.Type,
) => withStores(({ reads }) => listProjectAttachmentsWith(reads, member, reference, query));

/**
 * One ready attachment of a project the member can read, by attachment UUID or short reference.
 * The project is resolved first, so neither form reveals a file in a project the member cannot see.
 */
function readProjectAttachment(
  media: MediaReadStore,
  member: Member,
  reference: string,
  attachment: string,
) {
  const id = projectAttachmentId(attachment);
  if (!id)
    return Effect.flatMap(media.readableProject(member, reference), (project) =>
      Effect.fail(problem(404, project ? "Project attachment not found." : "Project not found.")),
    );
  return media.projectMedia(member, reference, { id }, ({ project, rows }) => {
    if (!project) return Effect.fail(problem(404, "Project not found."));
    const [row] = rows;
    if (!row) return Effect.fail(problem(404, "Project attachment not found."));
    return Effect.succeed({ ...row, project });
  });
}

export const projectAttachmentWith = (
  media: MediaReadStore,
  member: Member,
  reference: string,
  attachment: string,
) =>
  Effect.map(readProjectAttachment(media, member, reference, attachment), (found) =>
    projectAttachmentDto(found.upload, found.uploader, found.project),
  );

export const projectAttachment = (member: Member, reference: string, attachment: string) =>
  withStores(({ reads }) => projectAttachmentWith(reads, member, reference, attachment));

export const projectAttachmentBytes = (member: Member, reference: string, attachment: string) =>
  withStores(({ reads }) =>
    Effect.flatMap(readProjectAttachment(reads, member, reference, attachment), ({ upload }) =>
      readBytes(upload),
    ),
  );

/**
 * Reads a project attachment for a model: a UTF-8 page of a text-bearing file (plain text,
 * Markdown, DOCX, XLSX or PDF), or an image as native image content.
 */
export const readProjectAttachmentContentWith = (
  media: MediaReadStore,
  member: Member,
  reference: string,
  attachment: string,
  offset: number,
) =>
  Effect.gen(function* () {
    const { upload } = yield* readProjectAttachment(media, member, reference, attachment);
    if (imageTypes.some((type) => type === upload.contentType)) {
      if (offset) return yield* Effect.fail(problem(400, "An image is read whole, from offset 0."));
      return yield* viewableImage(upload);
    }
    const { bytes, size, truncated } = yield* textRange(upload, offset, pageBytes + 1);
    const text = yield* textPage(bytes, size, offset, null);
    return {
      attachment: {
        id: upload.id,
        reference: projectAttachmentReference(upload.id),
        fileName: upload.fileName,
        contentType: upload.contentType,
        sizeBytes: upload.sizeBytes,
        sha256: upload.sha256,
      },
      text: text.text,
      offset: text.offset,
      nextOffset: text.nextOffset,
      ...(truncated === undefined ? {} : { truncated }),
    };
  });

export const readProjectAttachmentContent = (
  member: Member,
  reference: string,
  attachment: string,
  offset: number,
) =>
  withStores(({ reads }) =>
    readProjectAttachmentContentWith(reads, member, reference, attachment, offset),
  );

/**
 * The one way a file becomes a project attachment, whichever client sent its bytes: the issue
 * file types and size limit, the content check against its name and type, then the reservation,
 * blob write and publication under the project's write rules.
 */
export function storeProjectAttachment(
  writes: MediaWriteStore,
  member: Member,
  reference: string,
  file: { readonly name: string; readonly contentType: string },
  bytes: Buffer,
) {
  return Effect.gen(function* () {
    if (bytes.length > maxIssueBytes || !issueFileTypes.includes(file.contentType))
      return yield* Effect.fail(problem(400, "This file type or size is not supported."));
    return yield* storeReservedFile(
      {
        reserve: (reserved) => writes.reserveProject(member, reference, reserved),
        publish: (row) => writes.publish(member, row),
        stateOf: writes.stateOf,
        discardPending: writes.discardPending,
      },
      file,
      bytes,
      // Finish or release the reservation if the caller disconnects during the blob write.
      { settle: true },
    );
  });
}

/** Publication checked that the project is active, so a new attachment is available for removal. */
const uploadedAttachment = (member: Member, row: Row) =>
  projectAttachmentDto(row, member, { archivedAt: null });

export const addProjectAttachmentWith = (
  writes: MediaWriteStore,
  member: Member,
  reference: string,
  file: UploadedFile,
) =>
  Effect.gen(function* () {
    const bytes = yield* uploadedBytes(file, issueFileTypes, maxIssueBytes);
    const row = yield* storeProjectAttachment(writes, member, reference, file, bytes);
    return uploadedAttachment(member, row);
  });

export const addProjectAttachment = (member: Member, reference: string, file: UploadedFile) =>
  withStores(({ writes }) => addProjectAttachmentWith(writes, member, reference, file));

export const createProjectAttachmentWith = (
  writes: MediaWriteStore,
  member: Member,
  reference: string,
  input: typeof ProjectAttachmentInput.Type,
) =>
  Effect.gen(function* () {
    const bytes = Buffer.from(input.base64, "base64");
    if (bytes.toString("base64") !== input.base64)
      return yield* Effect.fail(problem(400, "Supply canonical base64 file bytes."));
    const file = { name: input.fileName, contentType: input.contentType };
    const row = yield* storeProjectAttachment(writes, member, reference, file, bytes);
    return uploadedAttachment(member, row);
  });

export const createProjectAttachment = (
  member: Member,
  reference: string,
  input: typeof ProjectAttachmentInput.Type,
) => withStores(({ writes }) => createProjectAttachmentWith(writes, member, reference, input));

export const deleteProjectAttachmentWith = (
  writes: MediaWriteStore,
  member: Member,
  reference: string,
  attachment: string,
) => {
  const id = projectAttachmentId(attachment);
  return id
    ? writes.removeProject(member, reference, id)
    : Effect.fail(problem(404, "Project attachment not found."));
};

export const deleteProjectAttachment = (member: Member, reference: string, attachment: string) =>
  withStores(({ writes }) => deleteProjectAttachmentWith(writes, member, reference, attachment));
