import { useNow } from "@/lib/hooks/use-now.ts";

import { OfficerSteps } from "./OfficerSteps.tsx";
import { nameOf } from "./people.ts";
import { byUrgency, progressLabel, requestState } from "./request-label.ts";
import { readSteps } from "./request-steps.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Conversation } from "./conversation.ts";

export interface RequestStepsProps {
  readonly conversation: Conversation;
  readonly line: ChatLine;
}

/**
 * How the officers got on with what a message asks; nothing without a
 * report. The clock runs on, so this is no live region.
 */
export function RequestSteps({ conversation, line }: RequestStepsProps) {
  const request = conversation.view.requests.get(line.id ?? "");

  const runs = request?.officers.some(
    ({ outcome, stale }) => outcome === null && !stale,
  );

  const now = useNow(runs === true);

  if (request === undefined) return null;

  const officers = request.officers.toSorted(byUrgency);

  return officers.map((officer) => (
    <OfficerSteps
      key={officer.officer}
      name={
        officers.length > 1
          ? nameOf(conversation.fleet.officers, officer.officer)
          : null
      }
      steps={readSteps(request, officer)}
      label={progressLabel(officer, line.time, now)}
      state={requestState([officer], now)}
    />
  ));
}
