import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { treeRefreshMs } from "@/integrations/documents/tree.ts";
import { savedOnce } from "@/mocks/fixtures/document-seeds.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import {
  initiativeDocuments,
  replace,
} from "@/mocks/handlers/documents-store.ts";
import { principlesId } from "@/test/document-by-id.ts";
import { renderApp } from "@/test/render.tsx";

import type { FixtureInitiativeDocument } from "@/mocks/fixtures/document-seeds.ts";

const address = `/documents/${principlesId}`;
const promisesId = "00000000-0000-4000-8000-0000000009a1";
const archivedAt = "2026-12-01T09:00:00Z";

/** Puts a page below "Launch principles", which only an initiative holds. */
function addBelow(
  title: string,
  change: Partial<FixtureInitiativeDocument> = {},
) {
  initiativeDocuments.push({
    ...savedOnce,
    initiativeId: initiativeIds.platform,
    id: promisesId,
    title,
    content: "",
    parentId: principlesId,
    ...change,
  });
}

const findPanel = async () =>
  screen.findByRole("region", { name: /^Child pages/u });

const unarchive = () => screen.queryByRole("button", { name: "Unarchive" });

describe("a document read by its ID", () => {
  it("lists its child pages by their ID, without a way to add one", async () => {
    addBelow("What we promise");

    const { container } = await renderApp(address);
    const panel = within(await findPanel());

    await expect(
      panel.findByRole("link", { name: /^What we promise/u }),
    ).resolves.toHaveAttribute("href", `/documents/${promisesId}`);
    // The new page could not be written: editing needs a project.
    expect(panel.queryByRole("button")).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows no child pages without any", async () => {
    await renderApp(address);
    await screen.findByRole("article", { name: "Launch principles" });
    expect(screen.queryByRole("region", { name: /^Child pages/u })).toBeNull();
  });

  it("is read again every minute, with its child pages", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      addBelow("What we promise");
      await renderApp(address);
      await findPanel();
      addBelow("What we never do", {
        id: "00000000-0000-4000-8000-0000000009a2",
      });
      replace(principlesId, { title: "Launch rules" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(treeRefreshMs);
      });
      await expect(
        screen.findByRole("heading", { level: 1, name: "Launch rules" }),
      ).resolves.toBeVisible();
      await expect(
        within(await findPanel()).findAllByRole("link"),
      ).resolves.toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("can be unarchived by the initiative's owner", async () => {
    addBelow("Client rules", {
      initiativeId: initiativeIds.mobile,
      parentId: null,
      archivedAt,
    });
    await renderApp(`/documents/${promisesId}`, { persona: "owner" });
    await screen.findByText("This document is archived.");
    await userEvent.click(screen.getByRole("button", { name: "Unarchive" }));
    await expect(
      screen.findByText(
        "“Client rules” unarchived. It is back at the top level.",
      ),
    ).resolves.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText("This document is archived.")).toBeNull();
    });
    expect(unarchive()).toBeNull();
  });

  it("offers no Unarchive to someone who only reads the initiative", async () => {
    replace(principlesId, { archivedAt });
    await renderApp(address, { persona: "contributor" });
    await screen.findByText("This document is archived.");
    expect(unarchive()).toBeNull();
  });
});
