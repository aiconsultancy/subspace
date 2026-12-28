import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { templateIds } from "@/mocks/fixtures/document-templates.ts";
import { customTypeIds } from "@/mocks/fixtures/document-types.ts";
import { failNext } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import {
  blank,
  changeTemplate,
  copyNote,
  createFrom,
  offered,
  openDrawer,
  startFrom,
  writtenText,
} from "@/test/new-document.ts";
import { openPages } from "@/test/page-tree.ts";

import type { UserEvent } from "@testing-library/user-event";

const releasePlan = "Release plan";
const handover = "Handover to another team";

const typeRetired =
  "The template’s type has been retired. Choose Create document again to go on without a type.";

/** Creates a document from a template that someone archives meanwhile, which the API refuses. */
async function refuse(user: UserEvent) {
  const drawer = await openDrawer(user);

  await drawer.findByRole("radio", { name: releasePlan });
  changeTemplate(templateIds.releasePlan, {
    archivedAt: "2026-12-01T09:00:00Z",
  });
  await createFrom(user, drawer, releasePlan, "Winter release");
  await waitFor(() => {
    expect(offered(drawer)).not.toContain(releasePlan);
  });

  return drawer;
}

describe("a template that changed", () => {
  it("gives the copy no type once its own is retired", async () => {
    const { user } = await openPages();
    const drawer = await openDrawer(user);

    await user.click(await drawer.findByRole("radio", { name: handover }));
    expect(copyNote(drawer)).toHaveTextContent(
      "Type: None, as Handover is retired. You get an ordinary copy: later changes to the template leave it alone.",
    );
    await user.type(drawer.getByLabelText("Title"), "Late fees{Enter}");
    await expect(writtenText()).resolves.toHaveDisplayValue(
      /^# What you are taking over/u,
    );
  });

  it("gives the copy the type that it has now", async () => {
    const { user } = await openPages();
    const drawer = await openDrawer(user);

    await drawer.findByRole("radio", { name: handover });
    changeTemplate(templateIds.handover, {
      documentTypeId: customTypeIds.runbook,
    });
    // The lists are read again after any refusal.
    failNext({ status: 503, path: "/documents", method: "POST" });
    await createFrom(user, drawer, handover, "Late fees");
    await waitFor(() => {
      expect(copyNote(drawer)).toHaveTextContent(/^Type: Runbook\./u);
    });
    await user.click(drawer.getByRole("button", { name: "Create document" }));
    await writtenText();
    await user.click(screen.getByRole("button", { name: "Close editor" }));
    await expect(
      screen.findByText(/^Customer portal · Runbook/u),
    ).resolves.toBeVisible();
  });

  it("gives the copy no type once it has another one that is retired", async () => {
    const { user } = await openPages();
    const drawer = await openDrawer(user);

    await drawer.findByRole("radio", { name: releasePlan });
    changeTemplate(templateIds.releasePlan, {
      documentTypeId: customTypeIds.handover,
    });
    // The API copies the retired type, and refuses it.
    await createFrom(user, drawer, releasePlan, "Winter release");
    await waitFor(() => {
      expect(copyNote(drawer)).toHaveTextContent(
        /^Type: None, as Handover is retired\./u,
      );
    });
    // The refusal is about this template only.
    expect(drawer.getByText(typeRetired)).toBeVisible();
    await user.click(drawer.getByRole("radio", { name: handover }));
    expect(drawer.queryByText(typeRetired)).toBeNull();
    await user.click(drawer.getByRole("radio", { name: releasePlan }));
    await user.click(drawer.getByRole("button", { name: "Create document" }));
    await expect(writtenText()).resolves.toHaveDisplayValue(
      /^# What goes out/u,
    );
  });

  it("is no longer chosen when it was archived, and nor is a blank document", async () => {
    const { user } = await openPages();
    const drawer = await refuse(user);

    expect(startFrom(drawer)).toHaveAccessibleDescription(
      "The template you chose is no longer offered. Choose what to start from.",
    );
    expect(
      within(startFrom(drawer)).queryByRole("radio", { checked: true }),
    ).toBeNull();
    expect(copyNote(drawer)).toBeNull();
    expect(drawer.getByLabelText("Title")).toHaveValue("Winter release");
  });

  it("is not sent again, and another choice is", async () => {
    const { user } = await openPages();
    const drawer = await refuse(user);
    const create = drawer.getByRole("button", { name: "Create document" });
    const sent: string[] = [];

    server.events.on("request:start", ({ request }) => {
      sent.push(request.method);
    });
    await user.click(create);
    expect(sent).not.toContain("POST");
    expect(drawer.getByRole("radio", { name: blank })).toHaveFocus();
    await user.click(
      drawer.getByRole("radio", { name: "Decision background" }),
    );
    // The refusal was about the other template.
    expect(startFrom(drawer)).not.toHaveAccessibleDescription();
    await user.click(create);
    await expect(writtenText()).resolves.toHaveDisplayValue(
      /^# What we have to decide/u,
    );
  });
});
