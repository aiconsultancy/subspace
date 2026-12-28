import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api/errors.ts";
import { findReadable, toDetail } from "@/mocks/handlers/decisions-store.ts";

import {
  answerProblem,
  buildAnswer,
  defaultOptionId,
  notesAskedFor,
  notesLabel,
  outcomeHeading,
} from "./answering.ts";
import { responderOf } from "./wording.ts";
import { filterCount, readFilters, searchFor } from "./filters.ts";
import {
  listShowsNoPrimaryIssue,
  listsEveryLink,
  mayChoosePrimaryIssue,
  primaryCandidates,
  primaryIssueBody,
} from "./lifecycle.ts";
import { designRuleVersion, linkedIssues } from "@/mocks/fixtures/decisions.ts";

import { predecessorProblem, validateLog } from "./log-decision.ts";
import { describeRevision, listOf } from "./revisions.ts";

import type { LogDraft } from "./log-decision.ts";

function detail(reference: string) {
  const record = findReadable(reference);

  if (!record) throw new Error(`No fixture ${reference}`);

  return toDetail(record);
}

function apiError(
  kind: "invalid" | "versionConflict",
  errors: Record<string, string[]>,
  detail: string,
  currentVersion: number | null = null,
) {
  return new ApiError({
    kind,
    status: kind === "invalid" ? 400 : 409,
    correlationId: null,
    problem: {
      type: "about:blank",
      title: "",
      status: kind === "invalid" ? 400 : 409,
      detail,
      correlationId: null,
      errors,
      currentVersion,
    },
  });
}

function invalid(errors: Record<string, string[]>, detail = "Invalid") {
  return apiError("invalid", errors, detail);
}

describe("the log's filters", () => {
  it("reads the address with defaults for unknown values", () => {
    expect(
      readFilters({ status: "open", project: " plat ", maker: "robot" }),
    ).toStrictEqual({
      status: "proposed",
      project: "PLAT",
      maker: null,
      assignedToMe: false,
      assigneeId: null,
      q: "",
    });
  });

  it("reads the withdrawn tab and Assigned to me", () => {
    expect(
      readFilters({ status: "withdrawn", assignedToMe: true }),
    ).toMatchObject({ status: "withdrawn", assignedToMe: true });
  });

  it.each([
    [{ status: "all", q: "tokens" }, 0],
    [{ assignedToMe: true }, 1],
    [{ project: "PLAT" }, 0],
    [{ project: "PLAT", maker: "agent", assignedToMe: true }, 2],
  ])(
    "counts the filters besides the project, the status and the search: %o",
    (search, count) => {
      expect(filterCount(readFilters(search))).toBe(count);
    },
  );

  it("writes Proposed as no status and every status as all", () => {
    expect(
      searchFor({
        status: null,
        project: null,
        maker: "agent",
        assignedToMe: false,
        assigneeId: null,
        q: "",
      }),
    ).toStrictEqual({
      status: "all",
      project: undefined,
      maker: "agent",
      assignedToMe: undefined,
      assigneeId: undefined,
      q: undefined,
    });
  });
});

