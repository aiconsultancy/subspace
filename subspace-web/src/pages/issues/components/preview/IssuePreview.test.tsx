import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { issueByKey } from "@/mocks/handlers/issues-store.ts";
import { loaded } from "@/test/issues.ts";
import { renderLive } from "@/test/live-transport.ts";
import { send } from "@/test/mock-requests.ts";

import { PREVIEW_OPEN_DELAY_MS } from "./preview-store.ts";

/** Jsdom has no layout: every element gets this box, in a 1024 by 768 window. */
function layOut(box: { x: number; y: number; width: number; height: number }) {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    DOMRect.fromRect(box),
  );
}

/** Long enough for a pending preview to have opened. */
const pastDelay = PREVIEW_OPEN_DELAY_MS + 250;

async function openBoard(
  path = "/issues?project=PLAT&layout=board",
  options: Parameters<typeof userEvent.setup>[0] = {},
) {
  const rendered = await renderLive(path);

  await loaded("Live updates for the web app");

  return {
    ...rendered,
    user: userEvent.setup({
      advanceTimers: vi.advanceTimersByTime,
      ...options,
    }),
  };
}

function cardLink(key: string) {
  return screen.getByRole("link", { name: new RegExp(`^${key}:`, "u") });
}

/**
 * Moves the clock past the open delay and says whether the card's preview
 * opened: an open preview's card points `aria-describedby` at it at once,
 * before the preview's own code has loaded.
 */
function previewOpenedAfterDelay(key: string) {
  act(() => {
    vi.advanceTimersByTime(pastDelay);
  });

  return cardLink(key).hasAttribute("aria-describedby");
}

/** A card's element, which takes the pointer and drags. */
function cardElement(key: string) {
  const element = cardLink(key).closest("[draggable]");

  if (!element) throw new Error(`No card ${key}`);

  return element;
}

function issueRecord(key: string) {
  const issue = issueByKey(key);

  if (!issue) throw new Error(`No issue ${key}`);

  return issue;
}

/** Focuses a card's link from the keyboard: Tab from its Move button. */
async function focusCard(
  user: ReturnType<typeof userEvent.setup>,
  key: string,
) {
  screen.getByRole("button", { name: `Move ${key} to…` }).focus();
  await user.tab();

  expect(cardLink(key)).toHaveFocus();
}

