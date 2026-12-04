import { createFileRoute, redirect } from "@tanstack/react-router";

import { homePath } from "@/lib/auth/return-url.ts";
import { titleHead } from "@/lib/page-title.ts";

export const Route = createFileRoute("/_shell/")({
  head: () => titleHead("My issues"),
  beforeLoad: () => {
    throw redirect({ to: homePath, replace: true });
  },
});
