import { createFileRoute } from "@tanstack/react-router";

import { AppShell } from "@/pages/shell/AppShell.tsx";

/** Pathless layout: every signed-in page renders inside the shell. */
export const Route = createFileRoute("/_shell")({
  component: AppShell,
});
