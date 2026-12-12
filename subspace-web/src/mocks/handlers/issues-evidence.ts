/** Issue evidence and its screenshot bytes, scoped separately from issue files. */
import { HttpResponse, http } from "msw";

import {
  checkAttachment,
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
  return problem(404, "Issue not found.");
}

function entryMissing() {
  return problem(404, "Evidence not found.");
}

function imageMissing() {
  return problem(404, "Evidence screenshot not found.");
}

async function saveEntry(
  request: Request,
  issue: IssueRecord,
  evidenceId?: string,
) {
  const body = await objectBody(request);

  if (!body) return problem(400, "Send a JSON object.");

  const entry =
    evidenceId === undefined ? undefined : entryOn(issue, evidenceId);

  if (evidenceId !== undefined && entry === undefined) return entryMissing();

  const refusal = writeRefusal(issue, entry);

  if (refusal) return refusal;

  if (entry) {
    const stale = checkVersion(body, entry);

    if (stale) return stale;

    if (
      !["title", "note", "pullRequestUrl", "commitSha"].some(
        (key) => key in body,
      )
    )
      return problem(400, "Supply a field to change.");
  }

  const fields = issueEvidenceFields(body, entry);

  if (fields instanceof Response) return fields;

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
        createdAt: now,
        updatedAt: now,
        createdBy: person,
        updatedBy: null,
        relayedCrew: null,
        source: "rest",
        version: 1,
        canEdit: true,
      };

  if (
    entry &&
    entry.title === fields.title &&
    entry.note === fields.note &&
    entry.pullRequestUrl === fields.pullRequestUrl &&
    entry.commitSha === fields.commitSha
  )
    return HttpResponse.json(evidenceDto(issue, entry));

  entries.set(saved.id, saved);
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

  const checked = checkAttachment(file, { imagesOnly: true });

  if (!checked.accepted || checked.type !== file.type)
    return problem(400, "This file type or size is not supported.");

  const bytes = new Uint8Array(await file.arrayBuffer());
  const entry = entryOn(issue, evidenceId);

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

  screenshots.set(id, bytes);
  entries.set(entry.id, { ...entry, media: [...entry.media, image] });
  recordChange(issue, entry, "evidence.edited", { addedMediaId: id });

  return HttpResponse.json(image, { status: 201 });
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
      const issue = findIssue(String(params["reference"]));

      return issue ? saveEntry(request, issue) : issueMissing();
    }),
  ),
  http.patch(
    entryPath,
    mockRoute(async ({ params, request }) => {
      const issue = findIssue(String(params["reference"]));
      const entry = issue && entryOn(issue, String(params["evidenceId"]));

      return issue && entry
        ? saveEntry(request, issue, entry.id)
        : entryMissing();
    }),
  ),
  http.post(
    `${entryPath}/remove`,
    mockRoute(async ({ params, request }) => {
      const body = await objectBody(request);
      const issue = findIssue(String(params["reference"]));
      const entry = issue && entryOn(issue, String(params["evidenceId"]));

      if (!issue || !entry) return entryMissing();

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
        canEdit: false,
      });
    }),
  ),
  http.post(
    imagesPath,
    mockRoute(async ({ params, request }) => {
      const issue = findIssue(String(params["reference"]));
      const entry = issue && entryOn(issue, String(params["evidenceId"]));

      if (!issue || !entry) return entryMissing();

      return (
        writeRefusal(issue, entry) ?? uploadImage(issue, entry.id, request)
      );
    }),
  ),
  http.get(
    imagePath,
    mockRoute(({ params }) => {
      const issue = findIssue(String(params["reference"]));
      const entry = issue && entryOn(issue, String(params["evidenceId"]));
      const image = entry?.media.find(({ id }) => id === params["mediaId"]);
      const bytes = image && screenshots.get(image.id);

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

      if (!issue || !entry || !image) return imageMissing();

      const refusal = writeRefusal(issue, entry);

      if (refusal) return refusal;

      screenshots.delete(image.id);

      const saved = {
        ...entry,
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
