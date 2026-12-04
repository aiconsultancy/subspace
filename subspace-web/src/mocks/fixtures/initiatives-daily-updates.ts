/**
 * Morning briefings for Platform launch, newest first: thirteen days with
 * activity, so the page shows ten and offers older ones. Mobile client has
 * none.
 */
import { initiativeIds, people } from "./people.ts";

import type { DailyUpdate } from "@/integrations/initiatives/types.ts";

const days = [
  "2026-12-03",
  "2026-12-02",
  "2026-12-01",
  "2026-11-30",
  "2026-11-27",
  "2026-11-26",
  "2026-11-25",
  "2026-11-24",
  "2026-11-23",
  "2026-11-21",
  "2026-11-20",
  "2026-11-19",
  "2026-11-18",
] as const;

const bodies: Readonly<Record<string, string>> = {
  "2026-12-03": [
    "## Platform launch",
    "",
    "- Issue PLAT-12 · Store sessions in the database (current state: In progress)",
    "- Issue PLAT-1 · Platform API: authentication and sessions (current state: In progress)",
    "- Pull request https://example.com/platform/pull/58 · Add session storage (open)",
  ].join("\n"),
  "2026-12-02": [
    "## Platform launch",
    "",
    "- Decision D-00042-PLAT · Keep sessions in the database, as PLAT-DOC-4 revision 3 proposes (proposed)",
    "- Decision D-00041-PLAT · Sign people out after 30 days without use (accepted)",
    "- Issue PLAT-12 · Store sessions in the database (current state: In progress)",
  ].join("\n"),
  "2026-11-21": [
    "## Weekly round-up",
    "",
    "- Issue PLAT-2 · Platform API: billing exports (current state: Backlog)",
  ].join("\n"),
};

function body(day: string) {
  return (
    bodies[day] ??
    [
      "## Platform launch",
      "",
      `- Issue PLAT-12 · Store sessions in the database (current state: In progress)`,
    ].join("\n")
  );
}

function publishedAt(day: string) {
  // One briefing was caught up two days late.
  return day === "2026-11-21" ? "2026-11-23T09:02:00Z" : `${day}T08:30:00Z`;
}

export const dailyUpdates: readonly DailyUpdate[] = days.map((day) => ({
  initiativeId: initiativeIds.platform,
  reportDate: day,
  authorId: people.orion.id,
  body: body(day),
  publishedAt: publishedAt(day),
}));
