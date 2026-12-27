import { useNow } from "@/lib/hooks/use-now.ts";

import { OfficerSteps } from "./OfficerSteps.tsx";
import { nameOf } from "./people.ts";
import { isStale, progressLabel } from "./request-label.ts";
import { readSteps, worstFirst } from "./request-steps.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { OfficerProgress } from "@/lib/irc/requests.ts";
import type { Conversation } from "./conversation.ts";

export interface RequestStepsProps {
  readonly conversation: Conversation;
  readonly line: ChatLine;
}

function stateOf(officer: OfficerProgress, now: number) {
  if (officer.outcome === "completed") return "done";

  if (officer.outcome === "failed") return "failed";

  return officer.active && !isStale(officer, now) ? "running" : "past";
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

  const officers = worstFirst(request);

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
      state={stateOf(officer, now)}
    />
  ));
}
