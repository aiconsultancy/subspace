import { describe, expect, it } from "vitest";

import { apiErrorFor } from "@/lib/api/errors.ts";

import {
  approvalFor,
  approvalStateLabel,
  authorName,
  documentKindLabel,
  documentProblem,
  parseRevision,
  requirementLabel,
  reviewHeadline,
  revisionCount,
  revisionLine,
} from "./document-view.ts";

import type { DocumentReviewStatus } from "@/integrations/documents/types.ts";

function status(
  marks: readonly ("met" | "missing")[],
): Pick<DocumentReviewStatus, "requirements" | "allMet"> {
  return {
    allMet: marks.every((mark) => mark === "met"),
    requirements: marks.map((mark, index) => ({
      model: `model-${index}`,
      reasoning: null,
      status: mark,
      reviewId: null,
    })),
  };
}

describe("reading ?revision=", () => {
  it.each([
    [undefined, { kind: "latest" }],
    ["  ", { kind: "latest" }],
    ["3", { kind: "number", number: 3 }],
    ["123456789", { kind: "number", number: 123_456_789 }],
    ["0", { kind: "invalid", text: "0" }],
    ["03", { kind: "invalid", text: "03" }],
    ["-1", { kind: "invalid", text: "-1" }],
    ["2147483647", { kind: "number", number: 2_147_483_647 }],
    ["2147483648", { kind: "invalid", text: "2147483648" }],
    ["abc", { kind: "invalid", text: "abc" }],
  ])("reads %s", (value, expected) => {
    expect(parseRevision(value)).toStrictEqual(expected);
  });
});

describe("the document page's wording", () => {
  it("labels kinds, with a subtype", () => {
    expect(documentKindLabel("design")).toBe("Design");
    expect(documentKindLabel("spec", "API")).toBe("Spec · API");
    expect(documentKindLabel("runbook", " ")).toBe("Runbook");
  });

  it.each([
    [[], "No reviews are required for revision 2."],
    [["met"], "The required reviews for revision 2 are met."],
    [["met", "missing"], "Revision 2 is missing 1 required review."],
    [["missing", "missing"], "Revision 2 is missing 2 required reviews."],
  ] as const)("sums up %j", (marks, expected) => {
    expect(reviewHeadline(status(marks), 2)).toBe(expected);
  });

  it("labels requirements, approvals and authors", () => {
    expect(requirementLabel({ model: "m", reasoning: "high" })).toBe(
      "m, high reasoning",
    );
    expect(requirementLabel({ model: "m", reasoning: null })).toBe(
      "m, any reasoning",
    );
    expect(approvalStateLabel("changesRequested")).toBe("Changes requested");
    expect(approvalStateLabel("somethingNew")).toBe("somethingNew");
    expect(authorName({ displayName: "Lynx", kind: "agent" })).toBe(
      "Lynx (agent)",
    );
  });

  it("describes the revision on screen", () => {
    expect(revisionLine("D-1", 5, 5)).toBe("D-1 · revision 5, the latest");
    expect(revisionLine("D-1", 3, 5)).toBe("D-1 · revision 3 of 5");
    expect(revisionCount("D-1", 1)).toBe("D-1 has 1 revision.");
    expect(revisionCount("D-1", 4)).toBe("D-1 has 4 revisions.");
  });

  it("finds the approval for exactly this revision", () => {
    const approvals = {
      allMet: false,
      frontendDesignRequired: false,
      items: [
        {
          documentId: "00000000-0000-4000-8000-000000000a04",
          documentReference: "PLAT-DOC-4",
          documentType: "design",
          title: "Design",
          revision: 5,
          status: "proposed" as const,
          decisionReference: "D-00042-PLAT",
        },
      ],
    };

    expect(approvalFor(approvals, "plat-doc-4", 5)?.decisionReference).toBe(
      "D-00042-PLAT",
    );
    expect(approvalFor(approvals, "PLAT-DOC-4", 4)).toBeUndefined();
    expect(approvalFor(undefined, "PLAT-DOC-4", 5)).toBeUndefined();
  });

  it("reads a 403 on a document as not found", () => {
    expect(documentProblem(apiErrorFor(403, null)).kind).toBe("notFound");
    expect(documentProblem(apiErrorFor(500, null)).kind).toBe("server");
  });
});
