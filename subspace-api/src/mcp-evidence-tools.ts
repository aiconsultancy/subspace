import { Effect, Schema } from "effect";
import { withCrew } from "./crew";
import {
  addEvidenceFromUploads,
  editEvidenceFromUploads,
  listEvidence,
  removeEvidence,
} from "./issue-evidence";
import {
  AddIssueEvidence,
  EditIssueEvidence,
  type IssueEvidence,
  issueEvidenceImageMaximum,
  RemoveIssueEvidence,
} from "./issue-evidence-model";
import { ChatUploadId } from "./media-contract";
import { onBehalfMarker, tool } from "./mcp-tool";
import { projectEvidence } from "./project-evidence";
import { ProjectEvidenceQuery } from "./project-evidence-model";
import { IdempotencyKey, PageQuery, Ref, Uuid } from "./validation";

const issue = { issue: Ref };
const entry = { ...issue, evidenceId: Uuid };
const Uploads = Schema.optional(
  Schema.Array(ChatUploadId).check(Schema.isMaxLength(issueEvidenceImageMaximum)),
);
const AddInput = Schema.Struct({ ...issue, ...AddIssueEvidence.fields, uploads: Uploads });
const UpdateInput = Schema.Struct({
  ...entry,
  ...EditIssueEvidence.fields,
  addUploads: Uploads,
  idempotencyKey: Schema.optional(IdempotencyKey),
  removeMediaIds: Schema.optional(Schema.Array(Uuid)),
});
const screenshotGuidance =
  "Pass chat upload references (UPL-…) for screenshots or use the evidence helper script for a local file. The MCP request limit is 256 KB.";
const evidenceReceipt = {
  receipt: ({
    id,
    version,
    pullRequestUrl,
    commitSha,
    mediaRevision,
    media,
  }: typeof IssueEvidence.Type) => ({
    id,
    version,
    pullRequestUrl,
    commitSha,
    mediaRevision,
    media: media.map(({ id }) => ({ id })),
  }),
};

export const evidenceTools = {
  subspace_list_issue_evidence: tool(
    "List live evidence entries for an issue key or UUID. Pass nextCursor as cursor for the next page.",
    true,
    Schema.Struct({ ...issue, ...PageQuery }),
    (member, { issue, ...query }) => listEvidence(member, issue, query),
  ),
  subspace_add_issue_evidence: tool(
    `Add evidence that an issue's work succeeds. Give it a one-line title and an optional Markdown note, pull request URL or commit. As a person's local agent, start the note with ${onBehalfMarker}. Captains and rear admirals may pass relayedCrew. List the issue's evidence first, and edit the entry for the same pull request with subspace_update_issue_evidence instead of adding another. Reuse an idempotencyKey to retry the add. ${screenshotGuidance}`,
    false,
    AddInput,
    (member, { issue, relayedCrew, uploads = [], ...input }) =>
      Effect.flatMap(withCrew(member, relayedCrew), (actor) =>
        addEvidenceFromUploads(actor, issue, input, uploads),
      ),
    evidenceReceipt,
  ),
  subspace_update_issue_evidence: tool(
    `Edit an evidence entry with its current version. Pass expectedMediaRevision to also check the screenshot collection you read. Use null to clear an optional text field, addUploads to copy screenshots, and removeMediaIds to remove screenshots by UUID. The receipt includes screenshot IDs in media. Reuse an idempotencyKey to retry an edit that adds screenshots. ${screenshotGuidance}`,
    false,
    UpdateInput,
    (
      member,
      {
        issue,
        evidenceId,
        relayedCrew,
        addUploads = [],
        removeMediaIds = [],
        idempotencyKey,
        ...input
      },
    ) =>
      Effect.flatMap(withCrew(member, relayedCrew), (actor) =>
        editEvidenceFromUploads(
          actor,
          issue,
          evidenceId,
          input,
          addUploads,
          removeMediaIds,
          idempotencyKey,
        ),
      ),
    evidenceReceipt,
  ),
  subspace_remove_issue_evidence: tool(
    "Remove an evidence entry and its screenshots using the entry's current version.",
    false,
    Schema.Struct({ ...entry, ...RemoveIssueEvidence.fields }),
    (member, { issue, evidenceId, version, relayedCrew }) =>
      Effect.flatMap(withCrew(member, relayedCrew), (actor) =>
        removeEvidence(actor, issue, evidenceId, version),
      ),
    evidenceReceipt,
  ),
  subspace_list_project_evidence: tool(
    "Read evidence counts, groups and one page of issue previews for a project key or UUID. Defaults are groupBy tracker, state all, addedBy anyone and limit 50. Use the same filters and nextCursor to continue.",
    true,
    Schema.Struct({ project: Ref, ...ProjectEvidenceQuery.fields }),
    (member, { project, ...query }) => projectEvidence(member, project, query),
  ),
};
