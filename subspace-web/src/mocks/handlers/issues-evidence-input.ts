import { issueEvidenceFieldRules } from "@/integrations/issues/evidence-fields.ts";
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

  const rules = issueEvidenceFieldRules;

  if (!rules.title.accepts(title))
    return problem(400, "Check the highlighted fields.", {
      errors: { title: [rules.title.message] },
    });

  if (!rules.note.accepts(note)) errors["note"] = [rules.note.message];

  if (!rules.pullRequestUrl.accepts(pull))
    errors["pullRequestUrl"] = [rules.pullRequestUrl.message];

  if (!rules.commitSha.accepts(commit))
    errors["commitSha"] = [rules.commitSha.message];

  if (Object.keys(errors).length > 0)
    return problem(400, "Check the highlighted fields.", { errors });

  return {
    title: title.trim(),
    note: typeof note === "string" && note.trim() ? note : null,
    pullRequestUrl: typeof pull === "string" ? pull : null,
    commitSha: typeof commit === "string" ? commit.toLowerCase() : null,
  };
}
