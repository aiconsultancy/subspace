import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, delay, http } from "msw";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { personaPeople } from "@/mocks/fixtures/people.ts";
import {
  issueByKey,
  recordActivity,
  stateOf,
} from "@/mocks/handlers/issues-store.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Persona } from "@/mocks/state.ts";

const layoutKey = "subspace.issues.layout";

async function projectIssues(path: string, persona: Persona = "admin") {
  const rendered = await renderApp(path, { persona });

  await screen.findByRole("heading", { level: 1, name: "Issues" });
  await screen.findByText("Live updates for the web app");

  return rendered;
}

/** The board opened for Platform API. */
async function board(query = "", persona: Persona = "admin") {
  const rendered = await projectIssues(
    `/issues?project=PLAT&layout=board${query}`,
    persona,
  );

  await screen.findByRole("region", { name: "In progress" });

  return rendered;
}

function column(name: string) {
  return screen.getByRole("region", { name });
}

/** The keys of the cards in a column, in order. */
function cardsIn(name: string) {
  return within(column(name))
    .queryAllByRole("link")
    .map((link) => link.getAttribute("href")?.replace("/issues/", ""));
}

function issueRecord(key: string) {
  const issue = issueByKey(key);

  if (!issue) throw new Error(`No issue ${key}`);

  return issue;
}

function stateName(key: string) {
  return stateOf(issueRecord(key)).name;
}

/** A column's drop target: the box around its section. */
function dropTarget(name: string) {
  const target = column(name).parentElement;

  if (!target) throw new Error(`No drop target for ${name}`);

  return target;
}

/** Someone else edits the issue after the board read it. */
function editElsewhere(key: string) {
  const issue = issueRecord(key);
  const contributor = personaPeople.contributor;

  issue.version += 1;
  recordActivity(issue, "issue.changed", contributor.id);
}

/** A card's draggable element. */
function card(key: string) {
  const link = screen.getByRole("link", { name: new RegExp(`^${key}:`, "u") });
  const element = link.closest('[draggable="true"]');

  if (!element) throw new Error(`${key} does not drag`);

  return element;
}

async function moveByMenu(key: string, target: string) {
  const user = userEvent.setup();

  await user.click(screen.getByRole("button", { name: `Move ${key} to…` }));
  await user.click(await screen.findByRole("menuitem", { name: target }));
}

/** One project's list rows come slowly, then from the mock API. */
function slowList(project: string) {
  return http.get("*/api/v1/issues", async ({ request }) => {
    if (new URL(request.url).searchParams.get("project") === project)
      await delay(400);
  });
}

function problem(
  status: number,
  detail: string,
  type = "about:blank",
  currentVersion?: number,
) {
  return HttpResponse.json(
    { type, title: "Refused", status, detail, currentVersion },
    { status, headers: { "content-type": "application/problem+json" } },
  );
}

