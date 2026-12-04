import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { NotFoundPage } from "@/pages/not-found/NotFoundPage.tsx";

export const Route = createFileRoute("/_shell/admin/$")({
  head: () => titleHead("Page not found"),
  component: NotFoundPage,
});
