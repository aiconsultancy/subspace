import { createFileRoute, redirect } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";

export const Route = createFileRoute("/_shell/")({
  head: () => titleHead("My issues"),
  beforeLoad: () => {
    throw redirect({ to: "/issues/mine", replace: true });
  },
});
