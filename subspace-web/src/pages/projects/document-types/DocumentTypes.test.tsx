import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const base = "/document-types";
const architecture = "00000000-0000-4000-8000-000000000951";
const button = (name: string) => screen.findByRole("button", { name });

async function openTypes() {
  const user = userEvent.setup();
  await renderApp("/admin/document-types");

  return user;
}

function readOnlyCatalogue() {
  return http.get("*/api/v1/document-types", ({ request }) => {
    const query = new URL(request.url).searchParams;
    const next = query.has("cursor");

    return HttpResponse.json({
      items: [
        {
          id: next ? "second" : "first",
          name: next ? "Former" : "Current",
          isActive: !next,
          version: 1,
        },
      ],
      canManage: false,
      nextCursor: next ? null : "more",
    });
  });
}

describe("the organisation document type catalogue", () => {
  it("renames and retires a type without changing its document reference", async () => {
    const user = await openTypes();
    await user.click(await button("Rename Architecture"));

    const name = screen.getByRole("textbox", {
      name: "New name for Architecture",
    });

    await user.clear(name);
    await user.type(name, "System design{Enter}");
    await user.click(await button("Retire System design"));
    await user.click(await button("Confirm retire"));
    await expect(button("Restore System design")).resolves.toBeVisible();
    expect(
      (await call("/document-references/project/PLAT")).body,
    ).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          documentType: {
            id: architecture,
            name: "System design",
            isActive: false,
          },
        }),
      ]),
    });
    await user.click(await button("Restore System design"));
    await user.click(await button("Confirm restore"));
    await expect(button("Retire System design")).resolves.toBeVisible();
  });

  it("reserves retired names and allows a new name after a rejected write", async () => {
    const user = await openTypes();
    await user.click(await button("Add type"));
    const name = screen.getByRole("textbox", { name: "Type name" });
    await user.type(name, "handover{Enter}");
    await expect(
      screen.findByText(/this name already exists/u),
    ).resolves.toBeVisible();
    await user.clear(name);
    await user.type(name, "Change record{Enter}");
    await expect(button("Rename Change record")).resolves.toBeVisible();
  });

  it("keeps a stale name until the editor explicitly accepts the new version", async () => {
    const user = await openTypes();
    await user.click(await button("Rename Architecture"));

    const name = screen.getByRole("textbox", {
      name: "New name for Architecture",
    });

    await user.clear(name);
    await user.type(name, "System design");
    await send("PUT", `${base}/${architecture}`, {
      name: "Structure",
      version: 1,
    });
    await user.click(await button("Save name"));
    const keep = await button("Keep my edits");
    await expect(button("Save name")).resolves.toBeDisabled();
    expect(name).toHaveValue("System design");
    await expect(button("Rename Structure")).resolves.toBeVisible();
    await user.click(keep);
    await user.click(await button("Save name"));
    await expect(button("Rename System design")).resolves.toBeVisible();
  });

  it("follows cursors and honours a read-only catalogue even for admins", async () => {
    server.use(readOnlyCatalogue());
    await openTypes();
    await expect(screen.findByText("Former")).resolves.toBeVisible();
    expect(screen.getByText("Current")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Add type" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore Former" })).toBeNull();
  });

  it("stays readable on Projects for someone who cannot open Admin", async () => {
    const user = userEvent.setup();
    await renderApp("/projects", { persona: "viewer" });
    await user.click(await button("Document types"));
    await expect(screen.findByText("Architecture")).resolves.toBeVisible();
    expect(screen.queryByRole("button", { name: "Add type" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Rename Architecture" }),
    ).toBeNull();
  });

  it("is not offered to administrators on Projects as well", async () => {
    await renderApp("/projects");
    await expect(button("Archived projects")).resolves.toBeVisible();
    expect(screen.queryByRole("button", { name: "Document types" })).toBeNull();
  });
});
