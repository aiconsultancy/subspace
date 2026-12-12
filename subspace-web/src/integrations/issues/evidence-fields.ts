import {
  evidenceScreenshotPolicy,
  uploadSizeLabel,
} from "@/lib/files/attachment-rules.ts";

export const screenshotHint = `Or drop images here, or paste a screenshot. ${evidenceScreenshotPolicy.kindsLabel}, up to ${uploadSizeLabel(evidenceScreenshotPolicy)} each.`;

export const issueEvidenceFieldNames = [
  "title",
  "note",
  "pullRequestUrl",
  "commitSha",
] as const;

export type IssueEvidenceField = (typeof issueEvidenceFieldNames)[number];

export const issueEvidenceFieldLimits = {
  title: 200,
  note: 10_000,
  pullRequestUrl: 2048,
  commitSha: 64,
} as const;

/** A pull request link the evidence API accepts. */
export function issueEvidencePullRequestUrl(value: string) {
  if (!/^https:\/\//iu.test(value) || /[\s\p{Cc}]/u.test(value)) return null;

  const url = URL.parse(value);

  return url?.protocol === "https:" &&
    url.hostname !== "" &&
    !url.username &&
    !url.password
    ? url
    : null;
}

const commitPattern = /^[0-9a-f]{7,64}$/iu;

export const issueEvidenceFieldRules = {
  title: {
    accepts(value: unknown): value is string {
      if (typeof value !== "string") return false;

      const title = value.trim();

      return (
        title.length > 0 &&
        title.length <= issueEvidenceFieldLimits.title &&
        !/[\r\n]/u.test(title)
      );
    },
    message: "Enter a one-line title of up to 200 characters.",
  },
  note: {
    accepts(value: unknown) {
      return (
        value === null ||
        (typeof value === "string" &&
          value.length <= issueEvidenceFieldLimits.note)
      );
    },
    message: "Keep the note to 10,000 characters or fewer.",
  },
  pullRequestUrl: {
    accepts(value: unknown) {
      return (
        value === null ||
        (typeof value === "string" &&
          value.length <= issueEvidenceFieldLimits.pullRequestUrl &&
          issueEvidencePullRequestUrl(value) !== null)
      );
    },
    message: "Enter an HTTPS pull request URL.",
  },
  commitSha: {
    accepts(value: unknown) {
      return (
        value === null ||
        (typeof value === "string" && commitPattern.test(value))
      );
    },
    message: "Enter 7 to 64 hexadecimal characters.",
  },
} satisfies Record<
  IssueEvidenceField,
  {
    readonly accepts: (value: unknown) => boolean;
    readonly message: string;
  }
>;
