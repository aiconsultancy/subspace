import { Effect } from "effect";
import { imageTypes, issueFileTypes, maxIssueBytes } from "./file-validation";
import { type Member } from "./identity";
import { mediaDescriptor } from "./issue-media";
import {
  canonicalBase64,
  readBytes,
  storeReservedFile,
  type UploadedFile,
  uploadedBytes,
  verifiedBytes,
  viewableImage,
  withStores,
} from "./media";
import type { AttachmentInput, ProjectAttachmentQuery } from "./media-contract";
import { ascendingTimeKey, byKey, descendingTimeKey, page } from "./paging";
import { problem } from "./problems";
import { person } from "./projects";
import type { uploads } from "./schema";
import {
  projectAttachmentReferencePrefix,
  shortReference,
  uuidFromShortReference,
} from "./short-reference";
import type { MediaReadStore, ProjectRow } from "./stores/media-reads/contract";
import type { MediaWriteStore } from "./stores/media-writes/contract";
import { projectAttachmentNotFound } from "./stores/media-writes/project-policy";
import { inNamedProject } from "./stores/project-lookup/lookup";
import { storedFilePage } from "./text-page";
import { dateTime, isUuid } from "./validation";

type Row = typeof uploads.$inferSelect;
type Removal = "available" | "archived";

/** The short reference a person can paste into chat for an agent to resolve. */
export const projectAttachmentReference = (id: string) =>
  shortReference(projectAttachmentReferencePrefix, id);

/** The attachment ID a UUID or short reference names, or null for anything else. */
export function projectAttachmentId(value: string) {
  if (isUuid(value)) return value.toLowerCase();
  return uuidFromShortReference(projectAttachmentReferencePrefix, value);
}

/** Whether the project's files can be deleted now: only while the project is active. */
const removalOf = (project: Pick<ProjectRow, "archivedAt">): Removal =>
  project.archivedAt ? "archived" : "available";

