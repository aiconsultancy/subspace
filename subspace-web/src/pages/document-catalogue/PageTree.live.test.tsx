import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { treeRefreshMs } from "@/integrations/documents/tree.ts";
import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { projectDocuments } from "@/mocks/handlers/documents-store.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { showChildPages } from "@/test/page-tree.ts";

import type { FixtureProjectDocument } from "@/mocks/fixtures/document-seeds.ts";

describe("a tree that someone else changes", () => {
  /** Adds a page as someone else does, without a live event. */
  function addElsewhere(
    title: string,
    home: Partial<FixtureProjectDocument> = {},
  ) {
    const [example] = projectDocuments.filter(
      (item) => item.id === webDocumentIds.supportGuide,
    );

    if (!example) throw new Error("Missing page.");

    projectDocuments.push({
      ...example,
      id: "00000000-0000-4000-8000-0000000009ff",
      title,
      parentId: webDocumentIds.supportGuide,
      ...home,
    });
  }

  async function passMinute() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(treeRefreshMs);
    });
  }

  it("shows a page added elsewhere, open child pages included, without a reload", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      await renderLive("/documents?project=WEB");

      const user = userEvent.setup({
        advanceTimers: vi.advanceTimersByTime.bind(vi),
      });

      await screen.findByRole("list", { name: "Documents" });
      await showChildPages(user, "Billing questions: a guide for support");
      addElsewhere("Late fees");
      expect(screen.queryByRole("link", { name: "Late fees" })).toBeNull();
      await passMinute();
      await expect(
        screen.findByRole("link", { name: "Late fees" }),
      ).resolves.toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows a document that another project starts to share", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    try {
      await renderLive("/documents?project=WEB");
      await screen.findByRole("list", { name: "Documents" });
      addElsewhere("Shared checklist", {
        projectKey: "MOB",
        parentId: null,
        linkedProjectKeys: ["WEB"],
      });
      await passMinute();
      await expect(
        screen.findByRole("list", { name: "Other documents" }),
      ).resolves.toHaveTextContent("Shared checklist");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the open pages again when a document changes live, and not for an issue", async () => {
    const { live } = await renderLive("/documents?project=WEB");

    const user = userEvent.setup();

    await screen.findByRole("list", { name: "Documents" });
    await showChildPages(user, "Billing questions: a guide for support");
    await waitFor(() => {
      expect(live.watched()).toContain("WEB");
    });
    addElsewhere("Late fees");

    const trees = countRequests(server.events, "/api/v1/documents");

    const files = countRequests(
      server.events,
      "/api/v1/projects/WEB/attachments",
    );

    act(() => {
      live.change("WEB", "fixture", "WEB-1");
    });
    await waitFor(() => {
      expect(files()).toBe(1);
    });
    expect(trees()).toBe(0);
    act(() => {
      live.documentChanged(webDocumentIds.brief);
    });
    await expect(
      screen.findByRole("link", { name: "Late fees" }),
    ).resolves.toBeVisible();
  });
});
