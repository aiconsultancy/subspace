/**
 * Older accepted decisions in the archived LEG project: enough of them that
 * "All" and "Accepted" need "Show more".
 */
import { people } from "./people.ts";

import type { DecisionSpec } from "./decision-seeds.ts";

const topics = [
  ["Import projects", "one project per source board"],
  ["Import people", "matched by e-mail address"],
  ["Import labels", "merged by name, ignoring case"],
  ["Import comments", "with their original dates"],
  ["Import attachments", "up to 25 MB each"],
  ["Import closed issues", "as completed, not archived"],
  ["Import sub-issues", "under their parents"],
  ["Import due dates", "as calendar dates"],
  ["Import priorities", "on the four-level scale"],
  ["Import estimates", "only where the project uses them"],
  ["Import milestones", "with their target dates"],
] as const;

const variants = ["in batches of 500", "overnight", "twice", "on request"];

/** 44 accepted decisions from the summer, oldest last. */
export const legacyDecisions: readonly DecisionSpec[] = topics.flatMap(
  ([subject, rule], topic) =>
    variants.map((variant, index) => {
      const number = topic * variants.length + index + 1;
      const day = 1 + (number % 28);
      const month = 9 - Math.floor(number / 12);
      const date = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

      return {
        sequence: 200 + number,
        identifier: `D-${String(number).padStart(5, "0")}-LEG`,
        projectKey: "LEG",
        title: `${subject} ${variant}, ${rule}`,
        status: "accepted",
        decidedOn: date,
        createdAt: `${date}T09:00:00Z`,
        madeById: people.ada.id,
        decision: `${subject} ${variant}: ${rule}.`,
        answeredAt: `${date}T12:00:00Z`,
        answeredById: people.ada.id,
      } satisfies DecisionSpec;
    }),
);
