import { getRouteApi, useLocation } from "@tanstack/react-router";

import { DecisionView } from "./components/DecisionView.tsx";

const route = getRouteApi("/_shell/decisions/$decisionId");

/**
 * A decision: answer it, see its outcome, its text and history, and its
 * properties with the lifecycle actions. Another decision in the address
 * starts afresh (no flash, no open editor).
 */
export function DecisionDetailPage() {
  const { decisionId } = route.useParams();

  const logged = useLocation({
    select: (location) => location.state.decisionLogged === true,
  });

  return (
    <DecisionView
      key={decisionId.toUpperCase()}
      reference={decisionId}
      logged={logged}
    />
  );
}
