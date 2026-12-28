import { screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { failNext } from "@/mocks/state.ts";
import {
  drawer,
  openOrganisation,
  openProject,
  rows,
} from "@/test/document-templates.ts";
import { holdNextRequest } from "@/test/hold-request.ts";
import { call } from "@/test/mock-requests.ts";

const path = "/api/v1/document-templates";
const answer = "Answer for the support guide";

describe("a project's templates", () => {
  it("come with the organisation's, which administrators manage elsewhere", async () => {
    const { panel, container } = await openProject();

    await panel.findByText(/^Runbook/u);
    expect(rows(panel)).toStrictEqual([
      `${answer}Runbook · Edited 1 Dec 2026EditArchive`,
      "Billing messages, week by weekArchivedEdited 16 Nov 2026Unarchive",
    ]);
    expect(rows(panel, "From the organisation")).toStrictEqual([
      "Decision backgroundNo typeManaged by administrators",
      "Handover to another teamHandover (retired)Managed by administrators",
      "Release planRelease planManaged by administrators",
    ]);
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it.each([
    ["someone who does not lead the project", "WEB", "viewer"],
    ["an archived project", "LEG", "admin"],
  ] as const)("can be read but not changed: %s", async (_who, key, persona) => {
    const { panel } = await openProject(key, persona);

    expect(rows(panel, "From the organisation")).toHaveLength(3);
    expect(panel.queryAllByRole("button")).toStrictEqual([]);
  });

  it("are the lead's to write, and offered from then on", async () => {
    const { panel, user } = await openProject("MOB", "contributor");

    await user.click(panel.getByRole("button", { name: "New template" }));

    const form = await drawer("New template");

    expect(form.getByLabelText("Title")).toHaveFocus();
    await user.type(form.getByLabelText("Title"), "Trial notes");
    await user.selectOptions(
      form.getByLabelText("Type"),
      await form.findByRole("option", { name: "Runbook" }),
    );
    // A type that is no longer in use is not offered.
    expect(form.queryByRole("option", { name: /Handover/u })).toBeNull();
    await user.type(
      form.getByRole("textbox", { name: "Markdown content" }),
      "# Which phones",
    );
    await expect(axe(screen.getByRole("dialog"))).resolves.toHaveNoViolations();
    await user.click(form.getByRole("button", { name: "Create template" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(rows(panel)[1]).toMatch(/^Trial notesRunbook · Edited/u);
    // The one who wrote it goes on from where they were.
    expect(panel.getByRole("button", { name: "New template" })).toHaveFocus();
  });

  it("says so when it has none", async () => {
    const { panel } = await openProject("PLAT");

    expect(
      panel.getByText("This project has no templates of its own yet."),
    ).toBeVisible();
  });

  it("can be read again when they did not load", async () => {
    for (let attempt = 0; attempt < 4; attempt += 1)
      failNext({ status: 503, path, method: "GET" });

    const { panel, user } = await openProject();

    await panel.findByText("The document templates did not load.");
    expect(panel.queryByRole("button", { name: "New template" })).toBeNull();
    await user.click(panel.getByRole("button", { name: "Try again" }));
    await expect(panel.findByText(answer)).resolves.toBeVisible();
  });
});

describe("the organisation's templates", () => {
  it("stand beside the document types, without those of a project", async () => {
    const { panel, user } = await openOrganisation();

    expect(rows(panel)).toHaveLength(3);
    expect(panel.queryByText(answer)).toBeNull();
    await user.click(panel.getByRole("button", { name: "New template" }));

    const form = await drawer("New template");

    await user.type(form.getByLabelText("Title"), "Meeting notes{Enter}");
    await expect(panel.findByText("Meeting notes")).resolves.toBeVisible();
    expect((await call("/document-templates")).body).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          title: "Meeting notes",
          home: { kind: "organisation" },
        }),
      ]),
    });
  });
});

describe("archiving a template", () => {
  it("asks first, and the template can come back", async () => {
    const { panel, user } = await openProject();
    const name = `Archive ${answer}`;

    await user.click(await panel.findByRole("button", { name }));

    const question = await screen.findByRole("alertdialog", {
      name: `Archive “${answer}”?`,
    });

    await user.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(panel.getByRole("button", { name })).toHaveFocus();
    await user.click(panel.getByRole("button", { name }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Archive template",
      }),
    );

    const back = await panel.findByRole("button", {
      name: `Unarchive ${answer}`,
    });

    await waitFor(() => {
      expect(back).toHaveFocus();
    });
    // An archived one is read-only.
    expect(panel.queryByRole("button", { name: `Edit ${answer}` })).toBeNull();
    await user.click(back);
    await expect(
      panel.findByRole("button", { name: `Edit ${answer}` }),
    ).resolves.toBeVisible();
  });

  it("says why it was not archived", async () => {
    const { panel, user } = await openProject();

    await user.click(
      await panel.findByRole("button", { name: `Archive ${answer}` }),
    );
    failNext({ status: 503, path, method: "POST" });

    const question = within(await screen.findByRole("alertdialog"));

    await user.click(
      question.getByRole("button", { name: "Archive template" }),
    );
    await expect(question.findByRole("alert")).resolves.toHaveTextContent(
      "Subspace is briefly unavailable. Try again in a moment.",
    );
  });

  it("says why it did not come back, on whichever page the person is by then", async () => {
    const { panel, user, router } = await openProject();
    const held = holdNextRequest(`*${path}/:id/unarchive`);

    failNext({ status: 503, path, method: "POST" });
    await user.click(
      await panel.findByRole("button", {
        name: "Unarchive Billing messages, week by week",
      }),
    );
    await router.navigate({ to: "/projects" });
    held.release();
    await expect(
      screen.findByText(
        "“Billing messages, week by week” was not unarchived. Subspace is briefly unavailable. Try again in a moment.",
      ),
    ).resolves.toBeVisible();
  });
});