describe("answering", () => {
  const choices = detail("D-00042-PLAT");
  const approval = detail("D-00041-PLAT");
  const plain = detail("D-00040-PLAT");

  it("preselects the recommended option", () => {
    expect(defaultOptionId(choices)).toBe("thirty-days");
  });

  it.each([
    [choices, "thirty-days", "optional", "Comment (optional)"],
    [choices, "seven-days", "required", "Comment (required to answer)"],
    [plain, null, "optional", "Comment (optional)"],
  ] as const)(
    "asks for a comment (option %s)",
    (decision, option, rule, label) => {
      expect(notesAskedFor(decision, option)).toBe(rule);
      expect(notesLabel(decision, option, rule)).toBe(label);
    },
  );

  it("always asks what should change on a changes request", () => {
    expect(notesAskedFor(approval, "request-changes")).toBe("required");
    expect(notesLabel(approval, "request-changes", "required")).toBe(
      "What should change? (required)",
    );
  });

  it("builds an answer with the chosen option and the comment", () => {
    expect(
      buildAnswer(choices, {
        action: "accept",
        optionId: "on-demand",
        notes: " Fine. ",
      }),
    ).toStrictEqual({
      ok: true,
      body: {
        status: "accepted",
        version: choices.version,
        answerNotes: "Fine.",
        selectedOptionId: "on-demand",
      },
    });
  });

  it("keeps the comment on a rejection", () => {
    expect(
      buildAnswer(choices, {
        action: "reject",
        optionId: "on-demand",
        notes: "Kept.",
      }),
    ).toStrictEqual({
      ok: true,
      body: {
        status: "rejected",
        version: choices.version,
        answerNotes: "Kept.",
      },
    });
  });

  it.each([
    [
      { action: "accept", optionId: null, notes: "" },
      "option",
      "Choose one of the options.",
    ],
    [
      { action: "accept", optionId: "seven-days", notes: " " },
      "notes",
      "Add notes for this option.",
    ],
    [
      { action: "accept", optionId: "on-demand", notes: "x".repeat(2001) },
      "notes",
      "Keep the notes to 2,000 characters.",
    ],
  ] as const)("refuses a draft before sending it", (draft, field, message) => {
    expect(buildAnswer(choices, draft)).toStrictEqual({
      ok: false,
      problem: { field, message },
    });
  });

  it("asks for changes with revision notes", () => {
    expect(
      buildAnswer(approval, {
        action: "accept",
        optionId: "request-changes",
        notes: "",
      }),
    ).toMatchObject({
      ok: false,
      problem: { message: "Say what should change." },
    });

    expect(
      buildAnswer(approval, {
        action: "accept",
        optionId: "request-changes",
        notes: "Fix the table.",
      }),
    ).toMatchObject({
      ok: true,
      body: {
        status: "rejected",
        selectedOptionId: "request-changes",
        revisionNotes: "Fix the table.",
      },
    });
  });

  it("votes under the reviewer rule the person saw, without a comment", () => {
    expect(notesAskedFor(approval, "approve-design")).toBeNull();
    expect(
      buildAnswer(approval, {
        action: "accept",
        optionId: "approve-design",
        notes: "Looks good.",
      }),
    ).toStrictEqual({
      ok: true,
      body: {
        status: "accepted",
        selectedOptionId: "approve-design",
        version: approval.version,
        approvalRuleVersion: designRuleVersion,
      },
    });
    expect(
      buildAnswer(approval, {
        action: "accept",
        optionId: "request-changes",
        notes: "Fix the table.",
      }),
    ).toMatchObject({
      ok: true,
      body: { approvalRuleVersion: designRuleVersion },
    });
  });

  it("keeps a sign-off's comment when no reviewer rule applies", () => {
    const unruled = { ...approval, approvalProgress: null };

    expect(notesAskedFor(unruled, "approve-design")).toBe("optional");
    expect(
      buildAnswer(unruled, {
        action: "accept",
        optionId: "approve-design",
        notes: "Looks good.",
      }),
    ).toStrictEqual({
      ok: true,
      body: {
        status: "accepted",
        selectedOptionId: "approve-design",
        version: approval.version,
        answerNotes: "Looks good.",
      },
    });
  });

  it("places a problem the API sends as its detail only", () => {
    expect(answerProblem(invalid({}, "Bad request."))).toStrictEqual({
      field: "action",
      message: "Bad request.",
    });
    expect(
      answerProblem(invalid({}, "Describe the requested changes.")),
    ).toStrictEqual({
      field: "notes",
      message: "Describe the requested changes.",
    });
    expect(
      answerProblem(invalid({}, "This answer doesn't take notes.")),
    ).toStrictEqual({
      field: "notes",
      message: "This answer doesn't take notes.",
    });
    expect(
      answerProblem(
        invalid({}, "The selected option is not on this proposal."),
      ),
    ).toStrictEqual({
      field: "option",
      message: "The selected option is not on this proposal.",
    });
  });

  it("names the person's own outcome", () => {
    expect(
      outcomeHeading({
        ...choices,
        status: "accepted",
        selectedOptionId: "on-demand",
      }),
    ).toBe("You answered: Rotate on demand only");
    expect(outcomeHeading({ ...plain, status: "rejected" })).toBe(
      "You rejected this decision",
    );
    expect(outcomeHeading({ ...plain, status: "withdrawn" })).toBe(
      "Proposal withdrawn",
    );
  });
});

