import { describe, expect, it } from "vitest";

import { ApiError } from "./errors.ts";
import { splitFieldErrors, writeProblem } from "./messages.ts";

import type { ApiErrorKind, Problem } from "./errors.ts";

function failure(kind: ApiErrorKind, problem: Partial<Problem> | null = null) {
  return new ApiError({
    kind,
    status: 0,
    problem:
      problem === null
        ? null
        : {
            type: "about:blank",
            title: "",
            status: 0,
            detail: "",
            correlationId: null,
            errors: {},
            currentVersion: null,
            ...problem,
          },
    correlationId: null,
  });
}

describe("writeProblem", () => {
  it("uses the API's own words first", () => {
    expect(
      writeProblem(
        failure("invalid", { errors: { title: ["Add a title."] } }),
        "issue",
      ),
    ).toBe("Add a title.");
    expect(
      writeProblem(
        failure("refused", { detail: "The issue is archived." }),
        "issue",
      ),
    ).toBe("The issue is archived.");
    expect(
      writeProblem(
        failure("forbidden", { detail: "Only its owner may." }),
        "issue",
      ),
    ).toBe("Only its owner may.");
  });

  it("never shows a developer string", () => {
    const kinds: readonly ApiErrorKind[] = [
      "refused",
      "invalid",
      "forbidden",
      "server",
    ];

    for (const kind of kinds)
      expect(writeProblem(failure(kind), "issue")).not.toMatch(
        /request failed/u,
      );
  });
});

describe("splitFieldErrors", () => {
  it("joins the form's fields and lists the rest", () => {
    const error = failure("invalid", {
      errors: {
        answerNotes: ["Too long."],
        revisionNotes: ["Empty."],
        other: ["No."],
      },
    });

    expect(
      splitFieldErrors(error, { answerNotes: "notes", revisionNotes: "notes" }),
    ).toStrictEqual({ fields: { notes: "Too long. Empty." }, others: ["No."] });
  });
});
