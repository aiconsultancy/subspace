import { fits, type Bindings, type SeenOutcomes } from "./channel-maintenance";

export const bindingLimit = 128;

type Stamp = SeenOutcomes[string];
export type OutcomeItem = {
  key: string;
  reference: string;
  phase: string;
  lastClosure?: string | null;
};
type Briefing = {
  headline: string;
  body: string;
  nextStep: string;
  phase: string;
  bindings: Bindings;
};

const labels = new Map([
  ["completed", "Completed"],
  ["canceled", "Cancelled"],
  ["duplicate", "Marked duplicate"],
]);

// Store only opaque issue bindings and the last outcome actually displayed.
// A changed reopen event distinguishes a second closure in the same state.
function transition(previous: Stamp, current: Stamp, reference: string) {
  const reopened = current.reopened && previous.reopened !== current.reopened;

  const parts: string[] = [];
  if (reopened || (previous.closed && !current.closed))
    parts.push(previous.closed ? "Reopened" : "Closed and reopened");
  if (current.closed && (previous.closed !== current.closed || reopened))
    parts.push(labels.get(current.closed)!);
  return parts.map((label) => label + " " + reference + ".").join(" ");
}

export function reportOutcomes<T extends Briefing>(
  briefing: T,
  items: readonly OutcomeItem[],
  previous: SeenOutcomes | undefined,
) {
  const outcomes: SeenOutcomes = {};
  const dependencies = new Set(briefing.bindings.dependencies);
  let body = briefing.body;
  let reported = false;
  let deferred = false;
  for (const item of items) {
    const key = item.key;
    const known = previous?.[key];
    const current: Stamp = {
      closed: labels.has(item.phase) ? item.phase : undefined,
      reopened: item.lastClosure ?? undefined,
    };
    // A newly visible issue starts at its current state. Do not replay old work.
    const line = known && transition(known, current, item.reference);
    if (line) {
      const candidate = [body, line].filter(Boolean).join(" ");
      const size =
        dependencies.size +
        Number(!dependencies.has(key)) +
        (briefing.bindings.citations?.length ?? 0);
      if (
        briefing.phase === "unavailable" ||
        size > bindingLimit ||
        !fits({ ...briefing, body: candidate })
      ) {
        outcomes[key] = known;
        deferred = true;
        continue;
      }
      body = candidate;
      dependencies.add(key);
      reported = true;
    }
    outcomes[key] = current;
  }
  const omitted = deferred && briefing.phase !== "unavailable";
  return {
    ...briefing,
    body,
    outcomes,
    reported,
    deferred: omitted,
    phase: omitted ? "condensed" : briefing.phase,
    bindings: { ...briefing.bindings, dependencies: [...dependencies] },
  };
}
