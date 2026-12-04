import { createFileRoute, redirect } from "@tanstack/react-router";

import { validateReturnUrl } from "@/app/guards.ts";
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
  beforeLoad: async ({ context, search }) => {
    const { auth } = context.services;

    await auth.initialise();

    if (auth.isSignedIn())
      throw redirect({ href: safeReturnUrl(search.returnUrl), replace: true });

    if (!auth.getState().providers.some((item) => item.kind === "pairing"))
      throw redirect({ to: "/sign-in", search, replace: true });
  },
  component: PairBrowserPage,
});
