import { bindingLimit as limit, reportOutcomes, type OutcomeItem } from "./briefing-outcomes";
import { digest } from "../channel-status-sources";
import { fits, type Bindings, type SeenOutcomes } from "./channel-maintenance";

type Text = { headline: string; body: string; nextStep: string };
type Tracker = Text & {
  phase: string;
  trackerDependencies: readonly string[];
  outcomeItems?: readonly OutcomeItem[];
  previousOutcomes?: SeenOutcomes;
};
type Ship = Text & Bindings & { key: string; revision: number };

const notice = "More updates in ship channels.";
const neutral = {
  headline: "Updates available.",
  body: "",
  nextStep: "Open ship channels for details.",
};

// Include the content in the stamp so a recreated channel cannot reuse a revision.
export const shipStamp = (ship: Ship) => digest(ship);

// Keep presentation order separate from the stable, ship-keyed fingerprint.
// Unseen publications lead. With no change, keep the previous lead in place.
export function orderShips(
  ships: readonly Ship[],
  heads: ReadonlyMap<string, { publishedAt: number | string }>,
  previous: readonly string[] = [],
) {
  const seen = new Set(previous);
  return ships
    .map((ship) => {
      const stamp = shipStamp(ship);
      const priority = !seen.has(stamp) ? 0 : stamp === previous[0] ? 1 : 2;
      return { ship, priority, time: Number(heads.get(ship.key)?.publishedAt ?? 0) };
    })
    .sort(
      (a, b) => a.priority - b.priority || b.time - a.time || a.ship.key.localeCompare(b.ship.key),
    )
    .map(({ ship }) => ship);
}

export function starbaseRollup(facts: Tracker, ships: readonly Ship[]) {
  return reportOutcomes(compose(facts, ships), facts.outcomeItems ?? [], facts.previousOutcomes);
}

function compose(facts: Tracker, ships: readonly Ship[]) {
  const { headline, body, nextStep, phase } = facts;
  const tracker = { headline, body, nextStep };
  const bindings: Bindings = { dependencies: facts.trackerDependencies };
  const candidates = ships.slice(0, limit);
  const revisions = candidates.map(shipStamp);
  const first = candidates[0];
  if (!first || phase === "unavailable")
    return { ...tracker, phase, bindings, revisions: [], tracker: true };

  // Prefer whole headlines and the lead next step. Reserve space for an
  // explicit omission notice before binding the sources actually quoted.
  while (candidates.length) {
    const omitted = candidates.length < ships.length;
    const summary = {
      headline: first.headline,
      body: [...candidates.slice(1).map((ship) => ship.headline), omitted ? notice : ""]
        .filter(Boolean)
        .join(" "),
      nextStep: first.nextStep,
    };
    const dependencies = [...new Set(candidates.flatMap((ship) => ship.dependencies))];
    const citations = [...new Map(candidates.flatMap((ship) => ship.citations ?? []))];
    if (dependencies.length + citations.length <= limit && fits(summary)) {
      return {
        ...summary,
        phase: omitted ? "condensed" : phase,
        revisions,
        tracker: false,
        bindings: { dependencies, citations },
      };
    }
    candidates.pop();
  }

  // Never attach an omitted officer's citations to a tracker summary.
  return facts.trackerDependencies.length <= limit && fits(tracker)
    ? { ...tracker, phase: "condensed", revisions, tracker: true, bindings }
    : { ...neutral, phase: "condensed", revisions, tracker: false, bindings: { dependencies: [] } };
}
