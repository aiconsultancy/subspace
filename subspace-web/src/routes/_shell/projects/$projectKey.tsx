import { createFileRoute, notFound } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { NotFoundPage } from "@/pages/not-found/NotFoundPage.tsx";

export const Route = createFileRoute("/_shell/projects/$projectKey")({
  beforeLoad: ({ params }) => {
    if (params.projectKey.trim() === "") throw notFound();
  },
  head: ({ match }) =>
    match.status === "notFound" ? titleHead("Page not found") : {},
  notFoundComponent: NotFoundPage,
});