describe("the issue preview", () => {
  beforeEach(() => {
    // The clock moves on its own; a test moves it on past a delay.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    layOut({ x: 20, y: 120, width: 180, height: 120 });
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(
      1024,
    );
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
      768,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens when the pointer rests on a card, and closes when it leaves", async () => {
    const { user } = await openBoard();

    await user.hover(cardLink("PLAT-21"));

    expect(cardLink("PLAT-21")).not.toHaveAttribute("aria-describedby");
    expect(previewOpenedAfterDelay("PLAT-21")).toBe(true);

    // The first preview also loads its code.
    const preview = await screen.findByRole("tooltip", {}, { timeout: 3000 });

    expect(preview).toHaveTextContent(
      /^PLAT-21(?:Backlog)+Index issue titles and summaries/u,
    );
    expect(preview).toHaveTextContent(
      /TrackerPLAT-20 · Search across issues and decisions.*AgentsReady for agents.*AssigneePerseus \(Captain\)OwnerAda Kim/u,
    );
    expect(cardLink("PLAT-21")).toHaveAttribute("aria-describedby", preview.id);

    await user.unhover(cardLink("PLAT-21"));

    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
  });

  it("shows the same T-shirt estimate and agent ranks on a card and its issue", async () => {
    await send("PUT", "/projects/PLAT/estimate-scale", {
      version: 1,
      scale: "tShirt",
    });
    const issue = issueRecord("PLAT-21");
    issue.estimate = 5;
    issue.ownerId = people.lynx.id;
    const { user } = await openBoard();
    await focusCard(user, "PLAT-21");
    const preview = await screen.findByRole("tooltip");
    expect(preview).toHaveTextContent("EstimateL");
    expect(preview).toHaveTextContent(
      "AssigneePerseus (Captain)OwnerLynx (Crew)",
    );
    await user.click(cardLink("PLAT-21"));

    const properties = await screen.findByRole("complementary", {
      name: "Properties",
    });

    expect(within(properties).getByText("L")).toBeVisible();
    expect(within(properties).getByText("Captain")).toBeVisible();
    expect(within(properties).getByText("Crew")).toBeVisible();
  });

  it("closes when the pointer crosses another card and leaves it during the delay", async () => {
    const { user } = await openBoard();

    await user.hover(cardLink("PLAT-21"));

    expect(previewOpenedAfterDelay("PLAT-21")).toBe(true);

    await user.hover(cardLink("PLAT-22"));
    await user.unhover(cardLink("PLAT-22"));

    expect(previewOpenedAfterDelay("PLAT-22")).toBe(false);
    expect(cardLink("PLAT-21")).not.toHaveAttribute("aria-describedby");
  });

  it("opens at once on keyboard focus and closes on blur", async () => {
    const { user } = await openBoard();

    await focusCard(user, "PLAT-21");

    await expect(screen.findByRole("tooltip")).resolves.toHaveTextContent(
      "Index issue titles and summaries",
    );

    // Equal priorities put the older tracker first. Tab back past the Move button.
    await user.tab({ shift: true });
    await user.tab({ shift: true });

    expect(cardLink("PLAT-20")).toHaveFocus();
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Search across issues and decisions",
    );

    await user.click(screen.getByRole("heading", { level: 1 }));

    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("closes on Escape", async () => {
    const { user } = await openBoard();

    await focusCard(user, "PLAT-21");
    await screen.findByRole("tooltip");
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(cardLink("PLAT-21")).toHaveFocus();
  });

  it("does not open when Escape comes during the delay", async () => {
    const { user } = await openBoard();

    await user.hover(cardLink("PLAT-21"));
    await user.keyboard("{Escape}");

    expect(previewOpenedAfterDelay("PLAT-21")).toBe(false);
  });

  it("keeps a focused card's preview while the pointer passes others", async () => {
    const { user } = await openBoard();

    await focusCard(user, "PLAT-21");
    await screen.findByRole("tooltip");
    await user.hover(cardLink("PLAT-22"));

    expect(previewOpenedAfterDelay("PLAT-22")).toBe(false);
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Index issue titles and summaries",
    );
  });

  it("does not open for a touch", async () => {
    await openBoard();

    fireEvent.pointerEnter(cardElement("PLAT-21"), { pointerType: "touch" });

    expect(previewOpenedAfterDelay("PLAT-21")).toBe(false);
  });

  it("does not open while a card is dragged", async () => {
    const { user } = await openBoard();

    fireEvent.dragStart(cardElement("PLAT-22"), {
      dataTransfer: { setData: () => undefined, effectAllowed: "" },
    });
    await user.hover(cardLink("PLAT-21"));

    expect(previewOpenedAfterDelay("PLAT-21")).toBe(false);
  });

  it("does not open while a Move menu is open", async () => {
    // The open menu holds the pointer; the hover still reaches the card.
    const { user } = await openBoard(undefined, { pointerEventsCheck: 0 });

    await user.click(screen.getByRole("button", { name: "Move PLAT-22 to…" }));
    await screen.findByRole("menu");
    await user.hover(cardLink("PLAT-21"));

    expect(previewOpenedAfterDelay("PLAT-21")).toBe(false);
  });

  it("shows the description's opening and follows a live change", async () => {
    const { user, live } = await openBoard(
      "/issues?project=PLAT&layout=board&view=active",
    );

    await focusCard(user, "PLAT-4");

    const preview = await screen.findByRole("tooltip");

    await expect(
      within(preview).findByText(
        "When a live hint names a project a page watches, its lists read their rows again and keep what is on screen. See the live updates note.",
      ),
    ).resolves.toBeInTheDocument();

    const issue = issueRecord("PLAT-4");

    issue.description = "Lists read their rows again after a live hint.";
    issue.version += 1;
    live.change("PLAT", issue.id, "PLAT-4");

    await expect(
      within(preview).findByText(
        "Lists read their rows again after a live hint.",
      ),
    ).resolves.toBeInTheDocument();
  });

  it("opens on a list row too", async () => {
    const { user } = await openBoard("/issues?project=PLAT&layout=list");

    await user.hover(screen.getByRole("link", { name: /PLAT-14/u }));

    await expect(screen.findByRole("tooltip")).resolves.toHaveTextContent(
      "Rate limit the comment endpoint",
    );
  });

  it("sits beside its card, flipping left near the window's right edge", async () => {
    const { user } = await openBoard();

    await focusCard(user, "PLAT-21");

    await expect(screen.findByRole("tooltip")).resolves.toHaveAttribute(
      "data-side",
      "right",
    );

    await user.tab();
    layOut({ x: 860, y: 120, width: 160, height: 120 });
    await focusCard(user, "PLAT-22");

    await expect(screen.findByRole("tooltip")).resolves.toHaveAttribute(
      "data-side",
      "left",
    );
  });

  it("closes when its card scrolls out of view", async () => {
    const { user } = await openBoard();

    await focusCard(user, "PLAT-21");
    await screen.findByRole("tooltip");
    layOut({ x: 20, y: -400, width: 180, height: 120 });
    fireEvent.scroll(globalThis.window);

    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("passes an accessibility check while open", async () => {
    const { user } = await openBoard();

    await focusCard(user, "PLAT-21");

    // The board itself has its own check; this one is the preview's.
    await expect(
      axe(await screen.findByRole("tooltip")),
    ).resolves.toHaveNoViolations();
  });
});
