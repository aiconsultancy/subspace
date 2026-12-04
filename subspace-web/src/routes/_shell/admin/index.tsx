import { createFileRoute, redirect } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";

export const Route = createFileRoute("/_shell/admin/")({
  head: () => titleHead("People"),
  beforeLoad: () => {
    throw redirect({ to: "/admin/people", replace: true });
  },
});
