import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

describe("the search of a project's documents", () => {
  it("looks inside the text too, archived documents included", async () => {
    await renderApp("/documents?project=PLAT&q=support%20rota");

    const checklist = { name: /^Release checklist/u };

    await expect(screen.findByRole("link", checklist)).resolves.toBeVisible();
    expect(
      screen.queryByRole("link", { name: /^Platform API architecture/u }),
    ).toBeNull();

    const field = screen.getByRole("searchbox", { name: "Search documents" });

    await userEvent.clear(field);
    await userEvent.type(field, "replaced by{Enter}");
    await expect(
      screen.findByRole("link", { name: /^Old onboarding notes/u }),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(screen.queryByRole("link", checklist)).toBeNull();
    });
  });

  it("finds a document that another project shares", async () => {
    await renderApp("/documents?project=MOB&q=messages%20a%20week");

    await expect(
      screen.findByRole("link", { name: /^Customer portal brief/u }),
    ).resolves.toBeVisible();
  });
});
