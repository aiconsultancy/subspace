import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { PeoplePage } from "@/pages/admin/PeoplePage.tsx";

export const Route = createFileRoute("/_shell/admin/people")({
  head: () => titleHead("People"),
  component: PeoplePage,
});
