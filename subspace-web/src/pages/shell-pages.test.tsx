import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { setPersona } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

describe("sign in", () => {
  it("offers development sign-in and returns to the page asked for", async () => {
    const user = userEvent.setup();

    const { router } = await renderApp("/sign-in?returnUrl=%2Fdecisions", {
      persona: null,
    });

    await user.type(await screen.findByLabelText("Name (optional)"), "Ada Kim");
    await user.click(
      screen.getByRole("button", { name: "Sign in for development" }),
    );

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/decisions");
    });
  });

  it("lists every configured provider", async () => {
    server.use(
      http.get("*/config.json", () =>
        HttpResponse.json({
          version: 1,
          providers: [
            {
              kind: "workos",
              clientId: "client_EXAMPLE",
              apiHostname: "auth.example.com",
            },
            {
              kind: "entra",
              clientId: "00000000-0000-4000-8000-000000000000",
              tenantId: "00000000-0000-4000-8000-000000000000",
              scope: "api://example/.default",
            },
          ],
          pairing: false,
        }),
      ),
    );
    const { container } = await renderApp("/sign-in", { persona: null });

    await expect(
      screen.findByRole("button", { name: "Sign in with single sign-on" }),
    ).resolves.toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Sign in with Microsoft" }),
    ).toBeEnabled();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("says when sign-in is not set up", async () => {
    server.use(
      http.get("*/config.json", () => new HttpResponse(null, { status: 404 })),
    );
    await renderApp("/sign-in", { persona: null });

    await expect(
      screen.findByText("Subspace is not set up correctly"),
    ).resolves.toBeVisible();
  });

  it("offers to try again when Subspace cannot be reached", async () => {
    server.use(
      http.get("*/config.json", () => new HttpResponse(null, { status: 503 }), {
        once: true,
      }),
    );

    const user = userEvent.setup();

    await renderApp("/sign-in", { persona: null });

    await expect(
      screen.findByText("Cannot reach Subspace"),
    ).resolves.toBeVisible();
    expect(screen.queryByText("Subspace is not set up correctly")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("button", { name: "Sign in for development" }),
    ).resolves.toBeEnabled();
  });

  it("brings someone whose session expired back to sign in", async () => {
    const { router, services } = await renderApp("/decisions");

    await screen.findByRole("heading", { level: 1, name: "Decisions" });
    services.auth.noteUnauthorised();

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/sign-in");
    });
    await expect(
      screen.findByText("Your sign-in has expired", { exact: false }),
    ).resolves.toBeVisible();
  });

  it("has no accessibility violations", async () => {
    const { container } = await renderApp("/sign-in", { persona: null });

    await screen.findByRole("button", { name: "Sign in for development" });
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});

describe("awaiting access", () => {
  it("checks again on request, then moves on once access arrives", async () => {
    const user = userEvent.setup();

    const { router, container } = await renderApp("/awaiting-access", {
      persona: "waiting",
    });

    await expect(
      screen.findByRole("heading", { level: 1, name: /You’re signed in, /u }),
    ).resolves.toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(screen.getByRole("button", { name: "Check again" }));
    await expect(
      screen.findByText("No access yet.", { exact: false }),
    ).resolves.toBeVisible();

    setPersona("contributor");
    await user.click(screen.getByRole("button", { name: "Check again" }));

    await expect(
      screen.findByRole("heading", { level: 1, name: "Needs you" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe("/");
  });
});

describe("problem pages", () => {
  it("shows the account problem when the account does not load, and retries", async () => {
    const user = userEvent.setup();

    server.use(
      http.get("*/api/v1/me", () => new HttpResponse(null, { status: 500 })),
    );

    const { container } = await renderApp("/issues/mine");

    await expect(
      screen.findByRole("heading", { level: 1, name: "Subspace did not open" }),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(document.title).toBe("Problem · Subspace");
    });
    await expect(axe(container)).resolves.toHaveNoViolations();

    server.resetHandlers();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("heading", { level: 1, name: "My issues" }),
    ).resolves.toBeVisible();
  });

  it("tells someone who is not an administrator that admin is closed", async () => {
    const { container } = await renderApp("/admin/people", {
      persona: "contributor",
    });

    await expect(
      screen.findByRole("heading", { name: "You can’t see this page" }),
    ).resolves.toBeVisible();
    expect(screen.getByRole("link", { name: "Go to My issues" })).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("says when a page does not exist", async () => {
    const { container } = await renderApp("/no/such/page");

    await expect(
      screen.findByRole("heading", { name: "This page does not exist" }),
    ).resolves.toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
