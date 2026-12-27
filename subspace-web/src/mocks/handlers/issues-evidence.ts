/** Issue evidence and its screenshot bytes, scoped separately from issue files. */
import { HttpResponse, http } from "msw";

import { issueEvidenceFieldNames } from "@/integrations/issues/evidence-fields.ts";
import {
  checkAttachment,
  evidenceScreenshotPolicy,
  maxIssueEvidenceImages,
} from "@/lib/files/attachment-rules.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { mockBuildMarker } from "@/mocks/markers.ts";

import {
  checkVersion,
  issueEvidenceFields,
  objectBody,
} from "./issues-evidence-input.ts";
import {
  entries,
  entryOn,
  evidenceAuthor,
  evidenceDto,
  evidenceRequest,
  evidenceRequests,
  keyedScreenshotOwners,
  recordChange,
  screenshots,
  writeRefusal,
} from "./issues-evidence-store.ts";
import { findIssue, nextId } from "./issues-store.ts";

import type {
  IssueEvidence,
  IssueEvidenceImage,
} from "@/integrations/issues/types.ts";
import type { IssueRecord } from "./issues-store.ts";

const listPath = "*/api/v1/issues/:reference/evidence";
const entryPath = `${listPath}/:evidenceId`;
const imagesPath = `${entryPath}/images`;
const imagePath = `${imagesPath}/:mediaId`;

function issueMissing() {
  return problem(404, "Issue not found.", {
    type: "urn:subspace:problem:issue-not-found",
  });
}

function entryMissing() {
  return problem(404, "Evidence not found.", {
    type: "urn:subspace:problem:evidence-not-found",
  });
}

function imageMissing() {
  return problem(404, "Evidence screenshot not found.", {
    type: "urn:subspace:problem:evidence-image-not-found",
  });
}

function removed(detail: string) {
  return problem(410, detail, {
    type: "urn:subspace:problem:evidence-removed",
  });
}

function uploadReply(
  issue: IssueRecord,
  entry: IssueEvidence,
  image: IssueEvidenceImage,
) {
  return HttpResponse.json(
    {
      ...image,
      mediaRevision: entry.mediaRevision,
      media: evidenceDto(issue, entry).media,
    },
    { status: 201 },
  );
}

function saveEntry(
  body: Record<string, unknown> | null,
  issue: IssueRecord,
  entry?: IssueEvidence,
) {
  if (!body) return problem(400, "Send a JSON object.");

  const refusal = writeRefusal(issue, entry);

  if (refusal) return refusal;

  if (entry) {
    const stale = checkVersion(body, entry);

    if (stale) return stale;

    if (!issueEvidenceFieldNames.some((key) => key in body))
      return problem(400, "Supply a field to change.");
  }

  const fields = issueEvidenceFields(body, entry);

  if (fields instanceof Response) return fields;

  const key =
    entry === undefined ? evidenceRequest(body["idempotencyKey"]) : undefined;

  if (key instanceof Response) return key;

  const replayId = key === undefined ? undefined : evidenceRequests.get(key);

  if (replayId !== undefined) {
    const saved = entries.get(replayId);
    const savedIssue = saved && findIssue(saved.issueId);

    return saved && savedIssue
      ? (writeRefusal(savedIssue) ??
          HttpResponse.json(evidenceDto(savedIssue, saved), { status: 201 }))
      : removed("The evidence this request added has since been removed.");
  }

  if (
    entry &&
    issueEvidenceFieldNames.every((field) => entry[field] === fields[field])
  )
    return HttpResponse.json(evidenceDto(issue, entry));

  const now = new Date().toISOString();
  const person = evidenceAuthor();

  const saved: IssueEvidence = entry
    ? {
        ...entry,
        ...fields,
        updatedAt: now,
        updatedBy: person,
        version: entry.version + 1,
      }
    : {
        ...fields,
        id: nextId(),
        issueId: issue.id,
        media: [],
        mediaRevision: 0,
        createdAt: now,
        updatedAt: now,
        createdBy: person,
        updatedBy: null,
        relayedCrew: null,
        source: "rest",
        version: 1,
        canEdit: true,
      };

  entries.set(saved.id, saved);

  if (key !== undefined) evidenceRequests.set(key, saved.id);
  recordChange(issue, saved, entry ? "evidence.edited" : "evidence.added");

  return HttpResponse.json(evidenceDto(issue, saved), {
    status: entry ? 200 : 201,
  });
}

