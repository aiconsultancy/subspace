import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { findReadable, saveRecord } from "@/mocks/handlers/decisions-store.ts";
import { renderApp } from "@/test/render.tsx";

/** The date in the page's header, and the one in its properties. */
async function pageDates(reference: string) {
  await renderApp(`/decisions/${reference}`);

  const title = await screen.findByRole("heading", { level: 2 });
  const { nextElementSibling } = screen.getByText("Decided on");

  return [title.nextElementSibling, nextElementSibling].map(
    (element) => element?.textContent,
  );
}

async function rowDate(reference: string, project: string) {
  await renderApp(`/decisions?status=all&project=${project}`);

  const link = await screen.findByRole("link", {
    name: new RegExp(`^${reference}: `, "u"),
  });

  const row = link.closest("li");

  if (!row) throw new Error(`${reference} is not in a row`);

  return within(row).getByRole("time").textContent;
}

async function searchContext(reference: string) {
  const user = userEvent.setup();

  await renderApp("/issues/mine");
  await user.click(
    await screen.findByRole("button", { name: "Search workspace" }),
  );
  await user.type(
    await screen.findByRole("combobox", { name: /Search issues/u }),
    reference,
  );

  return screen.findByRole("option", { name: / · \d+ \w+ \d{4}/u });
}

const proposed = "D-00020-WEB";
const logged = "D-00011-MOB";

describe("the date of a decision", () => {
  beforeEach(() => {
    const record = findReadable(logged);

    // Logged once it was already decided, with the day it was made.
    if (record) saveRecord({ ...record, decidedOn: "2026-11-02" });
  });

  // The first was proposed on 30 November and answered the next day.
  describe.each([
    [proposed, "WEB", "Rejected", "1 Dec 2026"],
    [logged, "MOB", "Accepted", "2 Nov 2026"],
  ])("%s", (reference, project, status, date) => {
    it("is on its page", async () => {
      await expect(pageDates(reference)).resolves.toStrictEqual([
        `${reference}·Decided ${date}`,
        date,
      ]);
    });

    it("is on its row in the log", async () => {
      await expect(rowDate(reference, project)).resolves.toBe(date);
    });

    it("is beside its status in search", async () => {
      await expect(searchContext(reference)).resolves.toHaveTextContent(
        `${status} · ${date}`,
      );
    });
  });
});
