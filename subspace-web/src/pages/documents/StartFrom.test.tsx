import { screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { documentTemplates } from "@/mocks/fixtures/document-templates.ts";
import { keepTemplate } from "@/mocks/handlers/document-templates-store.ts";
import { failNext } from "@/mocks/state.ts";
import { holdReads } from "@/test/hold-request.ts";
import {
  blank,
  changeTemplate,
  copyNote,
  createFrom,
  offered,
  openDrawer,
  writtenText,
} from "@/test/new-document.ts";
import { openPages, pick } from "@/test/page-tree.ts";

describe("what a new document starts from", () => {
  it("is blank, or a template of the project or of the organisation", async () => {
    const { user } = await openPages();
    const drawer = await openDrawer(user);

    await drawer.findByRole("radio", { name: "Release plan" });
    // An archived one is not offered, though an administrator may read it.
    expect(offered(drawer)).toStrictEqual([
      blank,
      "Answer for the support guide",
      "Decision background",
      "Handover to another team",
      "Release plan",
    ]);
    expect(drawer.getByRole("radio", { name: blank })).toBeChecked();
    expect(
      drawer.getByRole("radio", { name: "Answer for the support guide" }),
    ).toHaveAccessibleDescription("Template of WEB · Customer portal");
    expect(
      drawer.getByRole("radio", { name: "Release plan" }),
    ).toHaveAccessibleDescription("Organisation template");
    await expect(axe(screen.getByRole("dialog"))).resolves.toHaveNoViolations();
  });

  it("gives an ordinary copy of the text and the type", async () => {
    const { user } = await openPages();
    const drawer = await openDrawer(user);

    await user.click(
      await drawer.findByRole("radio", {
        name: "Answer for the support guide",
      }),
    );
    expect(drawer.queryByLabelText("Type")).toBeNull();
    expect(copyNote(drawer)).toHaveTextContent(
      "Type: Runbook. You get an ordinary copy: later changes to the template leave it alone.",
    );
    await user.type(drawer.getByLabelText("Title"), "Late fees{Enter}");

    // It opens ready to write, like a blank one.
    await expect(writtenText()).resolves.toHaveDisplayValue(
      /^# What the customer asks/u,
    );
    await user.click(screen.getByRole("button", { name: "Close editor" }));
    await expect(
      screen.findByText(/^Customer portal · Runbook/u),
    ).resolves.toBeVisible();
  });

  it("starts again for another project, which has other templates", async () => {
    const { user } = await openPages();
    const drawer = await openDrawer(user);

    await user.click(
      await drawer.findByRole("radio", {
        name: "Answer for the support guide",
      }),
    );

    const release = holdReads("*/api/v1/document-templates");

    await user.selectOptions(drawer.getByLabelText("Home"), "MOB · Mobile app");
    // A blank document needs no templates, so nothing waits for them.
    expect(offered(drawer)).toStrictEqual([blank]);
    expect(drawer.getByRole("radio", { name: blank })).toBeChecked();
    release();
    await expect(
      drawer.findByRole("radio", { name: "Field trial report" }),
    ).resolves.toHaveAccessibleDescription("Template of MOB · Mobile app");
    expect(offered(drawer)).not.toContain("Answer for the support guide");
  });

  it("offers a new child page the same", async () => {
    const { user } = await openPages();

    await pick(
      user,
      "Billing questions: a guide for support",
      "New child page",
    );

    const drawer = within(await screen.findByRole("dialog"));

    await createFrom(user, drawer, "Answer for the support guide", "Late fees");
    await screen.findByRole("navigation", { name: "Breadcrumb" });
    await expect(writtenText()).resolves.toHaveDisplayValue(
      /^# What the customer asks/u,
    );
  });

  it("lists more templates than one page holds", async () => {
    for (let index = 0; index < 230; index += 1)
      keepTemplate({
        id: `00000000-0000-4000-9000-${String(index).padStart(12, "0")}`,
        home: { kind: "organisation" },
        title: `Report ${String(index).padStart(3, "0")}`,
        content: "",
        documentTypeId: null,
        version: 1,
        updatedAt: "2026-12-01T09:00:00Z",
        archivedAt: null,
      });

    const { user } = await openPages();
    const drawer = await openDrawer(user);

    await drawer.findByRole("radio", { name: "Report 229" });
    expect(offered(drawer)).toHaveLength(235);
  });

  it("is only blank where there are no templates", async () => {
    for (const { id } of documentTemplates)
      changeTemplate(id, { archivedAt: "2026-12-01T09:00:00Z" });

    const { user } = await openPages();
    const drawer = await openDrawer(user);

    await waitFor(() => {
      expect(drawer.queryByText("Loading the templates")).toBeNull();
    });
    expect(offered(drawer)).toStrictEqual([blank]);
    expect(drawer.getByLabelText("Type")).toBeVisible();
  });

  it("can still be blank when the templates do not load", async () => {
    const { user } = await openPages();

    for (let attempt = 0; attempt < 4; attempt += 1)
      failNext({ status: 503, path: "/document-templates", method: "GET" });

    const drawer = await openDrawer(user);

    await drawer.findByText("The templates did not load.");
    expect(drawer.getByRole("radio", { name: blank })).toBeChecked();
    await user.click(drawer.getByRole("button", { name: "Try again" }));
    await expect(
      drawer.findByRole("radio", { name: "Release plan" }),
    ).resolves.toBeVisible();
  });
});
