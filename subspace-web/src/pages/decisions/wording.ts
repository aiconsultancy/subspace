/** Small pieces of wording the decisions pages share. */
import type { Decision } from "@/integrations/decisions/types.ts";

/** "Proposed by Ada Kim", "Proposed by Perseus (agent)" or "Proposed by Unknown". */
export function proposerOf(decision: Decision) {
  if (decision.madeByType === "agent") {
    const name = decision.madeByAgentName ?? decision.madeBy?.displayName;

    return name === undefined
      ? "Proposed by Unknown"
      : `Proposed by ${name} (agent)`;
  }

  return `Proposed by ${decision.madeBy?.displayName ?? "Unknown"}`;
}

/** "1 linked issue", "3 linked issues". */
export function linkedCount(count: number) {
  return count === 1 ? "1 linked issue" : `${String(count)} linked issues`;
}
