import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { assert, describe, expect, it, vi } from "vitest";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { treeRefreshMs } from "@/integrations/documents/tree.ts";
import { architectureId, mobilePlanId } from "@/mocks/fixtures/documents.ts";
import {
  projectDocuments,
  replace,
  readableSavedDocument,
} from "@/mocks/handlers/documents-store.ts";
import { click, field, openEditor } from "@/test/draft-editor.ts";
import { holdReads } from "@/test/hold-request.ts";
import { send } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

const plan = `/projects/MOB/documents/${mobilePlanId}`;
const key = documentKeys.projectDocument("MOB", mobilePlanId);
const draftPath = `/documents/${mobilePlanId}/drafts`;
const requests = `/documents/${mobilePlanId}/review-requests`;

async function saveElsewhere() {
  await send("POST", draftPath, {
    version: 1,
    draftNumber: 1,
    title: "A later date",
    content: "Try February.",
  });
}

function moveToPlatform() {
  const index = projectDocuments.findIndex(({ id }) => id === mobilePlanId);
  const item = projectDocuments[index];

  if (!item) throw new Error("Missing mobile plan");
  projectDocuments[index] = {
    ...item,
    projectKey: "PLAT",
    linkedProjectKeys: ["MOB"],
    version: item.version + 1,
  };
}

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

async function enablePlatformReviews() {
  const target = readableSavedDocument(architectureId)?.home?.id;
  assert.isDefined(target);
  await send("PUT", `/document-review-policies/project/${target}`, {
    version: 0,
    mode: "home-managers",
  });
}

async function savePrivateDraft() {
  const { services } = await openEditor(plan);
  fireEvent.change(field(), { target: { value: "Only in my draft." } });
  await click("Save draft");
  await screen.findByText("Saved privately");

  return services;
}

async function checkNewHome() {
  await waitFor(() => {
    expect(
      screen.getByRole("button", { name: "Check new home" }),
    ).toBeEnabled();
  });
  await click("Check new home");
  expect(screen.getByRole("alertdialog")).toHaveTextContent("Platform API");
}

describe("the destination of a private draft", () => {
  it("rejects a move before the next poll and waits for confirmation before publishing", async () => {
    const home = readableSavedDocument(mobilePlanId)?.home?.id;
    assert.isDefined(home);
    await send("PUT", `/document-review-policies/project/${home}`, {
      version: 1,
      mode: "off",
    });
    await savePrivateDraft();
    moveToPlatform();
    await click("Publish revision");
    await screen.findByText(/The document version is stale/u);
    expect(field()).toHaveValue("Only in my draft.");
    await checkNewHome();
    await click("Confirm new home");
    await click("Publish revision");
    await waitFor(() => {
      expect(screen.getByRole("article")).toHaveTextContent(
        "Only in my draft.",
      );
    });
  });

  it("keeps a moved draft private until the author confirms the new review audience", async () => {
    await enablePlatformReviews();
    const services = await savePrivateDraft();
    moveToPlatform();
    await act(async () => {
      await services.queryClient.invalidateQueries({ queryKey: key });
    });
    await checkNewHome();
    await click("Cancel");
    expect(screen.queryByRole("button", { name: "Share a copy…" })).toBeNull();
    expect(field()).toHaveValue("Only in my draft.");
    await click("Check new home");
    await click("Confirm new home");
    await click("Share a copy…");
    expect(
      screen.getByRole("button", { name: "Save shared draft" }),
    ).toBeEnabled();
  });
});

