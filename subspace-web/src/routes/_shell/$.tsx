import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { ShellFallbackPage } from "@/pages/shell/ShellFallbackPage.tsx";

export const Route = createFileRoute("/_shell/$")({
  head: () => titleHead("Page not found"),
  component: ShellFallbackPage,
});
