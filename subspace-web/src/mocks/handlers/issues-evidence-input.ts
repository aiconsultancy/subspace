import {
  issueEvidenceCommitPattern,
  issueEvidencePullRequestUrl,
} from "@/lib/issue-evidence-fields.ts";
import { isRecord } from "@/lib/is-record.ts";
import { problem } from "@/mocks/http.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

export async function objectBody(request: Request) {
  const value: unknown = await request.json().catch(() => null);

  return isRecord(value) ? value : null;
}

export function checkVersion(
  body: Record<string, unknown>,
  entry: IssueEvidence,
) {
  const version = body["version"];

  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > 2_147_483_647
  )
    return problem(400, "Send a valid evidence version.");

  return version === entry.version
    ? null
    : problem(409, "The evidence version is stale.", {
        currentVersion: entry.version,
      });
}

export function issueEvidenceFields(
  body: Record<string, unknown>,
  entry?: IssueEvidence,
) {
  const title = "title" in body ? body["title"] : entry?.title;
  const note = "note" in body ? body["note"] : (entry?.note ?? null);

  const pull =
    "pullRequestUrl" in body
      ? body["pullRequestUrl"]
      : (entry?.pullRequestUrl ?? null);

  const commit =
    "commitSha" in body ? body["commitSha"] : (entry?.commitSha ?? null);

  const errors: Record<string, string[]> = {};

  if (
    typeof title !== "string" ||
    !title.trim() ||
    title.trim().length > 200 ||
    /[\r\n]/u.test(title.trim())
  )
    return problem(400, "Check the highlighted fields.", {
      errors: { title: ["Enter a one-line title of up to 200 characters."] },
    });

  if (note !== null && (typeof note !== "string" || note.length > 10_000))
    errors["note"] = ["Keep the note to 10,000 characters or fewer."];

  if (
    pull !== null &&
    (typeof pull !== "string" ||
      pull.length > 2048 ||
      issueEvidencePullRequestUrl(pull) === null)
  )
    errors["pullRequestUrl"] = ["Enter an HTTPS pull request URL."];

  if (
    commit !== null &&
    (typeof commit !== "string" || !issueEvidenceCommitPattern.test(commit))
  )
    errors["commitSha"] = ["Enter 7 to 64 hexadecimal characters."];

  if (Object.keys(errors).length > 0)
    return problem(400, "Check the highlighted fields.", { errors });

  return {
    title: title.trim(),
    note: typeof note === "string" && note.trim() ? note : null,
    pullRequestUrl: typeof pull === "string" ? pull : null,
    commitSha: typeof commit === "string" ? commit.toLowerCase() : null,
  };
}
