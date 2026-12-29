import { getRouteApi } from "@tanstack/react-router";

import { decisionLogCrumb } from "./decision-return.ts";

const route = getRouteApi("/_shell/decisions/$decisionId");

export function useDecisionReturn() {
  const search = route.useSearch();

  return decisionLogCrumb(search);
}
