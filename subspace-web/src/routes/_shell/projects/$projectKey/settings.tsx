import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { ProjectSettingsPage } from "@/pages/projects/settings/ProjectSettingsPage.tsx";

export const Route = createFileRoute("/_shell/projects/$projectKey/settings")({
  head: () => titleHead("Project settings"),
  component: ProjectSettingsPage,
});
