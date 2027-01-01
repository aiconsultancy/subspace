import { act, screen, waitFor } from "@testing-library/react";
import { http } from "msw";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { renderBreaking } from "@/test/breaking-stream.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { setTab } from "@/test/tab.ts";

import type { Services } from "./services.ts";

/** The paths asked for from now on, until the test ends. */
function recordReads() {
  const reads: string[] = [];

  const note = ({ request }: { readonly request: Request }) => {
    const { pathname, search } = new URL(request.url);

    reads.push(pathname.replace("/api/v1/", "") + search);
  };

  server.events.on("request:start", note);
  onTestFinished(() => {
    server.events.removeListener("request:start", note);
  });

  return reads;
}

async function openLive(
  path: string,
  {
    projects = ["PLAT"],
    whenOpen,
  }: {
    projects?: readonly string[];
    whenOpen?: () => void;
  } = {},
) {
  const reads = recordReads();

  const { live, services } = await renderLive(path, {
    api: "organisation",
    badges: true,
  });

  await waitFor(() => expect(live.connections()).toBe(1));
  whenOpen?.();

  // The menu loads its parts on their own, and each part its reads.
  await screen.findByRole("link", { name: /^Channels\s*\d/u });
  await screen.findByRole("link", { name: /^Admin/u });

  /** Every read has ended, and every project that the page shows is watched. */
  const settled = async () => {
    await waitFor(() => {
      expect(services.live.getStatus()).toBe("live");
      expect(live.watched()).toStrictEqual(services.live.projectKeys);
      expect(live.watched()).toStrictEqual(
        expect.arrayContaining([...projects]),
      );
      expect(services.queryClient.isFetching()).toBe(0);
    });
  };

  await settled();

  return { live, reads, services, settled };
}

/** How often each read that is on screen has had an answer. The check of every two minutes is none of them. */
const answers = ({ queryClient }: Services) =>
  queryClient
    .getQueryCache()
    .findAll({
      type: "active",
      predicate: ({ queryKey }) => queryKey[0] !== "channel-status-check",
    })
    .map(({ queryKey, state }) => ({ queryKey, count: state.dataUpdateCount }));

const pages = [
  "/",
  "/channels",
  "/projects/PLAT/issues",
  "/issues/PLAT-4",
  `/initiatives/${initiativeIds.platform}`,
];

describe("the live stream under an open page", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(pages)(
    "%s reads nothing when it is renewed, and everything once after a loss",
    async (path) => {
      const { live, reads, services, settled } = await openLive(path);

      const reconnect = async (end: () => void) => {
        const before = live.connections();

        reads.length = 0;
        act(end);
        await waitFor(() => expect(live.connections()).toBe(before + 1));
        await settled();
      };

      await reconnect(live.renew);
      await reconnect(live.renew);
      expect(reads).toStrictEqual([]);

      const before = answers(services);

      await reconnect(live.lose);
      await waitFor(() => {
        expect(answers(services)).toStrictEqual(
          before.map(({ queryKey, count }) => ({ queryKey, count: count + 1 })),
        );
      });
      await settled();
      expect(new Set(reads).size).toBe(reads.length);
    },
  );

  it("reads nothing twice on a page that learns its project once the stream is open", async () => {
    const open = Promise.withResolvers<undefined>();

    server.use(
      http.get("*/api/v1/issues/PLAT-4", async () => {
        await open.promise;
      }),
    );

    const page = await openLive("/issues/PLAT-4", {
      whenOpen: () => {
        open.resolve(undefined);
      },
    });

    expect(page.live.connections()).toBe(2);
    expect(page.reads).toContain("issues/PLAT-4");
    expect(new Set(page.reads).size).toBe(page.reads.length);
  });

  it("reads the lists of projects and people again when one changed", async () => {
    const { live, reads, settled } = await openLive("/admin/people", {
      projects: [],
    });

    reads.length = 0;
    act(live.directoryChanged);
    await waitFor(() => {
      const paths = reads.map((read) => read.split("?")[0]);

      expect(paths).toStrictEqual(
        expect.arrayContaining(["me", "projects", "users"]),
      );
    });
    await settled();
  });

  it("reads nothing for a hidden tab until it is seen", async () => {
    const { live, reads, services, settled } = await openLive("/issues/PLAT-4");

    setTab("hidden");
    reads.length = 0;
    act(live.lose);
    await waitFor(() => expect(live.connections()).toBe(2));
    act(() => live.change("PLAT", "issue-4", "PLAT-4"));
    await settled();
    expect(reads).toStrictEqual([]);

    setTab("visible");
    await waitFor(() => expect(reads).toContain("issues/PLAT-4"));
    await settled();
    expect(reads).toContain("me?includeDirectory=true");
    expect(new Set(reads).size).toBe(reads.length);
    expect(services.queryClient.isFetching()).toBe(0);
  });

  it("goes on from the first of two missed changes when the stream breaks between them", async () => {
    const stream = await renderBreaking("/projects/PLAT/issues", {
      start: "PLAT-9",
      "PLAT-9": "PLAT-10",
    });

    await waitFor(() => expect(stream.watched()).toStrictEqual(["PLAT"]));
    stream.asked.length = 0;
    act(stream.end);

    await expect(screen.findByText("Renamed PLAT-9")).resolves.toBeVisible();
    await expect(screen.findByText("Renamed PLAT-10")).resolves.toBeVisible();
    expect(stream.asked).toStrictEqual(["start", "PLAT-9", "PLAT-10"]);
  });
});
