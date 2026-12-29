import { useNow } from "@/lib/hooks/use-now.ts";

import {
  byUrgency,
  changesWithTime,
  progressLabel,
  requestState,
} from "./request-label.ts";
import { nameOf } from "./sender.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { RequestProgress } from "@/lib/irc/requests.ts";
import type { Conversation } from "./conversation.ts";

const nothing: RequestProgress = { officers: [], notices: [] };

/** How the officers get on with what a message asks, a failure first. */
export function useOfficerReports(
  { fleet, view }: Conversation,
  { id, time }: ChatLine,
) {
  const request = view.requests.get(id ?? "") ?? nothing;
  const now = useNow(request.officers.some(changesWithTime));

  return {
    request,
    /** How the request stands as a whole. */
    state: requestState(request.officers, now),
    reports: request.officers.toSorted(byUrgency).map((officer) => ({
      officer,
      name: nameOf(fleet.officers, officer.officer),
      label: progressLabel(officer, time, now),
      state: requestState([officer], now),
    })),
  };
}
