import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readBoolean, readString } from "@/lib/search-params.ts";
import { DecisionsPage } from "@/pages/decisions/DecisionsPage.tsx";

interface DecisionsSearch {
  readonly status?: string | undefined;
  readonly project?: string | undefined;
  readonly maker?: string | undefined;
  readonly assignedToMe?: boolean | undefined;
  readonly q?: string | undefined;
}

export const Route = createFileRoute("/_shell/decisions/")({
  head: () => titleHead("Decisions"),
  validateSearch: (search: Record<string, unknown>): DecisionsSearch => ({
    status: readString(search["status"]),
    project: readString(search["project"]),
    maker: readString(search["maker"]),
    assignedToMe: readBoolean(search["assignedToMe"]),
    q: readString(search["q"]),
  }),
  component: DecisionsPage,
});
