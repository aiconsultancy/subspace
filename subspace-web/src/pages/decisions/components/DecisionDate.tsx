import { DateText } from "@/components/patterns/DateText.tsx";
import { decisionDate } from "@/lib/format/dates.ts";

import type { Decision } from "@/integrations/decisions/types.ts";

/** The day a decision was made or, for an open one, proposed. */
export function DecisionDate({ decision }: { readonly decision: Decision }) {
  return <DateText value={decisionDate(decision)} />;
}