async function uploadImage(
  issue: IssueRecord,
  evidenceId: string,
  request: Request,
) {
  const form = await request.formData().catch(() => null);
  const file = form?.get("file");

  if (file === undefined || file === null || typeof file === "string")
    return problem(400, "Choose a file to upload.");

  const checked = checkAttachment(file, evidenceScreenshotPolicy);

  if (!checked.accepted || checked.type !== file.type)
    return problem(400, "This file type or size is not supported.");

  const bytes = new Uint8Array(await file.arrayBuffer());
  const entry = entryOn(issue, evidenceId);

  const idempotencyKey = form?.get("idempotencyKey");
  const key = evidenceRequest(idempotencyKey, evidenceId);

  if (key instanceof Response) return key;

  const replayId = key === undefined ? undefined : evidenceRequests.get(key);

  if (replayId !== undefined) {
    const saved = entry?.media.find(({ id }) => id === replayId);

    return saved && entry
      ? uploadReply(issue, entry, saved)
      : removed("The screenshot this request uploaded has since been removed.");
  }

  if (!entry) return entryMissing();

  const refusal = writeRefusal(issue, entry);

  if (refusal) return refusal;

  if (entry.media.length >= maxIssueEvidenceImages)
    return problem(
      409,
      `An evidence entry can have at most ${maxIssueEvidenceImages} screenshots.`,
    );

  const id = nextId();

  const image: IssueEvidenceImage = {
    id,
    fileName: file.name,
    contentType: checked.type,
    sizeBytes: bytes.length,
    sha256: mockBuildMarker,
    url: `/api/v1/issues/${issue.id}/evidence/${entry.id}/images/${id}`,
  };

  if (key !== undefined) {
    evidenceRequests.set(key, id);
    keyedScreenshotOwners.set(id, evidenceAuthor().userId);
  }

  const published =
    typeof idempotencyKey === "string" ? { ...image, idempotencyKey } : image;

  screenshots.set(id, () => bytes);

  const updated = {
    ...entry,
    media: [...entry.media, published],
    mediaRevision: entry.mediaRevision + 1,
  };

  entries.set(entry.id, updated);
  recordChange(issue, entry, "evidence.edited", { addedMediaId: id });

  return uploadReply(issue, updated, published);
}

export const handlers = [
  http.get(
    listPath,
    mockRoute(({ params, request }) => {
      const issue = findIssue(String(params["reference"]));

      if (!issue) return issueMissing();

      const items = Array.from(entries.values())
        .toReversed()
        .filter((entry) => entry.issueId === issue.id)
        .map((entry) => evidenceDto(issue, entry));

      return pageResponse(items, new URL(request.url));
    }),
  ),
  http.post(
    listPath,
    mockRoute(async ({ params, request }) => {
      const body = await objectBody(request);
      const issue = findIssue(String(params["reference"]));

      return issue ? saveEntry(body, issue) : issueMissing();
    }),
  ),
  http.get(
    entryPath,
    mockRoute(({ params }) => {
      const issue = findIssue(String(params["reference"]));
      const entry = issue && entryOn(issue, String(params["evidenceId"]));

      if (!issue) return issueMissing();

      return entry
        ? HttpResponse.json(evidenceDto(issue, entry))
        : entryMissing();
    }),
  ),
  http.patch(
    entryPath,
    mockRoute(async ({ params, request }) => {
      const body = await objectBody(request);
      const issue = findIssue(String(params["reference"]));
      const entry = issue && entryOn(issue, String(params["evidenceId"]));

      if (!issue) return issueMissing();

      return entry ? saveEntry(body, issue, entry) : entryMissing();
    }),
  ),
  http.post(
    `${entryPath}/remove`,
    mockRoute(async ({ params, request }) => {
      const body = await objectBody(request);
      const issue = findIssue(String(params["reference"]));
      const entry = issue && entryOn(issue, String(params["evidenceId"]));

      if (!issue) return issueMissing();

      if (!entry) return entryMissing();

      const refusal =
        writeRefusal(issue, entry) ??
        (body
          ? checkVersion(body, entry)
          : problem(400, "Send a JSON object."));

      if (refusal) return refusal;

      entries.delete(entry.id);

      for (const { id } of entry.media) screenshots.delete(id);
      recordChange(issue, entry, "evidence.removed");

      return HttpResponse.json({
        ...entry,
        version: entry.version + 1,
        media: [],
        mediaRevision: entry.mediaRevision + entry.media.length,
        canEdit: false,
      });
    }),
  ),
  http.post(
    imagesPath,
    mockRoute(async ({ params, request }) => {
      const issue = findIssue(String(params["reference"]));

      return issue
        ? uploadImage(issue, String(params["evidenceId"]), request)
        : issueMissing();
    }),
  ),
  http.get(
    imagePath,
    mockRoute(async ({ params }) => {
      const issue = findIssue(String(params["reference"]));
      const entry = issue && entryOn(issue, String(params["evidenceId"]));
      const image = entry?.media.find(({ id }) => id === params["mediaId"]);
      const bytes = image && (await screenshots.get(image.id)?.());

      if (!issue) return issueMissing();

      if (!entry) return entryMissing();

      if (!image || !bytes) return imageMissing();

      return new HttpResponse(bytes.slice().buffer, {
        headers: {
          "Content-Type": image.contentType,
          "Content-Length": String(bytes.length),
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(image.fileName)}`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }),
  ),
  http.post(
    `${imagePath}/remove`,
    mockRoute(({ params }) => {
      const issue = findIssue(String(params["reference"]));
      const entry = issue && entryOn(issue, String(params["evidenceId"]));
      const image = entry?.media.find(({ id }) => id === params["mediaId"]);

      if (!issue) return issueMissing();

      if (!entry) return entryMissing();

      if (!image) return imageMissing();

      const refusal = writeRefusal(issue, entry);

      if (refusal) return refusal;

      screenshots.delete(image.id);

      const saved = {
        ...entry,
        mediaRevision: entry.mediaRevision + 1,
        media: entry.media.filter(({ id }) => id !== image.id),
      };

      entries.set(entry.id, saved);
      recordChange(issue, saved, "evidence.edited", {
        removedMediaId: image.id,
      });

      return HttpResponse.json(evidenceDto(issue, saved));
    }),
  ),
];