describe("review refreshes", () => {
  it("keeps local edits readable if the document is archived while the drawer is open", async () => {
    const { services } = await renderApp(plan);
    await click("Edit shared draft");

    const text = await screen.findByRole("textbox", {
      name: "Markdown content",
    });

    fireEvent.change(text, { target: { value: "An unsaved date" } });
    replace(mobilePlanId, { archivedAt: "2026-12-01T09:00:00Z" });
    await act(async () => {
      await services.queryClient.invalidateQueries({ queryKey: key });
    });
    await screen.findByText(/This document was archived/u);
    expect(text).toBeVisible();
    expect(text).toHaveValue("An unsaved date");
    expect(text).toHaveAttribute("readonly");
    expect(
      screen.getByRole("button", { name: "Save shared draft" }),
    ).toBeDisabled();
  });

  it("drops the previous home's policy and draft before the new review read completes", async () => {
    const { services } = await renderApp(plan);
    await click("Compare draft");
    await click("Details");
    await screen.findByRole("combobox", { name: "Reviewers for Mobile app" });
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });

    moveToPlatform();
    const release = holdReads("*/api/v1/documents/:reference/review-requests");

    try {
      await act(async () => {
        await services.queryClient.invalidateQueries({ queryKey: key });
      });
      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Approve and publish draft 1" }),
        ).toBeNull();
      });
      expect(
        screen.queryByRole("region", { name: "Document reviews" }),
      ).toBeNull();
    } finally {
      release();
    }

    await expect(
      screen.findByRole("combobox", { name: "Reviewers for Platform API" }),
    ).resolves.toHaveValue("off");
  });

  it("keeps unsent feedback but drops the selected passage when the document moves", async () => {
    const services = await leaveFeedback();
    moveToPlatform();
    const release = holdReads("*/api/v1/documents/:reference/review-requests");

    try {
      await act(async () => {
        await services.queryClient.invalidateQueries({ queryKey: key });
      });
      await screen.findByRole("button", { name: "Discard feedback" });
      expect(screen.getByText("Check the dates.")).toBeVisible();
      expect(screen.queryByText("22 January")).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Request changes" }),
      ).toBeNull();
    } finally {
      release();
    }

    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect(screen.getByText("Check the dates.")).toBeVisible();
  });

  it("drops the old quote when a review poll sees a move before the document poll", async () => {
    const services = await leaveFeedback();
    // Both homes have policy version 1. Only the review read sees the move.
    await enablePlatformReviews();
    moveToPlatform();
    await act(async () => {
      await services.queryClient.invalidateQueries({
        queryKey: documentKeys.sharedReview(mobilePlanId),
      });
    });

    await screen.findByRole("button", { name: "New shared draft" });
    expect(screen.getByText("Check the dates.")).toBeVisible();
    expect(screen.queryByText("22 January")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Request changes" }),
    ).toBeNull();
    await click("Discard feedback");
    expect(screen.queryByText("Check the dates.")).toBeNull();
  });

  it("keeps local edits through a move and requires agreement to share in the new home", async () => {
    const { services } = await renderApp(plan);
    await enablePlatformReviews();
    await click("Edit shared draft");

    const text = await screen.findByRole("textbox", {
      name: "Markdown content",
    });

    fireEvent.change(text, { target: { value: "A local edit" } });
    moveToPlatform();
    const release = holdReads("*/api/v1/documents/:reference/review-requests");

    const save = () =>
      screen.getByRole("button", { name: "Save shared draft" });

    try {
      await act(async () => {
        await services.queryClient.invalidateQueries({ queryKey: key });
      });
      await screen.findByText(/Review access is unavailable/u);
      expect(text).toHaveAttribute("readonly");
      expect(save()).toBeDisabled();
    } finally {
      release();
    }

    await screen.findByText(/This document moved to Platform API/u);
    expect(save()).toBeDisabled();
    await click("Keep my edits in the new home");
    expect(text).toHaveValue("A local edit");
    expect(save()).toBeEnabled();
  });

  it("learns of a replacement draft without a live event and closes the old comparison", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      await renderApp(plan);
      await click("Compare draft");
      await saveElsewhere();
      expect(
        screen.getByRole("button", { name: "Approve and publish draft 1" }),
      ).toBeEnabled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(treeRefreshMs);
      });
      await screen.findByRole("button", { name: "Request review of draft 2" });
      expect(
        screen.queryByRole("button", { name: "Approve and publish draft 1" }),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never applies a stale approval to a replacement request", async () => {
    await renderApp(plan);
    await click("Compare draft");
    await saveElsewhere();
    await send("POST", requests, { draftNumber: 2 });
    await click("Approve and publish draft 1");
    await screen.findByRole("alert");
    expect(
      screen.getByRole("article", { name: "Mobile release plan" }),
    ).toHaveTextContent("15 January");
    await expect(
      screen.findByRole("button", { name: "Compare draft" }),
    ).resolves.toHaveAttribute("aria-expanded", "false");
  });
});
