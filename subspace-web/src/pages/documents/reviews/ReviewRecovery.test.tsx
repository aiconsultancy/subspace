import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { mobileProjectId } from "@/mocks/fixtures/document-reviews.ts";
import { mobilePlanId } from "@/mocks/fixtures/documents.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { answerDocument, principlesId } from "@/test/document-by-id.ts";
import { click } from "@/test/draft-editor.ts";
import { send } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

const plan = `/projects/MOB/documents/${mobilePlanId}`;
const key = documentKeys.projectDocument("MOB", mobilePlanId);
const recovery = () => screen.getByRole("textbox", { name: "Unsaved changes" });

async function leaveFeedback() {
  const { services } = await renderApp(plan);
  await click("Compare draft");

  const source = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Draft 1 · Mobile release plan",
  });

  const start = source.value.indexOf("22 January");
  source.focus();
  source.setSelectionRange(start, start + 10);
  fireEvent.select(source);
  await screen.findByText("22 January");
  fireEvent.change(screen.getByRole("textbox", { name: "Feedback" }), {
    target: { value: "Check the dates." },
  });

  return services;
}

describe("recovering local input after a review closes", () => {
  it("keeps feedback without a remote quote after a manager turns reviews off", async () => {
    const services = await leaveFeedback();
    await send("PUT", `/document-review-policies/project/${mobileProjectId}`, {
      version: 1,
      mode: "off",
    });
    await act(async () => {
      await services.queryClient.invalidateQueries({
        queryKey: documentKeys.sharedReview(mobilePlanId),
      });
    });
    await screen.findByRole("button", { name: "Discard feedback" });
    expect(screen.getByText("Check the dates.")).toBeVisible();
    expect(screen.queryByText("22 January")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Request changes" }),
    ).toBeNull();
    await click("Discard feedback");
    expect(screen.queryByText("Check the dates.")).toBeNull();
  });

  it("leaves only local feedback on loss of document access and clears it on sign-out", async () => {
    const services = await leaveFeedback();
    answerDocument(mobilePlanId, {}, { status: 404 });
    await act(async () => {
      await services.queryClient.invalidateQueries({ queryKey: key });
    });
    await screen.findByRole("heading", { name: "Document not found" });
    expect(screen.getByText("Check the dates.")).toBeVisible();
    expect(screen.queryByText("22 January")).toBeNull();
    expect(screen.queryByRole("article")).toBeNull();
    act(() => {
      services.sessionResets.run();
    });
    expect(screen.queryByText("Check the dates.")).toBeNull();
  });

  it("keeps changed fields copyable after a move removes read access", async () => {
    const { services } = await renderApp(plan);
    await click("Edit shared draft");

    const text = await screen.findByRole("textbox", {
      name: "Markdown content",
    });

    fireEvent.change(text, { target: { value: "Keep this trial plan." } });
    answerDocument(mobilePlanId, {}, { status: 404 });
    await act(async () => {
      await services.queryClient.invalidateQueries({ queryKey: key });
    });
    await screen.findByRole("heading", { name: "Document not found" });
    expect(recovery()).toHaveValue("Keep this trial plan.");
    expect(recovery()).toHaveAttribute("readonly");
    expect(
      screen.queryByRole("button", { name: "Save shared draft" }),
    ).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
    await click("Discard unsaved changes");
    expect(
      screen.queryByRole("textbox", { name: "Unsaved changes" }),
    ).toBeNull();
  });

  it("keeps only an edited title when an initiative document by ID becomes unreadable", async () => {
    await send(
      "PUT",
      `/document-review-policies/initiative/${initiativeIds.platform}`,
      {
        version: 0,
        mode: "home-managers",
      },
    );
    const { services } = await renderApp(`/documents/${principlesId}`);
    await click("New shared draft");
    const title = await screen.findByRole("textbox", { name: "Title" });
    fireEvent.change(title, { target: { value: "My title" } });
    answerDocument(principlesId, {}, { status: 403 });
    await act(async () => {
      await services.queryClient.invalidateQueries({
        queryKey: documentKeys.place(principlesId),
      });
    });
    await screen.findByRole("heading", { name: "Not allowed" });
    expect(recovery()).toHaveValue("My title");
    expect(screen.queryByRole("article")).toBeNull();
    act(() => {
      services.sessionResets.run();
    });
    expect(
      screen.queryByRole("textbox", { name: "Unsaved changes" }),
    ).toBeNull();
  });
});
