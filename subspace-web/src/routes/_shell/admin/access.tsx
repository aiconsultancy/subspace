import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { AccessPage } from "@/pages/admin/AccessPage.tsx";

interface AccessSearch {
  readonly initiative?: string | undefined;
}

export const Route = createFileRoute("/_shell/admin/access")({
  head: () => titleHead("Initiatives and access"),
  validateSearch: (search: Record<string, unknown>): AccessSearch => ({
    initiative: readString(search["initiative"]),
  }),
  component: AccessPage,
});
