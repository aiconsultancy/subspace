import { getRouteApi } from "@tanstack/react-router";

import {
  useListReturn,
  useRecordListReturn,
} from "@/components/patterns/use-list-return.ts";

import { decisionLogCrumb } from "./decision-return.ts";

const route = getRouteApi("/_shell/decisions/$decisionId");

export function useDecisionReturn() {
  const search = route.useSearch();
  const remembered = useListReturn();
  const origin = decisionLogCrumb(search) ?? remembered;

  // Keep the trail for in-text references that carry no return search.
  useRecordListReturn("/_shell/decisions/$decisionId", origin);

  return origin;
}
