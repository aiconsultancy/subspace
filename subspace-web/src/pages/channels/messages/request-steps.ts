import { foldName } from "@/lib/irc/message.ts";
import { noticeLabel } from "@/lib/irc/requests.ts";

import type {
  OfficerProgress,
  RequestOutcome,
  RequestProgress,
} from "@/lib/irc/requests.ts";

/** Something an officer reported on the way, and when. */
export interface RequestStep {
  readonly label: string;
  readonly time: number;
}

/** What an officer went through, up to where they stand now. */
export function readSteps(
  { notices }: RequestProgress,
  { officer, reported }: OfficerProgress,
): RequestStep[] {
  const reports = notices
    .filter(
      ({ from, account, time }) =>
        foldName(from ?? account ?? "") === foldName(officer) &&
        time <= reported,
    )
    .map((notice) => ({ label: noticeLabel(notice), time: notice.time }));

  // The agents repeat a report to show that it still holds.
  return reports.filter(
    ({ label }, index) => label !== reports[index - 1]?.label,
  );
}

const order: readonly (RequestOutcome | null)[] = [
  "failed",
  null,
  "noOutput",
  "completed",
];

/** The officers on a request, the one that needs the reader's eye first. */
export const worstFirst = ({ officers }: RequestProgress) =>
  officers.toSorted(
    (left, right) => order.indexOf(left.outcome) - order.indexOf(right.outcome),
  );
