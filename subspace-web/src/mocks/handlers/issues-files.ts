/**
 * The files attached to an issue: the sample files of its project
 * (`fixtures/files.ts`) on the issues that carry them, and files added in
 * this session. Files are added, removed (they can be restored) and
 * restored as the API does it. Their bytes are served by `files.ts`.
 */
import { HttpResponse, http } from "msw";

import {
  attachmentPolicy,
  attachmentType,
} from "@/lib/files/attachment-rules.ts";
import {
  designImages,
  sampleAttachment,
  sampleAttachments,
  sampleFileUrl,
  sampleFiles,
} from "@/mocks/fixtures/files.ts";
import { people, personOf } from "@/mocks/fixtures/people.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { onMockReset } from "@/mocks/state.ts";

import {
  canEdit,
  findIssue,
  issueById,
  issueByKey,
  issueStore,
  keyOf,
  nextId,
} from "./issues-store.ts";

import type { Attachment } from "@/components/content/types.ts";
import type { IssueRecord } from "./issues-store.ts";

/** The issues that carry their project's sample files. */
const carriers: Readonly<Record<string, string>> = {
  "PLAT-31": "PLAT",
  "MOB-3": "MOB",
};

/** A file added in this session, with its bytes. */
export interface AddedFile {
  readonly issueId: string;
  readonly attachment: Attachment;
  readonly bytes: Uint8Array;
}

let added: AddedFile[] = [];
let removed = new Set<string>();

onMockReset(() => {
  added = [];
  removed = new Set();
});

const missingIssue =
  "This issue isn't available. It doesn't exist, or you don't have access to it.";

/** True for a removed file, which `files.ts` no longer serves. */
export function isRemoved(id: string) {
  return removed.has(id);
}

/** A file added in this session, for `files.ts` to serve. */
export function addedFile(id: string) {
  return added.find((file) => file.attachment.mediaId === id);
}

/**
 * True when a text links to the file as the API recognises it: by its
 * address or a media reference, quoted or not.
 */
function references(text: string, id: string) {
  return [
    `/api/v1/issues/attachments/${id}`,
    `subspace-media:${id}`,
    `nett-media:${id}`,
  ].some((link) => text.includes(link));
}

/**
 * True when the issue's description or one of its comments links to the
 * file. A seeded comment's `mediaIds` stand for the links its stored text
 * would hold; a comment posted or edited here is read for them.
 */
function isLinked(issue: IssueRecord, id: string) {
  return (
    references(issue.description ?? "", id) ||
    issueStore().comments.some(
      (comment) =>
        comment.issueId === issue.id &&
        comment.deletedAt === null &&
        (comment.mediaIds.includes(id) || references(comment.body, id)),
    )
  );
}

/**
 * A file as the attachment routes list it: always a file (a PNG added
 * through them is one), and whether it can be removed.
 */
function listed(issue: IssueRecord, file: Attachment): Attachment {
  let removal: Attachment["removal"] = "available";

  if (issue.archivedAt !== null) removal = "archived";
  else if (isLinked(issue, file.mediaId)) removal = "linked";

  return { ...file, kind: "file", removal };
}

/** Every file of the issue, removed ones included. */
function filesOf(issue: IssueRecord): Attachment[] {
  const projectKey = carriers[keyOf(issue)];

  return [
    ...(projectKey === undefined ? [] : sampleAttachments(projectKey)),
    ...added
      .filter((file) => file.issueId === issue.id)
      .map((file) => file.attachment),
  ].map((file) => listed(issue, file));
}

/** The issue a file belongs to, and the file. */
function fileById(id: string) {
  const sample = sampleFiles.find(
    (file) => file.id === id && file.area === "attachments",
  );

  if (sample) {
    const key = Object.keys(carriers).find(
      (carrier) => carriers[carrier] === sample.projectKey,
    );

    return {
      issue: issueByKey(key ?? ""),
      attachment: sampleAttachment(sample),
    };
  }

  const file = added.find((item) => item.attachment.mediaId === id);

  return (
    file && { issue: issueById(file.issueId), attachment: file.attachment }
  );
}

/** Why the persona may not change the issue's files, or null. */
function writeRefusal(issue: IssueRecord, whenArchived: string) {
  if (!canEdit(issue.projectKey))
    return problem(403, "You do not have permission to do that.");

  if (issue.archivedAt !== null) return problem(409, whenArchived);

  return null;
}