function projectAttachmentDto(row: Row, uploader: Member, removal: Removal) {
  return {
    id: row.id,
    reference: projectAttachmentReference(row.id),
    projectId: row.projectId!,
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    url: `/api/v1/projects/${row.projectId}/attachments/${row.id}/content`,
    uploadedBy: person(uploader)!,
    ...(row.relayedCrew && { relayedCrew: row.relayedCrew }),
    createdAt: dateTime(row.createdAt),
    removal,
  };
}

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
    const timeKey = order === "newest" ? descendingTimeKey : ascendingTimeKey;
    const key = ({ upload }: { upload: Row }) => timeKey(upload.createdAt, upload.id);
    return yield* media.projectMedia(member, reference, { uploadedById }, ({ project, rows }) =>
      Effect.gen(function* () {
        if (!project) return yield* Effect.fail(problem(404, "Project not found."));
        const { items, nextCursor } = yield* page(
          [...rows].sort(byKey(key)),
          { org: member.organisationId, project: project.id, uploadedById, order },
          key,
          query.limit,
          query.cursor,
        );
        const removal = removalOf(project);
        return {
          items: items.map(({ upload, uploader }) =>
            projectAttachmentDto(upload, uploader, removal),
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
 * One ready project file, found by its UUID or short reference and then authorised by its own
 * project. A named project must own the file. Neither form reveals a file in a project the member
 * cannot read.
 */
function readProjectFile(
  media: MediaReadStore,
  member: Member,
  attachment: string,
  reference?: string,
) {
  return Effect.gen(function* () {
    const id = projectAttachmentId(attachment);
    const found = id ? yield* media.projectFile(member, id) : undefined;
    if (!found || !inNamedProject(found.project, reference))
      return yield* projectAttachmentNotFound;
    return found;
  });
}

export const projectAttachmentWith = (
  media: MediaReadStore,
  member: Member,
  attachment: string,
  reference?: string,
) =>
  Effect.map(readProjectFile(media, member, attachment, reference), (found) =>
    projectAttachmentDto(found.upload, found.uploader, removalOf(found.project)),
  );

export const projectAttachment = (member: Member, attachment: string, reference?: string) =>
  withStores(({ reads }) => projectAttachmentWith(reads, member, attachment, reference));

/** Copy a readable project file to an issue without exposing the source bytes to the client. */
export const importProjectAttachment = (member: Member, issue: string, attachment: string) =>
  withStores(({ reads, writes }) =>
    Effect.gen(function* () {
      const target = yield* reads.readableIssue(member, issue);
      if (!target) return yield* Effect.fail(problem(404, "Issue not found."));
      const { upload } = yield* readProjectFile(reads, member, attachment, target.projectId);
      if (
        upload.sizeBytes > maxIssueBytes ||
        !issueFileTypes.some((type) => type === upload.contentType)
      )
        return yield* Effect.fail(
          problem(400, "This file type or size cannot be attached to an issue."),
        );
      const bytes = Buffer.from(yield* verifiedBytes(upload, true));
      const row = yield* storeReservedFile(
        {
          reserve: (file) => writes.reserve(member, target.id, "file", file, true, upload.id),
          publish: (pending) => writes.publish(member, pending, upload.id),
          cleanup: writes.cleanup,
        },
        { name: upload.fileName, contentType: upload.contentType },
        bytes,
        { finishOnDisconnect: true },
      );
      return mediaDescriptor(row);
    }),
  );

export const projectAttachmentBytes = (member: Member, attachment: string, reference?: string) =>
  withStores(({ reads }) =>
    Effect.flatMap(readProjectFile(reads, member, attachment, reference), ({ upload }) =>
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
  attachment: string,
  offset: number,
  reference?: string,
) =>
  Effect.gen(function* () {
    const { upload } = yield* readProjectFile(media, member, attachment, reference);
    if (imageTypes.some((type) => type === upload.contentType)) {
      if (offset) return yield* Effect.fail(problem(400, "An image is read whole, from offset 0."));
      return yield* viewableImage(upload);
    }
    const { fileName, contentType, sizeBytes, sha256 } = upload;
    return {
      attachment: {
        id: upload.id,
        reference: projectAttachmentReference(upload.id),
        fileName,
        contentType,
        sizeBytes,
        sha256,
      },
      ...(yield* storedFilePage(upload, offset)),
    };
  });

export const readProjectAttachmentContent = (
  member: Member,
  attachment: string,
  offset: number,
  reference?: string,
) =>
  withStores(({ reads }) =>
    readProjectAttachmentContentWith(reads, member, attachment, offset, reference),
  );

/**
 * The one way a file becomes a project attachment, whichever client sent its bytes: the content
 * check against its name and type, then the reservation, blob write and publication under the
 * project's write rules. Each entry point has already checked the type and size.
 */
function storeProjectAttachment(
  writes: MediaWriteStore,
  member: Member,
  reference: string,
  file: { readonly name: string; readonly contentType: string },
  bytes: Buffer,
  { reuseOriginal }: { readonly reuseOriginal: boolean },
) {
  return Effect.map(
    storeReservedFile(
      {
        reserve: (reserved) => writes.reserveProject(member, reference, reserved, reuseOriginal),
        publish: (row) => writes.publishProject(member, row),
        cleanup: writes.cleanup,
      },
      file,
      bytes,
      // Finish or release the reservation if the caller disconnects during the blob write.
      { finishOnDisconnect: true },
    ),
    // Reservation and publication checked that the project is active, so the file can be deleted.
    (row) => projectAttachmentDto(row, member, "available"),
  );
}

export const addProjectAttachmentWith = (
  writes: MediaWriteStore,
  member: Member,
  reference: string,
  file: UploadedFile,
) =>
  Effect.flatMap(uploadedBytes(file, issueFileTypes, maxIssueBytes), (bytes) =>
    storeProjectAttachment(writes, member, reference, file, bytes, { reuseOriginal: false }),
  );

export const addProjectAttachment = (member: Member, reference: string, file: UploadedFile) =>
  withStores(({ writes }) => addProjectAttachmentWith(writes, member, reference, file));

/**
 * Adds a file an MCP client sent. The schema allows its type and bounds its base64 well below the
 * upload limit; the decoded size check keeps the store's limit whatever the schema allows. A retry
 * of the same file by the same member returns the file it already added.
 */
export const createProjectAttachmentWith = (
  writes: MediaWriteStore,
  member: Member,
  reference: string,
  input: AttachmentInput,
) =>
  Effect.gen(function* () {
    const bytes = yield* canonicalBase64(input.base64);
    if (bytes.length > maxIssueBytes)
      return yield* Effect.fail(problem(400, "This file type or size is not supported."));
    const file = { name: input.fileName, contentType: input.contentType };
    return yield* storeProjectAttachment(writes, member, reference, file, bytes, {
      reuseOriginal: true,
    });
  });

export const createProjectAttachment = (
  member: Member,
  reference: string,
  input: AttachmentInput,
) => withStores(({ writes }) => createProjectAttachmentWith(writes, member, reference, input));

export const deleteProjectAttachmentWith = (
  writes: MediaWriteStore,
  member: Member,
  attachment: string,
  reference?: string,
) => {
  const id = projectAttachmentId(attachment);
  return id ? writes.removeProject(member, id, reference) : projectAttachmentNotFound;
};

export const deleteProjectAttachment = (member: Member, attachment: string, reference?: string) =>
  withStores(({ writes }) => deleteProjectAttachmentWith(writes, member, attachment, reference));
