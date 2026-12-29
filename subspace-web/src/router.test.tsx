import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { setAuthMode } from "@/mocks/state.ts";
import { renderApp } from "@/test/render.tsx";

/** One address for every page route, its route ID and its tab title. */
const pages = [
  ["/sign-in", "/sign-in", "Sign in"],
  ["/awaiting-access", "/awaiting-access", "Waiting for access"],
  ["/problem", "/problem", "Problem"],
  ["/inbox", "/_shell/inbox", "Inbox"],
  ["/channels", "/_shell/channels/", "Channels"],
  ["/channels/comms", "/_shell/channels/comms", "Comms"],
  [
    "/channels/fleet-1/starbase",
    "/_shell/channels/$fleet/$channel",
    "Channels",
  ],
  ["/issues/mine", "/_shell/issues/mine", "My issues"],
  ["/issues?project=SUB&view=board", "/_shell/issues/", "Issues"],
  ["/issues/WEB-1", "/_shell/issues/$issueKey", "WEB-1"],
  ["/trackers?project=PLAT", "/_shell/trackers", "Trackers"],
  [
    "/project-evidence?project=PLAT",
    "/_shell/project-evidence/",
    "Project evidence",
  ],
  ["/initiatives", "/_shell/initiatives/", "Initiatives"],
  ["/initiatives/core", "/_shell/initiatives/$id", "Projects"],
  ["/projects?initiative=core", "/_shell/projects/", "Projects"],
  ["/documents", "/_shell/documents/", "Documents"],
  [
    "/projects/SUB/settings",
    "/_shell/projects/$projectKey/settings",
    "Project settings",
  ],
  ["/projects/SUB", "/_shell/projects/$projectKey/", "SUB"],
  ["/projects/PLAT/issues", "/_shell/projects/$projectKey/issues", "Issues"],
  [
    "/projects/PLAT/decisions",
    "/_shell/projects/$projectKey/decisions",
    "Decisions",
  ],
  [
    "/projects/PLAT/documents",
    "/_shell/projects/$projectKey/documents/",
    "Documents",
  ],
  [
    "/projects/PLAT/evidence",
    "/_shell/projects/$projectKey/evidence",
    "Project evidence",
  ],
  [
    "/projects/SUB/documents/doc-1",
    "/_shell/projects/$projectKey/documents/$documentId",
    "Document",
  ],
  [
    "/documents/PLAT-DOC-4?revision=2",
    "/_shell/documents/$reference",
    "PLAT-DOC-4",
  ],
  ["/decisions?status=open", "/_shell/decisions/", "Decisions"],
  ["/decisions/D-00042-PLAT", "/_shell/decisions/$decisionId", "D-00042-PLAT"],
  ["/admin/people", "/_shell/admin/people", "People"],
  ["/admin/access?initiative=core", "/_shell/admin/access", "Access"],
  ["/admin/fleet-access", "/_shell/admin_/fleet-access", "Fleet access"],
  ["/admin/fleet-activity", "/_shell/admin/fleet-activity", "Fleet activity"],
  ["/admin/document-types", "/_shell/admin/document-types", "Organisation"],
  ["/admin/unknown", "/_shell/admin/$", "Page not found"],
  ["/no/such/page", "/_shell/$", "Page not found"],
] as const;

/** Pages that send anyone else on are seen as the person they are for. */
function personaFor(routeId: string) {
  if (routeId === "/sign-in") return null;

  return routeId === "/awaiting-access" ? "waiting" : "admin";
}

/** The pairing page, shown only where the configuration offers pairing. */
const pairPage = "/pair";

/** Routes that only redirect or pass through, and the layouts. */
const redirects = [
  "/_shell/",
  "/_shell/admin/",
  "/auth/callback",
  "/_shell/documents/project/$projectKey/$documentId",
];

const layouts: readonly string[] = [
  "__root__",
  "/_shell",
  "/_shell/admin",
  "/_shell/channels",
  "/_shell/projects/$projectKey",
];

describe("routes", () => {
  it.each(pages)("%s sets the tab title", async (path, routeId, title) => {
    const { router } = await renderApp(path, { persona: personaFor(routeId) });

    await waitFor(() => {
      expect(document.title).toBe(`${title} · Subspace`);
    });
    expect(router.state.matches.at(-1)?.routeId).toBe(routeId);
  });

  it("sets the pairing page's tab title", async () => {
    setAuthMode("both");

    const { router } = await renderApp(pairPage, { persona: null });

    await waitFor(() => {
      expect(document.title).toBe("Pair this browser · Subspace");
    });
    expect(router.state.matches.at(-1)?.routeId).toBe(pairPage);
  });

  it("gives every page route a head with its title", async () => {
    const { router } = await renderApp("/sign-in");

    const missing = Object.values(router.routesById)
      .filter((route) => !layouts.includes(route.id))
      .filter((route) => route.options.head === undefined)
      .map((route) => route.id);

    expect(missing).toStrictEqual([]);
  });

  it("covers every route in the title table", async () => {
    const { router } = await renderApp("/sign-in");

    const listed = [
      ...pages.map(([, routeId]) => routeId),
      pairPage,
      ...redirects,
      ...layouts,
    ];

    expect(Object.keys(router.routesById).toSorted()).toStrictEqual(
      listed.toSorted(),
    );
  });

  it("sends a signed-out visitor from the auth callback to sign in", async () => {
    const { router } = await renderApp("/auth/callback", { persona: null });

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/sign-in");
    });
  });

  it("sends a signed-in person from the auth callback to their return address", async () => {
    const { router } = await renderApp("/auth/callback", {
      returnUrl: "/decisions?status=open",
    });

    await waitFor(() => {
      expect(router.state.location.href).toBe("/decisions?status=open");
    });
  });

  it("redirects /admin to People", async () => {
    const { router } = await renderApp("/admin");

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/admin/people");
    });
  });

  it("shows Needs you at /", async () => {
    const { router } = await renderApp("/");

    await expect(
      screen.findByRole("heading", { level: 1, name: "Needs you" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe("/");
  });

  it("parses known search values to their types", async () => {
    const { router } = await renderApp(
      "/decisions?status=open&assignedToMe=true&extra=1&q=%20",
    );

    await waitFor(() => {
      expect(router.state.matches.at(-1)?.search).toMatchObject({
        status: "open",
        project: undefined,
        maker: undefined,
        assignedToMe: true,
        q: undefined,
      });
    });
  });
});
