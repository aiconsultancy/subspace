import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { sampleInvite } from "@/mocks/pairing-state.ts";
import { server } from "@/test/msw-server.ts";
import {
  countRedemptions,
  redeemRefused,
  refusalCauses,
} from "@/test/pairing.ts";
import { renderApp } from "@/test/render.tsx";
import {
  createBrowserStoreServices,
  createUnsavedPairingServices,
} from "@/test/services.ts";

import { refusalTexts } from "./pairing-refusals.ts";

async function openPairPage(path = "/pair?returnUrl=%2Fdecisions") {
  return renderApp(path, { persona: null, auth: "pairing" });
}

async function submitInvite(invite: string) {
  const user = userEvent.setup();

  await user.type(await screen.findByLabelText("Invite"), invite);
  await user.click(screen.getByRole("button", { name: "Pair this browser" }));

  return user;
}

describe("pair this browser", () => {
  it("says so when pairing fails for another reason", async () => {
    await renderApp("/pair", {
      persona: null,
      auth: "pairing",
      services: createUnsavedPairingServices(),
    });
    await submitInvite(sampleInvite);

    await expect(
      screen.findByText(/^Sign-in did not complete\./u),
    ).resolves.toBeVisible();
  });

  it("pairs with an invite and goes where sign-in was started", async () => {
    const { router } = await openPairPage();

    await submitInvite(`  ${sampleInvite}\n`);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/decisions");
    });
  });

  it("pairs automatically when Desktop posts an invite", async () => {
    const handoff = document.createElement("meta");

    handoff.name = "subspace-desktop-invite";
    handoff.content = sampleInvite;
    document.head.append(handoff);

    try {
      const { router } = await openPairPage();

      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/decisions");
      });
      expect(handoff.isConnected).toBe(false);
    } finally {
      handoff.remove();
    }
  });

  it("identifies an existing browser session when Desktop posts an invite", async () => {
    const redeemed = countRedemptions();
    const handoff = document.createElement("meta");

    handoff.name = "subspace-desktop-invite";
    handoff.content = sampleInvite;
    document.head.append(handoff);

    try {
      await renderApp("/pair", { persona: "admin", auth: "both" });

      await expect(
        screen.findByRole("heading", {
          name: "This browser is already signed in",
        }),
      ).resolves.toBeVisible();
      expect(screen.getByRole("link", { name: "Open Subspace" })).toBeVisible();
      expect(handoff.isConnected).toBe(false);
      expect(redeemed).not.toHaveBeenCalled();
    } finally {
      handoff.remove();
    }
  });

  it("offers pairing on the sign-in page", async () => {
    const user = userEvent.setup();

    const { router } = await renderApp("/sign-in", {
      persona: null,
      auth: "both",
    });

    await user.click(
      await screen.findByRole("link", { name: "Pair this browser" }),
    );

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/pair");
    });
  });

  it("names the browser by default, within the API's limit", async () => {
    await openPairPage();

    const label = await screen.findByLabelText(
      "Name for this browser (optional)",
    );

    expect(label).toHaveValue("Browser");
    expect(label).toHaveAttribute("maxlength", "120");
  });

  it("checks the invite's shape before sending anything", async () => {
    const redeemed = countRedemptions();

    await openPairPage();
    await submitInvite("spair1.short");

    await expect(
      screen.findByText(refusalTexts.invalidInvite.body),
    ).resolves.toBeVisible();
    expect(screen.getByLabelText("Invite")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(redeemed).not.toHaveBeenCalled();
  });

  it.each(refusalCauses)("explains the refusal %s", async (refusal, cause) => {
    cause();
    await openPairPage();
    await submitInvite(sampleInvite);

    await expect(
      screen.findByText(refusalTexts[refusal].title),
    ).resolves.toBeVisible();
    expect(screen.getByText(refusalTexts[refusal].body)).toBeVisible();
  });

  it("explains a browser that cannot keep the key", async () => {
    await renderApp("/pair", {
      persona: null,
      auth: "pairing",
      services: createBrowserStoreServices(),
    });
    await submitInvite(sampleInvite);

    await expect(
      screen.findByText(refusalTexts.storageUnavailable.title),
    ).resolves.toBeVisible();
  });

  it("never takes the invite from the address", async () => {
    await openPairPage(`/pair?invite=${sampleInvite}`);

    await expect(screen.findByLabelText("Invite")).resolves.toHaveValue("");
  });

  it("goes back to sign in when pairing is not configured", async () => {
    const { router } = await renderApp("/pair", { persona: null });

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/sign-in");
    });
  });

  it("has no accessibility violations, refused or not", async () => {
    server.use(redeemRefused(401, "pairing-invite-unusable"));

    const { container } = await openPairPage();

    await screen.findByLabelText("Invite");
    await expect(axe(container)).resolves.toHaveNoViolations();

    await submitInvite(sampleInvite);
    await screen.findByText(refusalTexts.inviteUnusable.title);
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
