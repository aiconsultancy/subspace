import { createFileRoute, redirect } from "@tanstack/react-router";

import { validateReturnUrl } from "@/app/guards.ts";
import { safeReturnUrl } from "@/lib/auth/return-url.ts";
import { titleHead } from "@/lib/page-title.ts";
import { SignInPage } from "@/pages/auth/SignInPage.tsx";
import { OpeningPage } from "@/pages/shell/OpeningPage.tsx";

export const Route = createFileRoute("/sign-in")({
  validateSearch: validateReturnUrl,
  head: () => titleHead("Sign in"),
  beforeLoad: async ({ context, search }) => {
    await context.services.auth.initialise();

    if (context.services.auth.isSignedIn())
      throw redirect({ href: safeReturnUrl(search.returnUrl), replace: true });
  },
  component: SignInPage,
  pendingComponent: OpeningPage,
});
