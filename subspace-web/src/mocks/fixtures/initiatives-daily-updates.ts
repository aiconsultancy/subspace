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
    "- Issue PLAT-12 · Issue short-lived API tokens to agents (current state: Todo)",
    "- Issue PLAT-1 · Live updates for the web app (current state: In progress)",
    "- Pull request https://example.com/platform/pull/58 · Send a keepalive on the update stream (open)",
  ].join("\n"),
  "2026-12-02": [
    "## Platform launch",
    "",
    "- Decision D-00042-PLAT · Rotate agent API tokens every 30 days (proposed)",
    "- Decision D-00041-PLAT · Sign off the session storage design (PLAT-DOC-4 revision 5) (proposed)",
    "- Issue PLAT-12 · Issue short-lived API tokens to agents (current state: Todo)",
  ].join("\n"),
  "2026-11-21": [
    "## Weekly round-up",
    "",
    "- Issue PLAT-2 · Publish issue changes on the update stream (current state: Done)",
  ].join("\n"),
};

function body(day: string) {
  return (
    bodies[day] ??
    [
      "## Platform launch",
      "",
      `- Issue PLAT-12 · Issue short-lived API tokens to agents (current state: Todo)`,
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
  authorId: people.perseus.id,
  body: body(day),
  publishedAt: publishedAt(day),
}));
