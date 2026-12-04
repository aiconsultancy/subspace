import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http } from "msw";
import { describe, expect, it } from "vitest";

import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

/** The list item that holds `element`. */
function rowOf(element: HTMLElement) {
  const row = element.closest("li");

  if (!row) throw new Error("Not in a list item.");

  return row;
}

async function openDrawer(persona: "admin" | "contributor" = "admin") {
  const user = userEvent.setup();
  const rendered = await renderApp("/", { persona, via: "pairing" });

  await user.click(await screen.findByRole("button", { name: /^Account: / }));
  await user.click(
    within(screen.getByRole("group", { name: "Account" })).getByRole("button", {
      name: "Pair another device",
    }),
  );

  const drawer = await screen.findByRole("dialog", {
    name: "Pair another device",
  });

  return { user, drawer, ...rendered };
}

describe("pair another device", () => {
  it("is not offered where the API does not pair", async () => {
    const user = userEvent.setup();

    await renderApp("/");
    await user.click(await screen.findByRole("button", { name: /^Account: / }));

    expect(
      within(screen.getByRole("group", { name: "Account" })).queryByRole(
        "button",
        { name: "Pair another device" },
      ),
    ).not.toBeInTheDocument();
  });

  it("creates an invite shown once, with its expiry and a warning", async () => {
    const { user, drawer } = await openDrawer();

    await user.selectOptions(
      within(drawer).getByLabelText("Works for"),
      "1 hour",
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Create invite" }),
    );

    const field = await within(drawer).findByLabelText("Invite");

    expect(field).toHaveDisplayValue(/^spair1\.[\w-]{64}$/u);
    expect(
      within(drawer).getByText(/^(?:59 min \d\d s|1 h 00 min)$/u),
    ).toBeVisible();
    expect(within(drawer).getByText("Treat it like a password")).toBeVisible();
  });

  it("copies the invite", async () => {
    const { user, drawer } = await openDrawer();

    await user.click(
      within(drawer).getByRole("button", { name: "Create invite" }),
    );

    const field = await within(drawer).findByLabelText("Invite");

    await user.click(within(drawer).getByRole("button", { name: "Copy" }));

    await expect(globalThis.navigator.clipboard.readText()).resolves.toBe(
      (field as HTMLInputElement).value,
    );
  });

  it("forgets the invite to create another", async () => {
    const { user, drawer } = await openDrawer();

    await user.click(
      within(drawer).getByRole("button", { name: "Create invite" }),
    );
    await within(drawer).findByLabelText("Invite");
    await user.click(
      within(drawer).getByRole("button", { name: "Create another invite" }),
    );

    await expect(
      within(drawer).findByRole("button", { name: "Create invite" }),
    ).resolves.toBeEnabled();
    expect(within(drawer).queryByLabelText("Invite")).not.toBeInTheDocument();
  });

  it("says why an invite was not created", async () => {
    server.use(
      http.post("*/api/v1/me/pairing/invites", () =>
        problem(403, "You may not pair devices."),
      ),
    );

    const { user, drawer } = await openDrawer();

    await user.click(
      within(drawer).getByRole("button", { name: "Create invite" }),
    );

    await expect(
      within(drawer).findByText("Your account cannot pair devices."),
    ).resolves.toBeVisible();
  });

  it("lists the person's devices with this browser marked", async () => {
    const { drawer } = await openDrawer();

    const list = await within(drawer).findByRole("list", {
      name: "Your devices",
    });

    const current = rowOf(within(list).getByText("Test browser"));

    expect(within(current).getByText("This browser")).toBeVisible();
    expect(within(list).getByText("Work laptop")).toBeVisible();
    expect(
      within(current).queryByRole("button", { name: /^Remove/u }),
    ).not.toBeInTheDocument();
  });

  it("removes another device after a confirmation", async () => {
    const { user, drawer } = await openDrawer();

    await user.click(
      await within(drawer).findByRole("button", { name: "Remove Work laptop" }),
    );
    await user.click(
      within(drawer).getByRole("button", { name: "Remove device" }),
    );

    await waitFor(() => {
      expect(within(drawer).getByText("Work laptop")).toHaveClass(
        "line-through",
      );
    });
    expect(
      within(drawer).queryByRole("button", { name: /^Remove/u }),
    ).not.toBeInTheDocument();
  });

  it("explains a device list that did not load", async () => {
    server.use(
      http.get("*/api/v1/me/devices", () => problem(500, "Broken on purpose.")),
    );

    const { drawer } = await openDrawer();

    await expect(
      within(drawer).findByRole("button", { name: "Try again" }),
    ).resolves.toBeVisible();
  });

  it("has no accessibility violations", async () => {
    const { user, drawer } = await openDrawer();

    await within(drawer).findByRole("list", { name: "Your devices" });
    await expect(axe(drawer)).resolves.toHaveNoViolations();

    await user.click(
      within(drawer).getByRole("button", { name: "Create invite" }),
    );
    await within(drawer).findByLabelText("Invite");
    await expect(axe(drawer)).resolves.toHaveNoViolations();
  });
});
