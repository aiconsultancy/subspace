import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { axe } from "jest-axe";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { failNext, setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";

async function rows() {
  const list = await screen.findByRole("list", { name: "Decisions" });

  return within(list).getAllByRole("listitem");
}

describe("the decisions log", () => {
  describe("the decisions log", () => {
    it.each([
      [
        "/projects/PLAT/decisions",
        "?status=all&maker=agent&q=rotate",
        "Projects",
        undefined,
      ],
      [
        "/decisions",
        "?project=PLAT&status=all&maker=agent&q=rotate",
        "Decisions",
        "PLAT",
      ],
    ])(
      "returns to the filtered log at %s",
      async (path, query, section, project) => {
        const { router } = await renderApp(path + query);
        const user = userEvent.setup();
        await user.click(
          await screen.findByRole("link", { name: /^D-00042-PLAT: /u }),
        );

        const trail = await screen.findByRole("navigation", {
          name: "Breadcrumb",
        });

        await user.click(
          within(trail).getByRole("link", { name: "Decisions" }),
        );
        await rows();
        expect(router.state.location.pathname).toBe(path);
        expect(router.state.location.search).toMatchObject({
          status: "all",
          maker: "agent",
          q: "rotate",
        });
        expect(router.state.location.search.project).toBe(project);
        expect(
          within(screen.getByRole("list", { name: "Work" })).getByRole("link", {
            current: "page",
          }),
        ).toHaveTextContent(section);
      },
    );

    it.each(["", "?projectLog=true&project=%20"])(
      "links direct visits with search %j back to the global log",
      async (search) => {
        await renderApp("/decisions/D-00042-PLAT" + search);

        const trail = await screen.findByRole("navigation", {
          name: "Breadcrumb",
        });

        expect(
          within(trail).getByRole("link", { name: "Decisions" }),
        ).toHaveAttribute("href", "/decisions");
      },
    );

    it("opens on Proposed with counts and rows", async () => {
      const { container } = await renderApp("/decisions");

      await expect(rows()).resolves.toHaveLength(10);
      await expect(
        screen.findByRole("button", { name: "Proposed 10", pressed: true }),
      ).resolves.toBeVisible();
      expect(screen.getByRole("button", { name: /^All \d+$/u })).toBeVisible();
      expect(
        screen.getByRole("link", { name: /^D-00042-PLAT: / }),
      ).toHaveAttribute("href", "/decisions/D-00042-PLAT");
      await expect(axe(container)).resolves.toHaveNoViolations();
    });

    it("shows each proposal’s responders directly in the log", async () => {
      await renderApp("/decisions");

      const list = within(
        await screen.findByRole("list", { name: "Decisions" }),
      );

      expect(
        list.getByText("Any can approve · Ada Kim, Rui Barros"),
      ).toBeVisible();
      expect(list.getByText("Approver · Rui Barros")).toBeVisible();
      expect(list.getByText("Assigned to Ada Kim")).toBeVisible();
      expect(list.getByText("Assigned to Rui Barros")).toBeVisible();
      expect(list.getAllByText("Open to eligible people")).toHaveLength(2);
    });

    it("keeps the status and filters in the address", async () => {
      const user = userEvent.setup();
      const { router } = await renderApp("/decisions");

      await user.click(
        await screen.findByRole("button", { name: /^Accepted \d+$/u }),
      );
      await user.selectOptions(screen.getByLabelText("Project"), "MOB");
      await user.selectOptions(screen.getByLabelText("Proposed by"), "human");

      await waitFor(() => {
        expect(router.state.location.href).toBe(
          "/decisions?status=accepted&project=MOB&maker=human",
        );
      });
    });

    it("searches as the person types, replacing the history entry", async () => {
      const user = userEvent.setup();
      const { router } = await renderApp("/decisions?status=all");

      await rows();
      await user.type(
        screen.getByRole("searchbox", { name: "Search decisions" }),
        "rotate agent{Enter}",
      );

      await waitFor(() => {
        expect(router.state.location.search).toMatchObject({
          q: "rotate agent",
        });
      });
      await expect(rows()).resolves.toHaveLength(1);
    });

    it("keeps a search applied in the same moment as another filter", async () => {
      const { router } = await renderApp("/decisions?status=all");

      await rows();

      const search = screen.getByRole("searchbox", {
        name: "Search decisions",
      });

      act(() => {
        fireEvent.change(search, { target: { value: "rotate" } });
        fireEvent.keyDown(search, { key: "Enter" });
        fireEvent.click(screen.getByRole("button", { name: "Assigned to me" }));
      });

      await waitFor(() => {
        expect(router.state.location.search).toMatchObject({
          status: "all",
          assignedToMe: true,
          q: "rotate",
        });
      });
    });

    it("shows more decisions on request", async () => {
      const user = userEvent.setup();

      await renderApp("/decisions?status=all");

      await expect(rows()).resolves.toHaveLength(50);
      await user.click(screen.getByRole("button", { name: "Show more" }));

      await waitFor(async () => {
        await expect(rows()).resolves.not.toHaveLength(50);
      });
      expect(
        screen.queryByRole("button", { name: "Show more" }),
      ).not.toBeInTheDocument();
    });

    it("marks proposals without a primary issue", async () => {
      await renderApp("/decisions");

      await rows();
      expect(screen.getAllByText("No primary issue")).not.toHaveLength(0);
    });

    it("filters to proposals assigned to the person", async () => {
      const user = userEvent.setup();

      await renderApp("/decisions");

      await rows();
      await user.click(screen.getByRole("button", { name: "Assigned to me" }));

      await waitFor(async () => {
        await expect(rows()).resolves.toHaveLength(1);
      });
      expect(
        screen.getByRole("button", { name: "Assigned to me", pressed: true }),
      ).toBeVisible();
    });

    it("says when nothing matches, and clears the filters", async () => {
      const user = userEvent.setup();

      await renderApp("/decisions?q=nothing-like-this");

      await expect(
        screen.findByRole("heading", { name: "No decisions match" }),
      ).resolves.toBeVisible();
      await user.click(screen.getByRole("button", { name: "Clear filters" }));
      await expect(rows()).resolves.toHaveLength(10);
    });

    it("cancels a queued search when clearing filters", async () => {
      const { router } = await renderApp("/decisions?q=no-match");

      const clear = await screen.findByRole("button", {
        name: "Clear filters",
      });

      const search = screen.getByRole("searchbox", {
        name: "Search decisions",
      });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      try {
        fireEvent.change(search, { target: { value: "queued draft" } });
        expect(search).toHaveValue("queued draft");
        fireEvent.click(clear);
        expect(search).toHaveValue("");
        await act(async () => vi.advanceTimersByTimeAsync(300));
      } finally {
        vi.useRealTimers();
      }

      await expect(rows()).resolves.toHaveLength(10);
      expect(search).toHaveValue("");
      expect(router.state.location.searchStr).toBe("");
    });

    it("says when a tab is empty", async () => {
      await renderApp("/decisions?status=superseded&project=MOB");

      await expect(
        screen.findByRole("heading", { name: "No superseded decisions" }),
      ).resolves.toBeVisible();
      await expect(
        screen.findByText("Superseded decisions in Mobile app appear here."),
      ).resolves.toBeVisible();
    });

    it("keeps the project when clearing the filters", async () => {
      const user = userEvent.setup();

      const { router } = await renderApp(
        "/decisions?project=MOB&maker=agent&q=nothing-like-this",
      );

      await user.click(
        await screen.findByRole("button", { name: "Clear filters" }),
      );
      await expect(rows()).resolves.not.toHaveLength(0);
      expect(router.state.location.searchStr).toBe("?project=MOB");
      expect(
        screen.getByRole("region", { name: "Decision log" }),
      ).toHaveFocus();
    });

    it.each([
      ["?project=MOB", ""],
      ["?project=NOPE&q=nothing-like-this", "?q=nothing-like-this"],
    ])(
      "leads a viewer on from %s, which they cannot open",
      async (search, left) => {
        const user = userEvent.setup();

        const { container, router } = await renderApp(`/decisions${search}`, {
          persona: "viewer",
        });

        await expect(
          screen.findByRole("heading", { name: "Project not found" }),
        ).resolves.toBeVisible();
        await expect(axe(container)).resolves.toHaveNoViolations();
        await user.click(
          screen.getByRole("button", { name: "Show all projects" }),
        );
        await waitFor(() => {
          expect(router.state.location.searchStr).toBe(left);
        });
        expect(
          screen.getByRole("region", { name: "Decision log" }),
        ).toHaveFocus();
        expect(
          screen.queryByRole("heading", { name: "Project not found" }),
        ).toBeNull();
      },
    );

    it("shows a project that is not in the select by its key", async () => {
      await renderApp("/decisions?project=NOPE");

      await expect(
        screen.findByRole("option", { name: "NOPE", selected: true }),
      ).resolves.toBeVisible();
    });

    it("names a project by its key, with a way out, when the projects do not load", async () => {
      const user = userEvent.setup();

      server.use(
        http.get("*/api/v1/projects", () =>
          HttpResponse.json({}, { status: 503 }),
        ),
      );

      const { router } = await renderApp(
        "/decisions?project=MOB&status=superseded",
      );

      await expect(
        screen.findByText("Superseded decisions in MOB appear here."),
      ).resolves.toBeVisible();
      await user.click(
        await screen.findByRole("button", { name: "Show all projects" }),
      );
      await expect(rows()).resolves.not.toHaveLength(0);
      expect(router.state.location.searchStr).toBe("?status=superseded");
    });

    it("leads out of a project from its rows when the projects do not load", async () => {
      const user = userEvent.setup();

      server.use(
        http.get("*/api/v1/projects", () =>
          HttpResponse.json({}, { status: 503 }),
        ),
      );

      const { router } = await renderApp("/decisions?project=MOB");

      await expect(rows()).resolves.not.toHaveLength(0);

      const project = await screen.findByRole("combobox", { name: "Project" });

      expect(project).toHaveDisplayValue("MOB");
      await user.selectOptions(project, "All projects");
      await waitFor(() => {
        expect(project).not.toBeInTheDocument();
      });
      expect(router.state.location.searchStr).toBe("");
      expect(
        screen.getByRole("combobox", { name: "Proposed by" }),
      ).toHaveFocus();
    });

    it("shows a failed read with Try again", async () => {
      const user = userEvent.setup();

      // The first read and both retries fail.
      for (let attempt = 0; attempt < 3; attempt += 1)
        failNext({ status: 503, path: "/decisions/counts", method: "GET" });

      await renderApp("/decisions");

      await user.click(
        await screen.findByRole("button", { name: "Try again" }),
      );
      await expect(rows()).resolves.toHaveLength(10);
    });

    it("is read-only for a viewer", async () => {
      const { container } = await renderApp("/decisions", {
        persona: "viewer",
      });

      await expect(rows()).resolves.toHaveLength(8);
      expect(
        screen.queryByRole("button", { name: "Log a decision" }),
      ).not.toBeInTheDocument();
      expect(screen.getByText(/You can view Platform/u)).toBeVisible();
      await expect(axe(container)).resolves.toHaveNoViolations();
    });
  });
});

/**
 * A list of several projects that always has another page and names one
 * person. Returns the projects whose own list is read.
 */
function cutOffJointList() {
  const own: string[] = [];
  const person = { id: "joint", displayName: "Joint List", kind: "human" };

  server.use(
    http.get("*/api/v1/users", ({ request }) => {
      const project = new URL(request.url).searchParams.get("project");

      if (project === null)
        return HttpResponse.json({ items: [person], nextCursor: "more" });

      own.push(project);

      return;
    }),
  );

  return own;
}

type RenderedApp = Pick<Awaited<ReturnType<typeof renderApp>>, "services">;

async function everythingRead({ services }: RenderedApp) {
  await waitFor(() => {
    expect(services.queryClient.isFetching()).toBe(0);
  });
}

/** How many observers each people list in use has. */
function peopleObservers({ services }: RenderedApp) {
  return services.queryClient
    .getQueryCache()
    .findAll({ queryKey: ["people"], type: "active" })
    .map((query) => query.getObserversCount());
}

describe("assignee filter", () => {
  it("asks once for the people of every project", async () => {
    const reads: string[][] = [];

    server.use(
      http.get("*/api/v1/users", ({ request }) => {
        reads.push(new URL(request.url).searchParams.getAll("projectKeys"));
      }),
    );
    const app = await renderApp("/decisions", { persona: "contributor" });
    await screen.findByRole("option", { name: "Rui Barros" });

    await everythingRead(app);
    expect(peopleObservers(app)).toStrictEqual([1]);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toStrictEqual(expect.arrayContaining(["MOB", "PLAT"]));
  });

  it("adds each project's own list where the page cap cuts off the joint one", async () => {
    const reads = cutOffJointList();

    const app = await renderApp("/decisions", { persona: "contributor" });
    await screen.findByRole("option", { name: "Rui Barros" });

    await everythingRead(app);
    // Each list is watched once: the joint one, then one for each project.
    expect(peopleObservers(app)).toStrictEqual(
      ["joint", ...reads].map(() => 1),
    );
    expect(screen.getByRole("option", { name: "Joint List" })).toBeVisible();
    expect(reads).toStrictEqual(expect.arrayContaining(["MOB", "PLAT"]));
    expect(new Set(reads).size).toBe(reads.length);
  });

  it("retries just the project's own list that failed after the joint one", async () => {
    const user = userEvent.setup();
    const reads = cutOffJointList();

    failNext({ status: 422, path: "/api/v1/users", method: "GET" });
    const app = await renderApp("/decisions", { persona: "contributor" });

    const retry = await screen.findByRole("button", {
      name: "Retry assignees",
    });

    await everythingRead(app);
    const count = reads.length;

    await user.click(retry);
    await waitFor(() => {
      expect(retry).not.toBeInTheDocument();
    });
    expect(reads).toHaveLength(count + 1);
    expect(reads.at(-1)).toBe(reads[0]);
  });

  it("asks an older API project by project and retries just the failed directory", async () => {
    const user = userEvent.setup();
    const reads: (string | null)[] = [];

    setPersona("contributor");
    const { body: me } = await call<Me>("/me");

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...me,
          features: me.features.filter((name) => name !== "peopleByProjects"),
        }),
      ),
      http.get("*/api/v1/users", ({ request }) => {
        reads.push(new URL(request.url).searchParams.get("project"));
      }),
    );
    failNext({ status: 422, path: "/api/v1/users", method: "GET" });
    await renderApp("/decisions", { persona: "contributor" });

    const notice = await screen.findByText(
      "The assignee list may be incomplete.",
    );

    await screen.findByRole("option", { name: "Rui Barros" });
    const count = reads.length;
    expect(count).toBeGreaterThan(1);

    await user.click(screen.getByRole("button", { name: "Retry assignees" }));
    await waitFor(() => {
      expect(notice).not.toBeInTheDocument();
    });
    expect(reads).toHaveLength(count + 1);
    expect(reads.at(-1)).toBe(reads[0]);
    expect(screen.getByRole("combobox", { name: "Assignee" })).toHaveFocus();
  });

  it("keeps Retry focused after another failure and lets the reader try again", async () => {
    const user = userEvent.setup();

    const failure = {
      status: 422,
      path: "/api/v1/users",
      method: "GET",
    } as const;

    failNext(failure);
    await renderApp("/decisions?project=PLAT", { persona: "viewer" });

    const retry = await screen.findByRole("button", {
      name: "Retry assignees",
    });

    const { promise, resolve } = Promise.withResolvers<void>();

    onTestFinished(() => {
      resolve();
    });
    server.use(
      http.get("*/api/v1/users", async () => {
        await promise;
      }),
    );
    failNext(failure);
    await user.click(retry);
    await screen.findByText("Checking assignees…");
    expect(retry).toHaveFocus();
    resolve();
    await screen.findByText("Assignees could not be loaded.");
    expect(retry).toHaveFocus();

    await user.keyboard("{Enter}");
    await screen.findByRole("option", { name: "Rui Barros" });
    expect(screen.getByRole("combobox", { name: "Assignee" })).toHaveFocus();
  });

  it("names the chosen assignee while the list of another project loads", async () => {
    const user = userEvent.setup();

    const app = await renderApp(
      "/decisions?assigneeId=00000000-0000-4000-8000-000000000002",
      { persona: "contributor" },
    );

    await screen.findByRole("option", { name: "Rui Barros" });
    const assignee = screen.getByRole("combobox", { name: "Assignee" });
    const { promise, resolve } = Promise.withResolvers<void>();
    const asked = vi.fn<(project: string | null) => void>();

    onTestFinished(() => {
      resolve();
    });
    server.use(
      http.get("*/api/v1/users", async ({ request }) => {
        asked(new URL(request.url).searchParams.get("project"));
        await promise;
      }),
    );
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Project" }),
      "PLAT",
    );
    await waitFor(() => {
      expect(asked).toHaveBeenCalledWith("PLAT");
    });
    expect(assignee).toHaveDisplayValue("Rui Barros");

    resolve();
    await everythingRead(app);
    expect(assignee).toHaveDisplayValue("Rui Barros");
  });

  it("retains the selected assignee and results until a failed lookup recovers", async () => {
    const user = userEvent.setup();
    failNext({ status: 422, path: "/api/v1/users", method: "GET" });

    const path =
      "/decisions?project=PLAT&assigneeId=00000000-0000-4000-8000-000000000002";

    const { router } = await renderApp(path, { persona: "viewer" });

    const retry = await screen.findByRole("button", {
      name: "Retry assignees",
    });

    const assignee = screen.getByRole("combobox", { name: "Assignee" });
    expect(assignee).toHaveAccessibleDescription(
      "Assignees could not be loaded.",
    );
    expect(assignee).toHaveDisplayValue("Selected assignee");
    await expect(rows()).resolves.toHaveLength(1);
    await user.click(retry);
    await screen.findByRole("option", { name: "Rui Barros" });
    expect(assignee).toHaveDisplayValue("Rui Barros");

    expect(router.state.location.href).toBe(path);
  });

  it("opens shared assignments across all statuses and writes canonical filters", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/decisions?assignee=me");
    await expect(
      screen.findByRole("button", { name: /^All \d+$/u, pressed: true }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("button", { name: "Assigned to me", pressed: true }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Proposed 1" }));
    await waitFor(() =>
      expect(router.state.location.href).toBe("/decisions?assignedToMe=true"),
    );
    await expect(rows()).resolves.toHaveLength(1);
  });

  it.each([
    ["ALL", /^All \d+$/u],
    ["unknown", /^Proposed 10$/u],
  ] as const)("uses the right status for assignee=%s", async (alias, name) => {
    await renderApp("/decisions?assignee=" + alias);
    await expect(
      screen.findByRole("button", { name, pressed: true }),
    ).resolves.toBeVisible();
  });

  it("keeps a shared assignee UUID and an explicit status", async () => {
    const id = "00000000-0000-4000-8000-000000000002";
    await renderApp("/decisions?assignee=" + id + "&status=proposed");
    await screen.findByRole("option", { name: "Rui Barros" });
    expect(screen.getByRole("combobox", { name: "Assignee" })).toHaveValue(id);
    await expect(
      screen.findByRole("button", { name: "Proposed 1", pressed: true }),
    ).resolves.toBeVisible();
    await expect(rows()).resolves.toHaveLength(1);
  });

  it.each(["assignedToMe=false", "assigneeId=invalid", "assigneeId="])(
    "prefers %s to the shared assignee",
    async (param) => {
      await renderApp("/decisions?assignee=me&" + param);
      await expect(
        screen.findByRole("button", { name: "Proposed 10", pressed: true }),
      ).resolves.toBeVisible();
      expect(
        screen.getByRole("button", { name: "Assigned to me", pressed: false }),
      ).toBeVisible();
    },
  );

  it("filters both the rows and counts and keeps Assigned to me exclusive", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/decisions?assignedToMe=true");
    const option = await screen.findByRole("option", { name: "Rui Barros" });
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Assignee" }),
      option,
    );
    await expect(
      screen.findByRole("link", { name: /^D-00039-PLAT:/u }),
    ).resolves.toBeVisible();
    expect(router.state.location.href).toBe(
      "/decisions?assigneeId=00000000-0000-4000-8000-000000000002",
    );
    expect(screen.getByRole("button", { name: "Proposed 1" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Assigned to me" }));
    await waitFor(() => {
      expect(router.state.location.href).toBe("/decisions?assignedToMe=true");
    });
  });

  it("keeps scoped choices and direct links within the visible projects", async () => {
    await renderApp(
      "/decisions?project=PLAT&assigneeId=00000000-0000-4000-8000-000000000002",
      { persona: "viewer" },
    );
    await screen.findByRole("option", { name: "Rui Barros" });
    expect(
      screen.getByRole("combobox", { name: "Assignee" }),
    ).toHaveDisplayValue("Rui Barros");
    expect(screen.queryByRole("option", { name: "Mei Lin" })).toBeNull();
    await expect(
      screen.findByRole("button", { name: "All 1" }),
    ).resolves.toBeVisible();
    await expect(rows()).resolves.toHaveLength(1);
  });
});
