import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { mobilePlanId } from "@/mocks/fixtures/documents.ts";
import { failNext, setPersona } from "@/mocks/state.ts";
import { click } from "@/test/draft-editor.ts";
import { holdReads } from "@/test/hold-request.ts";
import { send } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

const plan = `/projects/MOB/documents/${mobilePlanId}`;
const reviewKey = { queryKey: documentKeys.sharedReview(mobilePlanId) };
const feedback = () => screen.getByRole("textbox", { name: "Feedback" });
const submit = () => screen.getByRole("button", { name: "Request changes" });

describe("unsent review feedback", () => {
  it("requires discarding the previous feedback before writing or approving the replacement review", async () => {
    const { services } = await renderApp(plan);
    await click("Compare draft");
    await userEvent.type(feedback(), "Check the trial date.");
    setPersona("contributor");

    try {
      await send("POST", `/documents/${mobilePlanId}/drafts`, {
        version: 1,
        draftNumber: 1,
        title: "A later date",
        content: "Try February.",
      });
      await send("POST", `/documents/${mobilePlanId}/review-requests`, {
        draftNumber: 2,
      });
    } finally {
      setPersona("admin");
    }

    await act(async () => {
      await services.queryClient.invalidateQueries(reviewKey);
    });
    await click("Compare draft");
    expect(screen.getByText("Check the trial date.")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Feedback" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Approve and publish draft 2" }),
    ).toBeNull();
    await click("Discard feedback");
    expect(feedback()).toHaveValue("");
    await userEvent.type(feedback(), "Check February.");
    expect(submit()).toBeEnabled();
  });

  it("allows local typing through a pending and then failed refresh but pauses submission", async () => {
    const { services } = await renderApp(plan);
    await click("Compare draft");
    await userEvent.type(feedback(), "Check");
    const release = holdReads("*/api/v1/documents/:reference/review-requests");
    failNext({ method: "GET", path: "/review-requests", status: 503 });

    try {
      act(() => {
        void services.queryClient.invalidateQueries(reviewKey);
      });
      await waitFor(() => {
        expect(submit()).toBeDisabled();
      });
      await userEvent.type(feedback(), " the");
      expect(feedback()).toHaveValue("Check the");
    } finally {
      release();
    }

    await screen.findByRole("button", { name: "Refresh review" });
    await userEvent.type(feedback(), " date.");
    expect(feedback()).toHaveValue("Check the date.");
    expect(submit()).toBeDisabled();
    await click("Refresh review");
    await waitFor(() => {
      expect(submit()).toBeEnabled();
    });
  });
});