/** The new attachment, or the API's refusal of the file. */
function attachmentFrom(file: File, bytes: Uint8Array): Attachment | Response {
  const type = attachmentType(file.name);

  if (type === undefined || file.size > attachmentPolicy.maxBytes)
    return problem(400, "This file type or size is not supported.");

  if (file.type !== type || bytes.length === 0)
    return problem(400, "The file does not match its name and media type.");

  const id = nextId();

  return {
    mediaId: id,
    version: 1,
    kind: "file",
    fileName: file.name,
    contentType: type,
    sizeBytes: bytes.length,
    // Not a real digest: the mock never checks it.
    sha256: id.replaceAll("-", "").padEnd(64, "0"),
    url: `/api/v1/issues/attachments/${id}`,
    expiresAt: null,
    publicFileId: id,
    removal: "available",
  };
}

export const handlers = [
  http.get<{ reference: string }>(
    "*/api/v1/issues/:reference/images",
    mockRoute(({ params, request }) => {
      const issue = findIssue(params.reference);

      if (!issue) return problem(404, missingIssue);

      const files =
        keyOf(issue) === "PLAT-12"
          ? designImages
          : sampleFiles.filter(
              (item) =>
                item.area === "media" &&
                carriers[keyOf(issue)] === item.projectKey &&
                !designImages.includes(item),
            );

      return pageResponse(
        files.map((file) => ({
          id: file.id,
          issueId: issue.id,
          url: sampleFileUrl(file),
          fileName: file.fileName,
          contentType: file.contentType,
          sizeBytes: file.sizeBytes,
          sha256: sampleAttachment(file).sha256,
          createdAt: "2026-11-28T12:00:00Z",
          uploadedBy: personOf(people.ada),
          relayedCrew: null,
        })),
        new URL(request.url),
      );
    }),
  ),
  http.get(
    "*/api/v1/issues/:reference/attachments",
    mockRoute(({ params, request }) => {
      const issue = findIssue(String(params["reference"]));

      if (!issue) return problem(404, missingIssue);

      return pageResponse(
        filesOf(issue).filter((file) => !removed.has(file.mediaId)),
        new URL(request.url),
      );
    }),
  ),
  http.get(
    "*/api/v1/issues/:reference/attachments/removed",
    mockRoute(({ params, request }) => {
      const issue = findIssue(String(params["reference"]));

      if (!issue) return problem(404, missingIssue);

      return pageResponse(
        filesOf(issue).filter((file) => removed.has(file.mediaId)),
        new URL(request.url),
      );
    }),
  ),
  http.post(
    "*/api/v1/issues/:reference/attachments",
    mockRoute(async ({ params, request }) => {
      const issue = findIssue(String(params["reference"]));

      if (!issue) return problem(404, missingIssue);

      const refusal = writeRefusal(
        issue,
        "Unarchive the issue and project before uploading files.",
      );

      if (refusal) return refusal;

      const form = await request.formData();
      const file = form.get("file");

      if (file === null || typeof file === "string")
        return problem(400, "Choose a file to upload.");

      const bytes = new Uint8Array(await file.arrayBuffer());
      const attachment = attachmentFrom(file, bytes);

      if (attachment instanceof Response) return attachment;

      added.push({ issueId: issue.id, attachment, bytes });

      return HttpResponse.json(attachment, { status: 201 });
    }),
  ),
  http.post(
    "*/api/v1/issues/attachments/:id/remove",
    mockRoute(({ params }) => {
      const found = fileById(String(params["id"]));

      if (!found?.issue || !findIssue(found.issue.id))
        return problem(404, "Issue file not found.");

      const refusal = writeRefusal(
        found.issue,
        "Unarchive the issue before deleting its files.",
      );

      if (refusal) return refusal;

      if (removed.has(found.attachment.mediaId))
        return HttpResponse.json(false);

      if (isLinked(found.issue, found.attachment.mediaId))
        return problem(
          409,
          "The file is referenced by an issue, comment or document.",
        );

      removed.add(found.attachment.mediaId);

      return HttpResponse.json(true);
    }),
  ),
  http.post(
    "*/api/v1/issues/:reference/attachments/:id/restore",
    mockRoute(({ params }) => {
      const issue = findIssue(String(params["reference"]));

      if (!issue) return problem(404, missingIssue);

      const refusal = writeRefusal(
        issue,
        "Unarchive the issue before restoring attachments.",
      );

      if (refusal) return refusal;

      const id = String(params["id"]);

      if (!filesOf(issue).some((file) => file.mediaId === id))
        return problem(404, "Issue attachment not found.");

      return HttpResponse.json(removed.delete(id));
    }),
  ),
];
