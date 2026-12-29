/** How History names a decision's revisions. */

/** API field names in a revision's `changedFields`, as History says them. */
const fieldNames: Readonly<Record<string, string>> = {
  title: "title",
  decidedOn: "date",
  decision: "decision",
  context: "context",
  why: "why",
  implications: "implications",
  alternatives: "alternatives",
  choices: "options",
  chatExpiresAt: "chat window",
  status: "status",
  supersedesId: "predecessor",
  supersededById: "successor",
  selectedOptionId: "answer",
  customAnswer: "answer",
  answerChange: "answer",
  answerNotes: "notes",
  madeBy: "maker",
  approvalProgress: "approvals",
  chatAnswerWindowMinutes: "chat window",
  revisionNotes: "requested changes",
  assigneeId: "assignment",
  primaryIssueId: "primary issue",
  withdrawalReason: "withdrawal reason",
  chatAnswerSource: "chat answer",
  tags: "tags",
  issueIds: "linked issues",
  issues: "linked issues",
};

/** "a", "a and b", "a, b and c". */
export function listOf(items: readonly string[]) {
  if (items.length <= 1) return items.join("");

  return `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`;
}

/** "Logged", "Withdrawn", "Superseded", "Saved" or "Changed status and notes". */
export function describeRevision(changedFields: readonly string[]) {
  if (changedFields.includes("created")) return "Logged";

  if (changedFields.includes("withdrawalReason")) return "Withdrawn";

  if (changedFields.includes("supersededById")) return "Superseded";

  const names = [
    ...new Set(changedFields.map((field) => fieldNames[field] ?? field)),
  ];

  return names.length === 0 ? "Saved" : `Changed ${listOf(names)}`;
}
