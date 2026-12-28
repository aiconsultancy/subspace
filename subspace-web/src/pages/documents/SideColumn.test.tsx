import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import { failNext } from "@/mocks/state.ts";
import {
  box,
  briefPath,
  openComments,
  press,
  said,
  threadOf,
} from "@/test/document-comments.ts";
import { click } from "@/test/draft-editor.ts";
import { holdReads } from "@/test/hold-request.ts";

const editor = () => screen.findByRole("textbox", { name: "Markdown content" });

describe("following a document", () => {
  it("stops and starts from its details", async () => {
    const { container } = await openComments();

    await click("Details");
    expect(screen.getByText("You follow this document.")).toBeVisible();
    await click("Stop following");
    await click("Follow");
    await screen.findByText("You follow this document.");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("is for viewers too, also when the document is archived", async () => {
    replace(webDocumentIds.brief, { archivedAt: "2026-12-04T09:00:00Z" });
    await openComments(briefPath, { persona: "viewer" });
    await click("Details");
    await click("Follow");
    await click("Stop following");
    await expect(
      screen.findByRole("button", { name: "Follow" }),
    ).resolves.toBeVisible();
  });

  it("says why it did not work", async () => {
    await openComments();
    await click("Details");
    failNext({ method: "PUT", path: "/subscription", status: 503 });
    await click("Stop following");
    await expect(screen.findByRole("alert")).resolves.toBeVisible();
    expect(
      screen.getByRole("button", { name: "Stop following" }),
    ).toBeEnabled();
  });

  it("begins with a comment", async () => {
    // Rui has neither written nor said anything there yet.
    await openComments(
      `/projects/WEB/documents/${webDocumentIds.supportGuide}`,
    );
    await click("Details");
    expect(screen.getByRole("button", { name: "Follow" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /^Comments/u }));
    await userEvent.type(box(), "Hello");
    await click("Comment");
    await threadOf("Hello");
    await click("Details");
    await expect(
      screen.findByText("You follow this document."),
    ).resolves.toBeVisible();
  });
});

describe("the comments beside a draft", () => {
  it("are all there, and the draft has no marks", async () => {
    await openComments();
    await click("Edit document");
    await editor();
    await expect(threadOf(said.today)).resolves.toHaveTextContent(
      "“most of those ask",
    );
    expect(
      screen.queryByRole("button", { name: /^(?:Comment by|Show in)/u }),
    ).toBeNull();
    await press(said.today, "Reply");
    await userEvent.type(box("Reply"), "While I edit.");
    await press(said.today, "Reply");
    await expect(threadOf("While I edit.")).resolves.toBeVisible();
  });

  it("keep what was being written when the editor opens and closes", async () => {
    await openComments();
    await userEvent.type(box(), "Half a thought");
    await click("Edit document");
    await editor();
    expect(box()).toHaveValue("Half a thought");
    await click("Close editor");
    await waitFor(() => {
      expect(
        screen.queryByRole("textbox", { name: "Markdown content" }),
      ).toBeNull();
    });
    expect(box()).toHaveValue("Half a thought");
  });

  it("do not show while the document is read again after a change of access", async () => {
    const { services } = await openComments();

    await click("Edit document");
    await editor();
    await userEvent.type(box(), "Half a thought");

    const release = holdReads("*/api/v1/documents/:reference");

    act(() => {
      services.live.announceAccessChanged();
    });
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Comments" })).toBeNull();
    });
    expect(screen.queryByRole("textbox")).toBeNull();
    release();
    await editor();
    expect(box()).toHaveValue("Half a thought");
    await expect(threadOf(said.role)).resolves.toBeVisible();
  });
});
