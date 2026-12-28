import { DateText } from "@/components/patterns/DateText.tsx";
import { decisionDate } from "@/lib/format/dates.ts";

import type { Decision } from "@/integrations/decisions/types.ts";

/** A decision's date: the day it was answered, or else the date it was logged with. */
export function DecisionDate({ decision }: { readonly decision: Decision }) {
  return <DateText value={decisionDate(decision)} />;
}
