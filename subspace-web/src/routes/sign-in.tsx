import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { SignInPage } from "@/pages/auth/SignInPage.tsx";

export const Route = createFileRoute("/sign-in")({
  head: () => titleHead("Sign in"),
  component: SignInPage,
});