describe("list or board", () => {
  it("opens the list until this browser chooses the board", async () => {
    const user = userEvent.setup();
    const { router } = await projectIssues("/issues?project=PLAT");

    expect(
      screen.getByRole("button", { name: "List", pressed: true }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Triage" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Board" }));

    await expect(
      screen.findByRole("region", { name: "Triage" }),
    ).resolves.toBeInTheDocument();
    expect(globalThis.localStorage.getItem(layoutKey)).toBe("board");
    expect(router.state.location.search).not.toHaveProperty("layout");
  });

  it("follows a layout choice and a storage clear from another tab", async () => {
    await projectIssues("/issues?project=PLAT");
    globalThis.localStorage.setItem(layoutKey, "board");
    fireEvent(
      globalThis.window,
      new StorageEvent("storage", { key: layoutKey }),
    );
    await screen.findByRole("region", { name: "Triage" });
    globalThis.localStorage.clear();
    fireEvent(globalThis.window, new StorageEvent("storage", { key: null }));
    expect(
      screen.getByRole("button", { name: "List", pressed: true }),
    ).toBeInTheDocument();
  });

  it("keeps an explicit layout when another tab chooses a board", async () => {
    await projectIssues("/issues?project=PLAT&layout=list");
    globalThis.localStorage.setItem(layoutKey, "board");
    fireEvent(
      globalThis.window,
      new StorageEvent("storage", { key: layoutKey }),
    );
    expect(
      screen.getByRole("button", { name: "List", pressed: true }),
    ).toBeInTheDocument();
  });

  it("opens the board this browser saved", async () => {
    globalThis.localStorage.setItem(layoutKey, "board");

    await projectIssues("/issues?project=PLAT");

    await expect(
      screen.findByRole("region", { name: "Backlog" }),
    ).resolves.toBeInTheDocument();
  });

  it("lets the address choose for one visit without saving it", async () => {
    const user = userEvent.setup();

    globalThis.localStorage.setItem(layoutKey, "board");

    const { router } = await projectIssues("/issues?project=PLAT&layout=list");

    expect(screen.queryByRole("region", { name: "Triage" })).toBeNull();
    expect(globalThis.localStorage.getItem(layoutKey)).toBe("board");

    await user.click(screen.getByRole("button", { name: "List" }));

    expect(globalThis.localStorage.getItem(layoutKey)).toBe("list");
    await waitFor(() => {
      expect(router.state.location.search).not.toHaveProperty("layout");
    });
  });

  it("keeps the address's layout when switching project", async () => {
    const { router } = await projectIssues("/issues?project=PLAT&layout=board");

    await screen.findByRole("region", { name: "In progress" });
    await userEvent
      .setup()
      .selectOptions(screen.getByRole("combobox", { name: "Project" }), "MOB");

    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        project: "MOB",
        layout: "board",
      });
    });
    expect(
      screen.queryByRole("button", { name: "List", pressed: true }),
    ).toBeNull();
  });

  it("keeps My issues as a list", async () => {
    globalThis.localStorage.setItem(layoutKey, "board");

    await renderApp("/issues/mine");
    await screen.findByRole("heading", { level: 1, name: "My issues" });

    expect(screen.queryByRole("button", { name: "Board" })).toBeNull();
  });
});

