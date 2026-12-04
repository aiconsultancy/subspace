import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api/errors.ts";
import { findReadable, toDetail } from "@/mocks/fixtures/decisions-store.ts";

import {
  answerProblemFrom,
  buildAnswer,
  defaultOptionId,
  notesAskedFor,
  notesLabel,
  outcomeHeading,
} from "./answering.ts";
import { readFilters, searchFor } from "./filters.ts";
import {
  editorFailure,
  listShowsNoPrimaryIssue,
  mayChoosePrimaryIssue,
  primaryCandidates,
  primaryIssueBody,
} from "./lifecycle.ts";
import { logFailure, predecessorProblem, validateLog } from "./log-decision.ts";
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
      readFilters({ status: "open", project: " plat ", maker: "robot" }, true),
    ).toStrictEqual({
      status: "proposed",
      project: "PLAT",
      maker: null,
      assignedToMe: false,
      q: "",
    });
  });

  it("drops the lifecycle's filters where the API has none", () => {
    expect(
      readFilters({ status: "withdrawn", assignedToMe: true }, false),
    ).toMatchObject({ status: "proposed", assignedToMe: false });
  });

  it("writes Proposed as no status and every status as all", () => {
    expect(
      searchFor({
        status: null,
        project: null,
        maker: "agent",
        assignedToMe: false,
        q: "",
      }),
    ).toStrictEqual({
      status: "all",
      project: undefined,
      maker: "agent",
      assignedToMe: undefined,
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
    [true, "thirty-days", "optional", "Comment (optional)"],
    [true, "seven-days", "required", "Comment (required to answer)"],
    [false, "on-demand", "optional", "Notes (optional)"],
    [false, "seven-days", "required", "Notes (required)"],
  ] as const)(
    "asks for notes (lifecycle %s, option %s)",
    (lifecycle, option, rule, label) => {
      expect(notesAskedFor(choices, option, lifecycle)).toBe(rule);
      expect(notesLabel(choices, option, rule, lifecycle)).toBe(label);
    },
  );

  it("asks for no notes on a plain proposal without the lifecycle", () => {
    expect(notesAskedFor(plain, null, false)).toBeNull();
    expect(notesAskedFor(choices, "thirty-days", false)).toBeNull();
  });

  it("always asks what should change on a changes request", () => {
    expect(notesAskedFor(approval, "request-changes", false)).toBe("required");
    expect(notesLabel(approval, "request-changes", "required", false)).toBe(
      "What should change? (required)",
    );
  });

  it("builds an answer with the chosen option and the comment", () => {
    expect(
      buildAnswer(
        choices,
        { action: "accept", optionId: "on-demand", notes: " Fine. " },
        true,
      ),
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

  it("drops the notes from a rejection without the lifecycle", () => {
    expect(
      buildAnswer(
        choices,
        { action: "reject", optionId: "on-demand", notes: "Kept?" },
        false,
      ),
    ).toStrictEqual({
      ok: true,
      body: { status: "rejected", version: choices.version },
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
    expect(buildAnswer(choices, draft, true)).toStrictEqual({
      ok: false,
      problem: { field, message },
    });
  });

  it("asks for changes with revision notes", () => {
    expect(
      buildAnswer(
        approval,
        { action: "accept", optionId: "request-changes", notes: "" },
        false,
      ),
    ).toMatchObject({
      ok: false,
      problem: { message: "Say what should change." },
    });

    expect(
      buildAnswer(
        approval,
        {
          action: "accept",
          optionId: "request-changes",
          notes: "Fix the table.",
        },
        false,
      ),
    ).toMatchObject({
      ok: true,
      body: {
        status: "rejected",
        selectedOptionId: "request-changes",
        revisionNotes: "Fix the table.",
      },
    });
  });

  it("places the API's messages", () => {
    expect(
      answerProblemFrom(invalid({ answerNotes: ["Too long."] })),
    ).toStrictEqual({ field: "notes", message: "Too long." });
    expect(
      answerProblemFrom(
        invalid({ selectedOptionId: ["Choose an option on this proposal."] }),
      ),
    ).toStrictEqual({
      field: "option",
      message: "Choose an option on this proposal.",
    });
    expect(answerProblemFrom(invalid({}, "Bad request."))).toStrictEqual({
      field: "action",
      message: "Bad request.",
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
    expect(mayChoosePrimaryIssue(detail("D-00042-PLAT"), true)).toBe(true);
    expect(mayChoosePrimaryIssue(detail("D-00042-PLAT"), false)).toBe(false);
    expect(mayChoosePrimaryIssue(detail("D-00041-PLAT"), true)).toBe(false);
    expect(mayChoosePrimaryIssue(detail("D-00039-PLAT"), true)).toBe(false);
  });

  it("marks list rows without a primary issue", () => {
    expect(listShowsNoPrimaryIssue(detail("D-00040-PLAT"), true)).toBe(true);
    expect(listShowsNoPrimaryIssue(detail("D-00038-PLAT"), true)).toBe(false);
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

  it("sorts an editor's failures", () => {
    expect(
      editorFailure(
        invalid({ issueIds: ["B"], primaryIssueId: ["A"] }),
        ["primaryIssueId", "issueIds"],
        "changed",
      ),
    ).toStrictEqual({ kind: "field", message: "A B" });
    expect(
      editorFailure(apiError("versionConflict", {}, "x", 4), [], "changed"),
    ).toStrictEqual({ kind: "stale", message: "changed" });
  });
});

describe("History", () => {
  it.each([
    [["created"], "Logged"],
    [["withdrawalReason", "status"], "Withdrawn"],
    [["supersededById"], "Superseded"],
    [[], "Saved"],
    [["status", "answerNotes"], "Changed status and notes"],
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

  it("places the API's field messages", () => {
    expect(
      logFailure(
        invalid({ madeByUserId: ["Pick a person."], other: ["Odd."] }),
        "",
      ),
    ).toStrictEqual({
      kind: "fields",
      errors: { maker: "Pick a person." },
      formError: "Odd.",
    });
  });
});
