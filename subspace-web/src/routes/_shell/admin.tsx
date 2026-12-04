import { createFileRoute } from "@tanstack/react-router";

import { guardAdmin } from "@/app/guards.ts";
import { titleHead } from "@/lib/page-title.ts";
import { AdminErrorPage } from "@/pages/admin/AdminErrorPage.tsx";

/** Administration: administrators only; the pages never load for others. */
export const Route = createFileRoute("/_shell/admin")({
  head: () => titleHead("Administration"),
  beforeLoad: async ({ context, location }) => {
    await guardAdmin(context, location);
  },
  errorComponent: AdminErrorPage,
});
