import { createFileRoute, redirect } from "@tanstack/react-router";

import { validateReturnUrl } from "@/app/guards.ts";
import { takeReturnUrl } from "@/lib/auth/session.ts";
import { safeReturnUrl } from "@/lib/auth/return-url.ts";
import { titleHead } from "@/lib/page-title.ts";
import { PairBrowserPage } from "@/pages/auth/PairBrowserPage.tsx";

/**
 * Pairing this browser with an invite. Signed-in people go on to where they
 * were going; without pairing in the configuration, back to sign in.
 */
export const Route = createFileRoute("/pair")({
  validateSearch: validateReturnUrl,
  head: () => titleHead("Pair this browser"),
  beforeLoad: async ({ context, preload, search }) => {
    const { auth } = context.services;

    await auth.initialise();

    const { browserLabel, takeDesktopInvite } =
      await import("@/lib/pairing/invite.ts");

    const invite = preload ? undefined : takeDesktopInvite();

    if (auth.isSignedIn()) {
      if (invite !== undefined)
        return { desktopInvite: null, signedInHandoff: true };

      throw redirect({ href: safeReturnUrl(search.returnUrl), replace: true });
    }

    if (!auth.getState().providers.some((item) => item.kind === "pairing")) {
      throw redirect({ to: "/sign-in", search, replace: true });
    }

    if (invite === undefined)
      return { desktopInvite: null, signedInHandoff: false };

    await auth.signIn("pairing", search.returnUrl ?? "/", {
      kind: "pairing",
      invite,
      label: browserLabel(),
    });

    if (auth.isSignedIn())
      throw redirect({ href: takeReturnUrl(), replace: true });

    return { desktopInvite: invite, signedInHandoff: false };
  },
  component: PairBrowserPage,
});
