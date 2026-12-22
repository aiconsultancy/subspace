import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { LandingPage } from "@/pages/shell/LandingPage.tsx";

export const Route = createFileRoute("/_shell/")({
  head: () => titleHead("Home"),
  component: LandingPage,
});
