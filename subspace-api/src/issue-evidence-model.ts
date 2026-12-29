import { Schema, SchemaGetter } from "effect";
import { OptionalRelay, RelayedCrew } from "./crew";
import { Version } from "./initiative-contract";
import { issueEvidenceSources } from "./issue-evidence-sources";
import { Person } from "./projects";
import {
  hasControl,
  IdempotencyKey,
  Line,
  MediaRevision,
  Paragraph,
  Timestamp,
  Uuid,
} from "./validation";

/**
 * Issue evidence: entries that show an issue's work was done right, each with an optional note,
 * pull request and screenshots. Evidence screenshots are their own class of upload, never an issue
 * image or attachment, and these names stay apart from decision and review evidence.
 */

/** The most screenshots one entry can hold, counting those still uploading. */
export const issueEvidenceImageMaximum = 12;

/** A screenshot of an evidence entry, served only from the entry's own route. */
export const IssueEvidenceImage = Schema.Struct({
  id: Uuid,
  fileName: Line(200),
  contentType: Schema.String,
  sizeBytes: Schema.Int,
  sha256: Schema.String,
  url: Schema.String,
  idempotencyKey: Schema.optional(IdempotencyKey),
}).annotate({ identifier: "IssueEvidenceImage" });

/** The original uploaded screenshot and the entry's media snapshot at this revision. */
export const IssueEvidenceImageUpload = Schema.Struct({
  ...IssueEvidenceImage.fields,
  mediaRevision: MediaRevision,
  media: Schema.Array(IssueEvidenceImage),
}).annotate({ identifier: "IssueEvidenceImageUpload" });

export const IssueEvidence = Schema.Struct({
  id: Uuid,
  issueId: Uuid,
  title: Line(200),
  note: Schema.NullOr(Schema.String),
  /** Its screenshots, in upload order. */
  media: Schema.Array(IssueEvidenceImage),
  mediaRevision: MediaRevision,
  pullRequestUrl: Schema.NullOr(Schema.String),
  commitSha: Schema.NullOr(Schema.String),
  createdBy: Person,
  updatedBy: Schema.NullOr(Person),
  relayedCrew: Schema.NullOr(RelayedCrew),
  /** The route the entry was added by. */
  source: Schema.Literals(issueEvidenceSources),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  version: Version,
  /** Whether the caller may edit or remove the entry and its screenshots. */
  canEdit: Schema.Boolean,
}).annotate({ identifier: "IssueEvidence" });

const httpsUrl = (value: string) => {
  // A link carries no whitespace or control character, and names its host after "https://", so a
  // browser never reads it as a path on Subspace's own origin.
  if (/\s/u.test(value) || hasControl(value) || !/^https:\/\//iu.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname !== "" && !url.username && !url.password;
  } catch {
    return false;
  }
};

const Title = Schema.Trim.pipe(Schema.decodeTo(Line(200)));
/** A blank note decodes to none, so a stored note always has text. */
const Note = Schema.NullOr(Paragraph(10_000)).pipe(
  Schema.decodeTo(Schema.NullOr(Paragraph(10_000)), {
    decode: SchemaGetter.transform((note: string | null) =>
      note === null || note.trim() === "" ? null : note,
    ),
    encode: SchemaGetter.passthrough(),
  }),
);
const PullRequestUrl = Schema.NullOr(
  Schema.String.check(
    Schema.isMaxLength(2048),
    Schema.makeFilter(httpsUrl, { expected: "an https URL without credentials" }),
  ),
);
/** A commit decodes to lower case, the form Git prints. */
const CommitSha = Schema.NullOr(Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{7,64}$/u))).pipe(
  Schema.decodeTo(Schema.NullOr(Schema.String), {
    decode: SchemaGetter.transform((sha: string | null) => sha?.toLowerCase() ?? null),
    encode: SchemaGetter.passthrough(),
  }),
);

export const AddIssueEvidence = Schema.Struct({
  title: Title,
  note: Schema.optional(Note),
  pullRequestUrl: Schema.optional(PullRequestUrl),
  commitSha: Schema.optional(CommitSha),
  relayedCrew: OptionalRelay,
  idempotencyKey: Schema.optionalKey(IdempotencyKey),
});

/** Compare the approved PR entry with the live entry under the issue lock. */
export const SavePullRequestEvidence = Schema.Struct({
  expectedActorId: Uuid,
  idempotencyKey: Schema.optionalKey(IdempotencyKey),
  title: Title,
  note: Note,
  pullRequestUrl: Schema.String.check(Schema.isMaxLength(2048), Schema.makeFilter(httpsUrl)),
  commitSha: CommitSha,
  expected: Schema.NullOr(
    Schema.Struct({ id: Uuid, version: Version, mediaRevision: MediaRevision }),
  ),
  removeMediaIds: Schema.Array(Uuid).check(Schema.isMaxLength(issueEvidenceImageMaximum)),
  relayedCrew: OptionalRelay,
});

export const EditIssueEvidence = Schema.Struct({
  version: Version,
  expectedMediaRevision: Schema.optionalKey(MediaRevision),
  title: Schema.optional(Title),
  note: Schema.optional(Note),
  pullRequestUrl: Schema.optional(PullRequestUrl),
  commitSha: Schema.optional(CommitSha),
  relayedCrew: OptionalRelay,
});

export const RemoveIssueEvidence = Schema.Struct({ version: Version, relayedCrew: OptionalRelay });

/** An entry's fields as the API decodes them: a trimmed title, a note with text, a lower-case commit. */
export type IssueEvidenceAdd = Omit<typeof AddIssueEvidence.Type, "relayedCrew">;
/** An edit names the version it read and any fields to change; `null` clears an optional field. */
export type IssueEvidenceEdit = Omit<typeof EditIssueEvidence.Type, "relayedCrew">;
/** A write may check the entry version, the screenshot revision, or both. */
export type EvidencePreconditions = {
  readonly version?: number | undefined;
  readonly expectedMediaRevision?: number | undefined;
};
