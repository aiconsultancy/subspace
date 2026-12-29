import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readDecisionReturnSearch } from "@/pages/decisions/decision-return.ts";
import { DecisionDetailPage } from "@/pages/decisions/DecisionDetailPage.tsx";

export const Route = createFileRoute("/_shell/decisions/$decisionId")({
  head: ({ params }) => titleHead(params.decisionId),
  validateSearch: readDecisionReturnSearch,
  component: DecisionDetailPage,
});
