import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { REF_GROUP_CLASS } from "@/lib/refs/ref-dom.ts";

import { renderContent } from "./content-test-render.tsx";
import { RefText } from "./RefText.tsx";

async function renderText(text: string) {
  return renderContent(
    <p>
      <RefText text={text} />
    </p>,
  );
}

describe("RefText", () => {
  beforeEach(() => {
    // Jsdom has no layout; the card closes for a tile outside the viewport.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 20, y: 20, width: 48, height: 18 }),
    );
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(
      1024,
    );
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
      768,
    );
  });

  it("turns resolved keys into tiles and leaves the rest as text", async () => {
    const { container } = await renderText(
      "Blocked by PLAT-1 and PLAT-999, see D-00001-PLAT.",
    );

    await expect(
      screen.findByRole("link", { name: "PLAT-1" }),
    ).resolves.toHaveAttribute("href", "/issues/PLAT-1");
    expect(screen.getByRole("link", { name: "D-00001-PLAT" })).toHaveAttribute(
      "href",
      "/decisions/D-00001-PLAT",
    );
    expect(screen.queryByRole("link", { name: "PLAT-999" })).toBeNull();
    expect(container).toHaveTextContent("and PLAT-999, see");
  });

  it("opens a pull request on GitHub and leaves an unknown one as text", async () => {
    const { container } = await renderText(
      "In https://github.com/marsh/tracker/pull/43, not marsh/tracker#99.",
    );

    await expect(
      screen.findByRole("link", { name: "marsh/tracker#43" }),
    ).resolves.toHaveAttribute(
      "href",
      "https://github.com/marsh/tracker/pull/43",
    );
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(container).toHaveTextContent("not marsh/tracker#99.");
  });

  it("lets an unknown pull request wrap, but not another key", async () => {
    const { container } = await renderText("PLAT-999, marsh/tracker#99.");

    await screen.findByText("PLAT-999,");
    expect(
      [...container.querySelectorAll(`.${REF_GROUP_CLASS}`)].map(
        ({ textContent }) => textContent,
      ),
    ).toStrictEqual(["PLAT-999,"]);
  });

  it("opens the card on hover and closes it with Escape", async () => {
    const user = userEvent.setup();

    await renderText("See PLAT-2.");
    await user.hover(await screen.findByRole("link", { name: "PLAT-2" }));

    const card = await screen.findByRole("tooltip");

    expect(card).toHaveTextContent("Tracker: 3 of 5 sub-issues done");
    expect(screen.getByRole("link", { name: "PLAT-2" })).toHaveAttribute(
      "aria-describedby",
      "ui-ref-card",
    );

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("has no accessibility violations", async () => {
    const { container } = await renderText("PLAT-1 and PLAT-DOC-1.");

    await screen.findByRole("link", { name: "PLAT-DOC-1" });
    await act(async () => {
      await Promise.resolve();
    });

    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
