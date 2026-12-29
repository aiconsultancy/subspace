import { redirect } from "@tanstack/react-router";

import { safeReturnUrl } from "@/lib/auth/return-url.ts";
import { takeReturnUrl } from "@/lib/auth/session.ts";
import { browserLabel, takeDesktopInvite } from "@/lib/pairing/invite.ts";

import type { RouterContext } from "@/routes/__root.tsx";

/** Checks pair-browser entry and redeems an invite from the desktop app. */
export async function guardPairBrowser(
  { auth }: RouterContext["services"],
  preload: boolean,
  search: { readonly returnUrl?: string },
) {
  await auth.initialise();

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
}
