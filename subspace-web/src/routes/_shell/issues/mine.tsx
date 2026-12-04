import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { MyIssuesPage } from "@/pages/issues/MyIssuesPage.tsx";

export const Route = createFileRoute("/_shell/issues/mine")({
  head: () => titleHead("My issues"),
  component: MyIssuesPage,
});
