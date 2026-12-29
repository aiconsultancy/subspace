import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import {
  launchPrinciplesId,
  mobilePlanId,
} from "@/mocks/fixtures/documents.ts";
import { click } from "@/test/draft-editor.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";

const plan = `/projects/MOB/documents/${mobilePlanId}`;
const endpoint = "*/api/v1/documents/:reference/review-requests";

describe("review availability", () => {
  it("uses only the private editor without the review capability", async () => {
    const { body: me } = await call<Me>("/me");
    const read = vi.fn<() => undefined>();
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...me,
          features: me.features.filter((item) => item !== "documentReviews"),
        }),
      ),
      http.get(endpoint, read),
    );
    await renderApp(plan);
    await click("Details");
    expect(
      screen.queryByRole("region", { name: "Document reviews" }),
    ).toBeNull();
    await click("Edit document");
    await screen.findByRole("button", { name: "Publish revision" });
    expect(read).not.toHaveBeenCalled();
  });

  it("leaves issue document gates alone", async () => {
    const read = vi.fn<() => undefined>();
    server.use(http.get(endpoint, read));
    await renderApp("/documents/PLAT-DOC-4");
    await click("Edit document");
    await screen.findByRole("button", { name: "Publish revision" });
    expect(read).not.toHaveBeenCalled();
  });

  it("lets a lead name people and retires the previous draft", async () => {
    await renderApp(plan);
    await click("Details");

    const mode = await screen.findByRole("combobox", {
      name: "Reviewers for Mobile app",
    });

    await waitFor(() => {
      expect(mode).toBeEnabled();
    });
    await userEvent.selectOptions(mode, "named");
    const choice = await screen.findByRole("option", { name: "Ada Kim" });
    expect(screen.queryByRole("option", { name: "Ines Duarte" })).toBeNull();
    await userEvent.selectOptions(
      screen.getByRole("listbox", { name: "Named reviewers" }),
      choice,
    );
    await click("Save review policy");
    await screen.findByRole("button", { name: "New shared draft" });
    expect(screen.queryByRole("button", { name: "Compare draft" })).toBeNull();
  });

  it("only offers people who can edit documents in this initiative", async () => {
    await renderApp(`/documents/${launchPrinciplesId}`);
    await click("Details");

    const mode = await screen.findByRole("combobox", {
      name: "Reviewers for Platform launch",
    });

    await waitFor(() => {
      expect(mode).toBeEnabled();
    });
    await userEvent.selectOptions(mode, "named");
    await screen.findByRole("option", { name: "Rui Barros" });
    expect(screen.queryByRole("option", { name: "Jonas Weber" })).toBeNull();
    expect(screen.queryByRole("option", { name: "Ines Duarte" })).toBeNull();
    expect(screen.queryByRole("option", { name: "Perseus" })).toBeNull();
  });
});
