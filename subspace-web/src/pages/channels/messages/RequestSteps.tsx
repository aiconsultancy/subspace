import { OfficerSteps } from "./OfficerSteps.tsx";
import { readSteps } from "./request-steps.ts";
import { useOfficerReports } from "./use-officer-reports.ts";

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
  const { request, reports } = useOfficerReports(conversation, line);

  return reports.map(({ officer, name, label, state }) => (
    <OfficerSteps
      key={officer.officer}
      name={reports.length > 1 ? name : null}
      steps={readSteps(request, officer)}
      label={label}
      state={state}
    />
  ));
}