describe("the lifecycle", () => {
  it("offers a primary issue only for an ordinary proposal without one", () => {
    expect(mayChoosePrimaryIssue(detail("D-00042-PLAT"))).toBe(true);
    expect(mayChoosePrimaryIssue(detail("D-00041-PLAT"))).toBe(false);
    expect(mayChoosePrimaryIssue(detail("D-00039-PLAT"))).toBe(false);
  });

  it("marks list rows without a primary issue", () => {
    expect(listShowsNoPrimaryIssue(detail("D-00040-PLAT"))).toBe(true);
    expect(listShowsNoPrimaryIssue(detail("D-00038-PLAT"))).toBe(false);
  });

  it("chooses primary issues from the decision's own project", () => {
    expect(
      primaryCandidates(detail("D-00042-PLAT")).map(
        (issue) => issue.identifier,
      ),
    ).toStrictEqual(["PLAT-12", "PLAT-17", "PLAT-31"]);
  });

  it("links a new primary issue in the same request", () => {
    const decision = detail("D-00042-PLAT");
    const linked = decision.issues.items.map((issue) => issue.id);

    expect(primaryIssueBody(decision, 3, "new")).toStrictEqual({
      version: 3,
      primaryIssueId: "new",
      issueIds: [...linked, "new"],
    });
  });

  it("does not link a new primary issue when some links are not listed", () => {
    const decision = detail("D-00042-PLAT");

    const unlisted = {
      ...decision,
      issues: { ...decision.issues, count: 51 },
    };

    const first = linkedIssues.plat12.id;

    expect(listsEveryLink(unlisted)).toBe(false);
    expect(primaryIssueBody(unlisted, 3, "new")).toBeNull();
    expect(primaryIssueBody(unlisted, 3, first)).toStrictEqual({
      version: 3,
      primaryIssueId: first,
    });
  });
});

describe("History", () => {
  it.each([
    [["created"], "Logged"],
    [["withdrawalReason", "status"], "Withdrawn"],
    [["supersededById"], "Superseded"],
    [[], "Saved"],
    [["status", "answerNotes"], "Changed status and notes"],
    [
      ["status", "selectedOptionId", "answerNotes", "madeBy"],
      "Changed status, answer, notes and maker",
    ],
    [
      ["status", "selectedOptionId", "revisionNotes", "madeBy"],
      "Changed status, answer, requested changes and maker",
    ],
    [["approvalProgress"], "Changed approvals"],
    [["title", "decidedOn", "custom"], "Changed title, date and custom"],
  ])("names the revision %j", (fields, label) => {
    expect(describeRevision(fields)).toBe(label);
  });

  it("joins lists", () => {
    expect(listOf(["a"])).toBe("a");
    expect(listOf(["a", "b"])).toBe("a and b");
  });
});

describe("logging", () => {
  const draft: LogDraft = {
    projectId: "p",
    title: "Use one queue",
    status: "accepted",
    decidedOn: "2026-12-01",
    makerId: "m",
    decision: "One queue.",
    why: "",
    context: "",
    alternatives: "",
    implications: "",
    issues: [],
    supersedes: "",
    evidenceKind: "meeting",
    evidenceReference: "Planning",
    evidenceExcerpt: "",
  };

  it("passes a complete draft", () => {
    expect(validateLog(draft, ["p"])).toStrictEqual({});
  });

  it("names every missing field", () => {
    expect(
      validateLog(
        {
          ...draft,
          title: " ",
          decision: "",
          evidenceReference: "",
          decidedOn: "",
        },
        [],
      ),
    ).toStrictEqual({
      project: "Choose a project.",
      title: "Give the decision a title.",
      decidedOn: "Choose a date.",
      decision: "Write down what was decided.",
      evidenceReference: "Add a link or reference so others can check it.",
    });
  });

  it("replaces only an accepted decision in the same project", () => {
    expect(
      predecessorProblem(
        { identifier: "D-1", projectId: "q", status: "accepted" },
        "p",
      ),
    ).toContain("different project");
    expect(
      predecessorProblem(
        { identifier: "D-1", projectId: "p", status: "rejected" },
        "p",
      ),
    ).toBe("D-1 is rejected. Only an accepted decision can be replaced.");
  });
});

describe("proposal responders", () => {
  const proposal = detail("D-00040-PLAT");
  const approval = detail("D-00041-PLAT");

  const rule = approval.approvalProgress;
  const assignee = proposal.assignee;

  if (!rule || !assignee) throw new Error("Missing responder fixtures");

  it("prioritises required reviewers over an assignment", () => {
    expect(
      responderOf({
        ...approval,
        assignee,
        approvalProgress: { ...rule, mode: "all" },
      }),
    ).toBe("All must approve · Ada Kim, Rui Barros");
  });

  it("marks former members instead of implying they can still respond", () => {
    expect(
      responderOf({ ...proposal, assignee: { ...assignee, available: false } }),
    ).toBe("Assigned to Ada Kim (unavailable)");
  });

  it("does not describe hidden names or closed decisions as open", () => {
    expect(responderOf({ ...proposal, assignee: null })).toBe(
      "Assignee unavailable",
    );
    expect(responderOf({ ...approval, requiredApprovers: [] })).toBe(
      "Approvers unavailable",
    );
    expect(responderOf({ ...proposal, status: "accepted" })).toBeNull();
  });
});
