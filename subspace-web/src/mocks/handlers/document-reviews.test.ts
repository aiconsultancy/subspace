import { describe, expect, it } from "vitest";
import { mobileProjectId } from "@/mocks/fixtures/document-reviews.ts";
import { mobilePlanId, architectureId } from "@/mocks/fixtures/documents.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { setPersona } from "@/mocks/state.ts";
import { call, send } from "@/test/mock-requests.ts";

const policy = `/document-review-policies/project/${mobileProjectId}`;
const reviews = `/documents/${mobilePlanId}/review-requests`;
const save = `/documents/${mobilePlanId}/drafts`;
const decide = `${reviews}/verdicts`;

describe("the review mock", () => {
  it("shows a review to contributors and prevents self-approval", async () => {
    setPersona("viewer");
    expect(
      (await call(`/documents/${architectureId}/review-requests`)).status,
    ).toBe(404);
    expect((await call(policy)).status).toBe(404);
    setPersona("contributor");
    expect((await call(reviews)).body).toMatchObject({
      canEdit: true,
      canReview: false,
    });
    expect(
      (await send("POST", decide, { draftNumber: 1, decision: "approve" }))
        .status,
    ).toBe(403);
  });

  it("checks named reviewers and retires outstanding requests on a policy change", async () => {
    const named = { mode: "named", version: 1 };
    expect(
      (await send("PUT", policy, { ...named, reviewerIds: [people.lynx.id] }))
        .status,
    ).toBe(400);
    expect(
      (await send("PUT", policy, { ...named, reviewerIds: [people.ada.id] }))
        .status,
    ).toBe(200);
    expect((await call(reviews)).body).toMatchObject({ draft: null });
    expect(
      (await send("PUT", policy, { version: 1, mode: "off" })).status,
    ).toBe(409);
    expect(
      (await send("POST", decide, { draftNumber: 1, decision: "approve" }))
        .status,
    ).toBe(409);
  });

  it("requires a real quote and valid text", async () => {
    expect(
      (
        await send("POST", decide, {
          decision: "request-changes",
          feedback: "Why?",
          draftNumber: 1,
          passage: { quote: "not in the plan" },
        })
      ).status,
    ).toBe(400);
    const base = { version: 1, draftNumber: 1, title: "New dates" };
    expect(
      (await send("POST", save, { ...base, content: "a".repeat(200_001) }))
        .status,
    ).toBe(400);
  });

  it("requires a fresh request for each draft", async () => {
    const base = { version: 1, draftNumber: 1, title: "New dates" };
    await send("POST", save, { ...base, content: "Tomorrow" });
    expect(
      (await send("POST", save, { ...base, content: "Yesterday" })).status,
    ).toBe(409);
    expect((await send("POST", reviews, { draftNumber: 1 })).status).toBe(409);
    expect(
      (await send("POST", decide, { draftNumber: 2, decision: "approve" }))
        .status,
    ).toBe(409);
    expect((await send("POST", reviews, { draftNumber: 2 })).status).toBe(200);
    expect((await send("POST", reviews, { draftNumber: 2 })).status).toBe(409);
  });
});
