import { createFileRoute, redirect } from "@tanstack/react-router";

import { takeReturnUrl } from "@/lib/auth/session.ts";
import { titleHead } from "@/lib/page-title.ts";
import { AuthCallbackPage } from "@/pages/auth/AuthCallbackPage.tsx";

/**
 * Where the identity provider sends the browser back. Restoring the
 * session finishes the sign-in; then the stored return address opens.
 */
export const Route = createFileRoute("/auth/callback")({
  head: () => titleHead("Signing in"),
  beforeLoad: async ({ context }) => {
    await context.services.auth.initialise();

    if (context.services.auth.isSignedIn())
      throw redirect({ href: takeReturnUrl(), replace: true });

    throw redirect({ to: "/sign-in", replace: true });
  },
  pendingComponent: AuthCallbackPage,
  component: AuthCallbackPage,
});
