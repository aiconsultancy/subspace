import {
  evidencePictures,
  issueEvidenceFixtures,
} from "@/mocks/fixtures/issues-evidence.ts";
import { personOf } from "@/mocks/fixtures/people.ts";
import { picture } from "@/mocks/fixtures/pictures.ts";
import { problem } from "@/mocks/http.ts";
import { initiativeAccess, signedInPerson } from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { liveChange } from "./issues-rules.ts";
import { projectOf, recordActivity } from "./issues-store.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { IssueRecord } from "./issues-store.ts";

export const entries = new Map<string, IssueEvidence>();

type ImageBytes = Uint8Array<ArrayBuffer>;

/** Each image's bytes; the sample ones load when they are first read. */
export const screenshots = new Map<
  string,
  () => ImageBytes | Promise<ImageBytes>
>();

export const evidenceRequests = new Map<string, string>();
export const keyedScreenshotOwners = new Map<string, string>();

export function evidenceRequest(key: unknown, evidenceId?: string) {
  if (key === undefined || key === null) return;

  return typeof key === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u.test(key)
    ? JSON.stringify([signedInPerson().id, evidenceId, key])
    : problem(400, "Use a valid idempotency key.");
}

function resetEvidence() {
  entries.clear();
  screenshots.clear();
  evidenceRequests.clear();
  keyedScreenshotOwners.clear();

  for (const entry of issueEvidenceFixtures) entries.set(entry.id, entry);

  for (const [id, name] of evidencePictures)
    screenshots.set(id, picture(name).bytes);
}

resetEvidence();

onMockReset(resetEvidence);

function mayWrite(issue: IssueRecord) {
  const project = projectOf(issue);

  return (
    project?.initiativeId !== undefined &&
    project.initiativeId !== null &&
    initiativeAccess(project.initiativeId)?.canEditWork === true
  );
}

function archived(issue: IssueRecord) {
  return issue.archivedAt !== null || projectOf(issue)?.archived === true;
}

function ownsEntry(entry: IssueEvidence) {
  const person = signedInPerson();

  return person.kind !== "agent" || entry.createdBy.userId === person.id;
}

export function evidenceAuthor() {
  return personOf(signedInPerson());
}

export function evidenceDto(issue: IssueRecord, entry: IssueEvidence) {
  return {
    ...entry,
    media: entry.media.map(({ idempotencyKey, ...image }) =>
      idempotencyKey !== undefined &&
      keyedScreenshotOwners.get(image.id) === signedInPerson().id
        ? { ...image, idempotencyKey }
        : image,
    ),
    canEdit: mayWrite(issue) && !archived(issue) && ownsEntry(entry),
  };
}

export function entryOn(issue: IssueRecord, id: string) {
  const entry = entries.get(id);

  return entry?.issueId === issue.id ? entry : undefined;
}

export function writeRefusal(issue: IssueRecord, entry?: IssueEvidence) {
  if (!mayWrite(issue))
    return problem(403, "You do not have permission to do that.");

  if (archived(issue))
    return problem(
      409,
      "Unarchive the issue and project before changing evidence.",
    );

  if (entry && !ownsEntry(entry))
    return problem(403, "An agent may change only the evidence it added.");

  return null;
}

export function recordChange(
  issue: IssueRecord,
  entry: IssueEvidence,
  kind: string,
  mediaChange = {},
) {
  issue.updatedAt = new Date().toISOString();
  recordActivity(issue, kind, signedInPerson().id, {
    evidenceId: entry.id,
    ...mediaChange,
  });
  liveChange(issue, "issueUpdated");
}
