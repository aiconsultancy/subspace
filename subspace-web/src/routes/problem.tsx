import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { ProblemPage } from "@/pages/problem/ProblemPage.tsx";

export const Route = createFileRoute("/problem")({
  head: () => titleHead("Something went wrong"),
  component: ProblemPage,
});
