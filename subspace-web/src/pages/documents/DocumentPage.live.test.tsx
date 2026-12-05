import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { editIssue, fetchIssue } from "@/integrations/issues/api.ts";
import { refKeys } from "@/integrations/refs/keys.ts";
import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

import type { ResolvedRef } from "@/integrations/refs/types.ts";

const platTwelve = issueIdOf("PLAT-12");

describe("an issue document, live", () => {
  it("reads the document again when its issue changes", async () => {
    const reads = countRequests(server.events, "/api/v1/documents/PLAT-DOC-4");
    const { live } = await renderLive("/documents/PLAT-DOC-4");

    await expect(
      screen.findByRole("link", {
        name: /PLAT-12 Issue short-lived API tokens/u,
      }),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    const before = reads();

    live.change("PLAT", platTwelve, "PLAT-12");

    await waitFor(() => {
      expect(reads()).toBeGreaterThan(before);
    });
  });

  it("renames an issue tile when the issue changes", async () => {
    const { live, services } = await renderLive("/documents/PLAT-DOC-4");
    const tileKey = refKeys.ref("issue", "PLAT-12");
    const tile = () => services.queryClient.getQueryData<ResolvedRef>(tileKey);

    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    // The Markdown's PLAT-12 tile has resolved.
    await waitFor(() => {
      expect(tile()).toMatchObject({
        title: "Issue short-lived API tokens to agents",
      });
    });

    const current = await fetchIssue(services.api, "PLAT-12");

    await editIssue(services.api, "PLAT-12", {
      version: current.version,
      title: "Issue tokens that expire",
    });
    live.change("PLAT", platTwelve, "PLAT-12");

    await waitFor(() => {
      expect(tile()).toMatchObject({ title: "Issue tokens that expire" });
    });
  });

  it("ignores a change to another issue in the project", async () => {
    const reads = countRequests(server.events, "/api/v1/documents/PLAT-DOC-4");
    const { live } = await renderLive("/documents/PLAT-DOC-4");

    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    const before = reads();

    live.change("PLAT", "00000000-0000-4000-8000-0000000009ff", "PLAT-99");

    await expect(
      screen.findByRole("link", { name: "Revision 5" }),
    ).resolves.toBeVisible();
    expect(reads()).toBe(before);
  });
});