describe("the issue board", () => {
  it("has a column per state the view shows, with counts", async () => {
    await board("&view=active");

    expect(
      screen
        .getAllByRole("heading", { level: 2 })
        .map((heading) => heading.textContent),
    ).toStrictEqual(["Todo", "In progress", "In review"]);
    expect(within(column("Todo")).getByText("issues")).toBeInTheDocument();
    expect(cardsIn("In review")).toStrictEqual(["PLAT-3"]);
  });

  it("folds cancelled and duplicate work into the Closed strip", async () => {
    const user = userEvent.setup();

    await board("&view=all");

    const closed = screen.getByRole("region", { name: "Closed" });

    // PLAT-41 is cancelled too, but archived, so the list leaves it out.
    expect(closed).toHaveTextContent(/Cancelled1/u);
    expect(closed).toHaveTextContent(/Duplicate1/u);
    expect(screen.queryByRole("region", { name: "Cancelled" })).toBeNull();

    await user.click(
      within(closed).getByRole("button", { name: "Show closed columns" }),
    );

    expect(cardsIn("Cancelled")).toStrictEqual(["PLAT-15"]);
    expect(
      within(closed).getByRole("button", { name: "Hide closed columns" }),
    ).toHaveAttribute("aria-expanded", "true");
  });

  it("does not say nothing matches while the Closed strip holds a match", async () => {
    const user = userEvent.setup();

    await board("&view=all");
    await user.type(
      screen.getByRole("searchbox", { name: "Search issues" }),
      "second copy{Enter}",
    );

    await waitFor(() => {
      expect(screen.getByRole("region", { name: "Closed" })).toHaveTextContent(
        /Cancelled1/u,
      );
    });
    expect(cardsIn("In progress")).toStrictEqual([]);
    expect(screen.queryByText(/No issues match/u)).toBeNull();
  });

  it("opens New issue in a column's state, with its files", async () => {
    const user = userEvent.setup();

    await board();
    await user.click(screen.getByRole("button", { name: "New issue in Todo" }));

    const drawer = await screen.findByRole("dialog", { name: "New issue" });

    expect(
      within(drawer).getByRole("combobox", { name: "State" }),
    ).toHaveDisplayValue("Todo");
    expect(
      within(drawer).getByRole("region", { name: "Files" }),
    ).toBeInTheDocument();
  });

  it("waits for the new project's rows after a project switch", async () => {
    // Mobile's rows come slowly; the board keeps none of Platform's meanwhile.
    server.use(slowList("MOB"));
    await board();
    await userEvent
      .setup()
      .selectOptions(screen.getByRole("combobox", { name: "Project" }), "MOB");

    expect(screen.queryByRole("link", { name: /^PLAT-21:/u })).toBeNull();
    expect(
      screen.queryAllByRole("button", { name: /^New issue in / }),
    ).toStrictEqual([]);
    await expect(
      screen.findByRole("link", { name: /^MOB-1:/u }),
    ).resolves.toBeInTheDocument();
  });

  it("does not say nothing matches while a new project's rows load", async () => {
    // Only Mobile has an offline mode; the search stays across the switch.
    const user = userEvent.setup();

    server.use(slowList("MOB"));
    await board();
    await user.type(
      screen.getByRole("searchbox", { name: "Search issues" }),
      "Offline mode{Enter}",
    );
    await screen.findByText(/No issues match/u);
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Project" }),
      "MOB",
    );

    expect(screen.queryByText(/No issues match/u)).toBeNull();
    await expect(
      screen.findByRole("link", { name: /^MOB-1:/u }),
    ).resolves.toBeInTheDocument();
  });

  it("moves a card from its Move to… menu", async () => {
    await board();

    expect(cardsIn("Backlog")).toContain("PLAT-21");

    await moveByMenu("PLAT-21", "Todo");

    await waitFor(() => {
      expect(cardsIn("Todo")).toContain("PLAT-21");
    });
    expect(cardsIn("Backlog")).not.toContain("PLAT-21");
    await waitFor(() => {
      expect(stateName("PLAT-21")).toBe("Todo");
    });
    await expect(
      screen.findByText("PLAT-21 moved to Todo."),
    ).resolves.toBeInTheDocument();
  });

  it("keeps focus on a card moved from its menu", async () => {
    await board();
    await moveByMenu("PLAT-21", "Todo");

    await waitFor(() => {
      expect(cardsIn("Todo")).toContain("PLAT-21");
    });
    await screen.findByText("PLAT-21 moved to Todo.");

    expect(
      screen.getByRole("button", { name: "Move PLAT-21 to…" }),
    ).toHaveFocus();
  });

  it("focuses the column a card moved from when it leaves the view", async () => {
    await board("&view=active");
    await moveByMenu("PLAT-12", "Backlog");
    await screen.findByText("PLAT-12 moved to Backlog.");

    expect(screen.getByRole("heading", { name: "Todo" })).toHaveFocus();
  });

  it("moves a dragged card to the column it is dropped on", async () => {
    await board();

    const dataTransfer = { setData: () => undefined, effectAllowed: "" };
    const target = dropTarget("In progress");

    fireEvent.dragStart(card("PLAT-21"), { dataTransfer });
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });

    await waitFor(() => {
      expect(cardsIn("In progress")).toContain("PLAT-21");
    });
    await waitFor(() => {
      expect(stateName("PLAT-21")).toBe("In progress");
    });
  });

  it("holds a card still until its move settles", async () => {
    // Writes wait until the test lets them through to the mock API.
    const { promise: held, resolve: release } = Promise.withResolvers<void>();

    server.use(
      http.patch("*/api/v1/issues/:reference", async () => {
        await held;
      }),
    );
    await board();
    await moveByMenu("PLAT-21", "Todo");

    const button = screen.getByRole("button", { name: "Move PLAT-21 to…" });

    expect(button).toHaveAttribute("aria-disabled", "true");

    await userEvent.setup().click(button);

    expect(screen.queryByRole("menu")).toBeNull();
    expect(button.closest("[draggable]")).toHaveAttribute("draggable", "false");

    release();
    await screen.findByText("PLAT-21 moved to Todo.");
    await moveByMenu("PLAT-21", "In progress");

    await waitFor(() => {
      expect(stateName("PLAT-21")).toBe("In progress");
    });
  });

  it("puts a card back when the move fails", async () => {
    server.use(
      http.patch("*/api/v1/issues/:reference", async () => {
        await delay(50);

        return problem(503, "The service is unavailable.");
      }),
    );
    await board();
    await moveByMenu("PLAT-21", "Todo");

    await waitFor(() => {
      expect(cardsIn("Todo")).toContain("PLAT-21");
    });
    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "PLAT-21 was not moved.",
    );
    expect(cardsIn("Backlog")).toContain("PLAT-21");
    expect(cardsIn("Todo")).not.toContain("PLAT-21");
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Move PLAT-21 to…" }),
      ).toHaveFocus();
    });
  });

  it("says who changed an issue first when the move conflicts", async () => {
    await board();

    editElsewhere("PLAT-21");

    await moveByMenu("PLAT-21", "Todo");

    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "Rui Barros changed PLAT-21 before your move, so it was not moved. It is in Backlog now.",
    );
    expect(cardsIn("Backlog")).toContain("PLAT-21");
    expect(stateName("PLAT-21")).toBe("Backlog");
  });

  it("names nobody when a comment came after the change", async () => {
    await board();

    editElsewhere("PLAT-21");
    recordActivity(
      issueRecord("PLAT-21"),
      "comment.created",
      personaPeople.viewer.id,
    );

    await moveByMenu("PLAT-21", "Todo");

    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "PLAT-21 changed before your move, so it was not moved. It is in Backlog now.",
    );
  });

  it("shows the API's words when it refuses a move", async () => {
    server.use(
      http.patch("*/api/v1/issues/:reference", () =>
        problem(403, "You can view this project but not change its issues."),
      ),
    );
    await board();
    await moveByMenu("PLAT-21", "Done");

    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "PLAT-21 was not moved. You can view this project but not change its issues.",
    );
    expect(cardsIn("Backlog")).toContain("PLAT-21");
  });

  it("keeps a move whose answer was lost", async () => {
    server.use(
      http.patch("*/api/v1/issues/:reference", () =>
        problem(
          500,
          "PLAT-21 was saved, but it could not be read back.",
          "urn:subspace:problem:saved-not-read",
          issueRecord("PLAT-21").version + 1,
        ),
      ),
    );
    await board();
    server.use(
      http.get("*/api/v1/issues", () => problem(503, "Try again later.")),
    );
    await moveByMenu("PLAT-21", "Done");

    await screen.findByText("PLAT-21 moved to Done.");
    expect(cardsIn("Done")).toContain("PLAT-21");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers no move for a duplicate", async () => {
    const user = userEvent.setup();

    await board("&view=all");
    await user.click(
      screen.getByRole("button", { name: "Show closed columns" }),
    );

    expect(cardsIn("Duplicate")).toStrictEqual(["PLAT-16"]);
    expect(
      screen.queryByRole("button", { name: "Move PLAT-16 to…" }),
    ).toBeNull();
  });

  it("offers no move for a tracker", async () => {
    await board();

    expect(
      screen.queryByRole("button", { name: "Move PLAT-20 to…" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Move PLAT-21 to…" }),
    ).toBeInTheDocument();
  });

  it("has no move or create controls without edit access", async () => {
    const { container } = await board("", "viewer");

    expect(screen.queryAllByRole("button", { name: /^Move / })).toStrictEqual(
      [],
    );
    expect(
      screen.queryAllByRole("button", { name: /^New issue in / }),
    ).toStrictEqual([]);
    expect(container.querySelector('[draggable="true"]')).toBeNull();
  });

  it("passes an accessibility check", async () => {
    const { container } = await board("&view=all");

    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
