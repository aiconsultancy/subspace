import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

function crumb(name: string) {
  const trail = screen.getByRole("navigation", { name: "Breadcrumb" });

  return within(trail).getByRole("link", { name });
}

async function openTracker(path: string) {
  const user = userEvent.setup();
  const app = await renderApp(path);

  await user.click(await screen.findByText("Live updates for the web app"));
  await screen.findByText("A tracker’s state follows its sub-issues.");

  return { ...app, user };
}

describe("the issue return trail", () => {
  it("keeps a filtered tracker view through a child, its parent and Back", async () => {
    const { user, router } = await openTracker(
      "/trackers?project=PLAT&view=active&q=live",
    );

    const child = "Stream issue changes to the web app over server-sent events";

    await user.click(await screen.findByText(child));
    await screen.findByRole("heading", { name: "PLAT-31" });
    await user.click(crumb("PLAT-1"));
    await screen.findByText("A tracker’s state follows its sub-issues.");
    act(() => {
      router.history.back();
    });
    await screen.findByRole("heading", { name: "PLAT-31" });
    await user.click(crumb("Trackers"));
    await screen.findByText("Live updates for the web app");

    expect(router.state.location.pathname).toBe("/trackers");
    expect(router.state.location.search).toMatchObject({
      project: "PLAT",
      view: "active",
      q: "live",
      layout: "list",
    });
  });

  it.each(["list", "board"])("restores the filtered %s", async (layout) => {
    const { user, router } = await openTracker(
      `/issues?layout=${layout}&project=PLAT&q=live`,
    );

    await user.click(crumb("Issues"));
    await screen.findByText("Live updates for the web app");

    expect(router.state.location.search).toMatchObject({
      project: "PLAT",
      layout,
      q: "live",
    });
  });

  it("returns from a detail to the same project tab with its filters", async () => {
    const { user, router } = await openTracker(
      "/projects/PLAT/issues?layout=list&q=live",
    );

    expect(crumb("Issues")).toHaveAttribute(
      "href",
      expect.stringContaining("/projects/PLAT/issues?"),
    );
    await user.click(crumb("Issues"));
    await screen.findByRole("navigation", { name: "Platform API pages" });
    expect(router.state.location.search).toMatchObject({
      layout: "list",
      q: "live",
    });
    expect(router.state.location.search.project).toBeUndefined();
  });

  it("forgets the trail on access change while the issue is open", async () => {
    const { services } = await openTracker("/trackers?project=PLAT&q=live");

    expect(crumb("Trackers")).toHaveAttribute(
      "href",
      expect.stringContaining("q=live"),
    );
    act(() => {
      services.accessResets.run();
    });
    await screen.findByRole("navigation", { name: "Breadcrumb" });
    expect(crumb("Issues")).toHaveAttribute("href", "/issues?project=PLAT");
  });

  it("keeps the trail when the next issue opens before the first one loads", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    onTestFinished(() => {
      resolve();
    });
    server.use(
      http.get("*/api/v1/issues/PLAT-1", async () => {
        await promise;
      }),
    );

    const { router } = await renderApp("/trackers?project=PLAT&q=live");
    await userEvent
      .setup()
      .click(await screen.findByText("Live updates for the web app"));
    await screen.findByRole("heading", { name: "PLAT-1" });
    act(() => {
      router.history.push("/issues/PLAT-31");
    });
    await screen.findByText(
      "Stream issue changes to the web app over server-sent events",
    );

    expect(crumb("Trackers")).toHaveAttribute(
      "href",
      expect.stringContaining("q=live"),
    );
  });

  it("starts a fresh trail after visiting My issues", async () => {
    const { router } = await openTracker("/trackers?project=PLAT&q=live");
    act(() => {
      router.history.push("/issues/mine");
    });
    await screen.findByRole("heading", { name: "My issues" });
    act(() => {
      router.history.push("/issues/PLAT-31");
    });
    await screen.findByText(
      "Stream issue changes to the web app over server-sent events",
    );

    expect(crumb("Issues")).toHaveAttribute("href", "/issues?project=PLAT");
  });

  it("remembers a project board away from the original trail and forgets it on access reset", async () => {
    const { router, services } = await renderApp(
      "/issues?project=PLAT&layout=board&q=live",
    );

    await screen.findByText("Live updates for the web app");
    act(() => {
      router.history.push("/issues?project=MOB&layout=list");
    });
    await screen.findByText("Offline mode");
    act(() => {
      router.history.push("/issues/mine");
    });
    await screen.findByRole("heading", { name: "My issues" });
    act(() => {
      router.history.push("/issues/PLAT-1");
    });
    await screen.findByText("A tracker’s state follows its sub-issues.");

    const link = crumb("Issues");
    expect(link).toHaveAttribute(
      "href",
      expect.stringContaining("project=PLAT"),
    );
    expect(link).toHaveAttribute(
      "href",
      expect.stringContaining("layout=board"),
    );
    expect(link).toHaveAttribute("href", expect.stringContaining("q=live"));
    act(() => {
      services.accessResets.run();
    });
    await screen.findByRole("navigation", { name: "Breadcrumb" });
    expect(crumb("Issues")).toHaveAttribute("href", "/issues?project=PLAT");
  });

  it("offers the saved project view alongside the tracker trail", async () => {
    const { router } = await renderApp(
      "/issues?project=PLAT&layout=list&q=live",
    );

    await screen.findByText("Live updates for the web app");
    act(() => {
      router.history.push("/trackers?project=PLAT");
    });
    await screen.findByRole("heading", { name: "Trackers" });
    const user = userEvent.setup();
    await user.click(await screen.findByText("Live updates for the web app"));
    await screen.findByText("A tracker’s state follows its sub-issues.");
    expect(crumb("Trackers")).toHaveAttribute(
      "href",
      expect.stringContaining("/trackers?"),
    );
    expect(crumb("PLAT · Platform API")).toHaveAttribute(
      "href",
      "/projects/PLAT",
    );
    await user.click(crumb("Issue list"));
    await screen.findByText("Live updates for the web app");
    expect(router.state.location.search).toMatchObject({
      project: "PLAT",
      layout: "list",
      q: "live",
    });
  });

  it("keeps a direct link global after visiting a filtered project board", async () => {
    const { router } = await renderApp(
      "/projects/PLAT/issues?layout=board&q=live",
    );

    await screen.findByText("Live updates for the web app");
    act(() => {
      router.history.push("/issues/mine");
    });
    await screen.findByRole("heading", { name: "My issues" });
    act(() => {
      router.history.push("/issues/PLAT-1");
    });
    await screen.findByText("A tracker’s state follows its sub-issues.");

    expect(crumb("Issues")).toHaveAttribute("href", "/issues?project=PLAT");
  });

  it("scopes the global Issues list to the project of a direct link", async () => {
    await renderApp("/issues/PLAT-1");
    await screen.findByText("A tracker’s state follows its sub-issues.");

    expect(crumb("Issues")).toHaveAttribute("href", "/issues?project=PLAT");
  });
});
