import { act, screen, waitFor, within } from "@testing-library/react";
import { http } from "msw";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { loadSearch, openSearch } from "@/test/search.ts";

import type { UserEvent } from "@testing-library/user-event";

/** Holds an answer of the mock API until the test releases it. */
function hold(method: "get" | "post", path: string) {
  const { promise, resolve } = Promise.withResolvers<undefined>();

  server.use(
    http[method](path, async () => {
      await promise;

      return undefined;
    }),
  );

  return () => {
    resolve(undefined);
  };
}

const drawer = () => screen.findByRole("dialog", { name: "New issue" });

async function newIssue() {
  const { user, input } = await openSearch();

  await user.type(input, "new issue{Enter}");
  await drawer();

  return user;
}

async function closed() {
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
}

/** Creates an issue, and closes the drawer before the API answers. */
async function closeWhileSaving(user: UserEvent) {
  const release = hold("post", "*/api/v1/issues");

  await user.type(screen.getByRole("textbox", { name: "Title" }), "Notes");
  await user.type(screen.getByRole("textbox", { name: "Summary" }), "Read.");
  await user.click(screen.getByRole("button", { name: "Create issue" }));
  await screen.findByRole("button", { name: "Saving…" });
  await user.keyboard("{Escape}");
  await closed();

  return release;
}

describe("the New issue drawer that search opens", () => {
  beforeAll(async () => loadSearch("/decisions"), 60_000);

  it("tells of an issue saved after it closed, and does not go there later", async () => {
    const { router } = await renderApp("/decisions?project=MOB");
    const user = await newIssue();
    const release = await closeWhileSaving(user);

    release();
    await expect(
      screen.findByRole("link", { name: /^MOB-\d+$/u }),
    ).resolves.toBeVisible();

    await newIssue();
    await user.keyboard("{Escape}");
    await closed();
    expect(
      screen.getByRole("button", { name: "Search workspace" }),
    ).toHaveFocus();
    expect(router.state.location.href).toBe("/decisions?project=MOB");
  });

  it("keeps the next draft when the issue before it is saved", async () => {
    await renderApp("/decisions?project=MOB");

    const release = await closeWhileSaving(await newIssue());
    const user = await newIssue();

    await user.type(screen.getByRole("textbox", { name: "Title" }), "Next");
    release();
    await screen.findByRole("link", { name: /^MOB-\d+$/u, hidden: true });
    expect(
      within(await drawer()).getByRole("textbox", { name: "Title" }),
    ).toHaveValue("Next");
  });

  it("reads nothing more once it has closed", async () => {
    const { services } = await renderApp("/inbox");

    await screen.findByRole("link", { name: /^Channels/u });
    await vi.dynamicImportSettled();

    const refreshed = async () => {
      const asked = new Set<string>();

      const note = ({ request }: { readonly request: Request }) => {
        asked.add(new URL(request.url).pathname);
      };

      server.events.on("request:start", note);
      await services.queryClient.invalidateQueries();
      server.events.removeListener("request:start", note);

      return asked;
    };

    const before = await refreshed();
    const user = await newIssue();

    await user.keyboard("{Escape}");
    await closed();
    await expect(refreshed()).resolves.toStrictEqual(before);
  });

  it("closes when the person's access changes", async () => {
    const { live } = await renderLive("/issues/PLAT-31");

    // The stream connects again as the page says what it watches.
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    await newIssue();
    act(() => {
      live.accessChanged();
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });
});
