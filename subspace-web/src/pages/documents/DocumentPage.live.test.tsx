import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import {
  countRequests,
  renderLive,
} from "@/pages/projects/testing/live-transport.ts";
import { server } from "@/test/msw-server.ts";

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
