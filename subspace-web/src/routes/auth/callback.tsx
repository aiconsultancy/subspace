import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { AuthCallbackPage } from "@/pages/auth/AuthCallbackPage.tsx";

export const Route = createFileRoute("/auth/callback")({
  head: () => titleHead("Signing in"),
  component: AuthCallbackPage,
});
