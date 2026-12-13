import type { IssueType } from "@/integrations/issues/types.ts";

/** The issue types accepted by the Issues filter. */
export function readIssueType(value: unknown): IssueType | undefined {
  return value === "issue" || value === "tracker" ? value : undefined;
}
