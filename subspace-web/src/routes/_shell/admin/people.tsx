import { createFileRoute } from "@tanstack/react-router";

import { readBoolean, readString } from "@/lib/search-params.ts";
import { titleHead } from "@/lib/page-title.ts";
import { PeoplePage } from "@/pages/admin/PeoplePage.tsx";

export const Route = createFileRoute("/_shell/admin/people")({
  head: () => titleHead("People"),
  validateSearch: (
    search: Record<string, unknown>,
  ): { project?: string | undefined; grant?: boolean | undefined } => ({
    project: readString(search["project"]),
    grant: readBoolean(search["grant"]),
  }),
  component: PeoplePage,
});
