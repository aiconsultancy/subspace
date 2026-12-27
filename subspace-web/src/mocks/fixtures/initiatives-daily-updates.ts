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
    "- Pull request https://example.com/marsh/tracker/pull/43 · Back off before reconnecting the update stream (open)",
    "",
    "## Customer portal",
    "",
    "- Decision D-00022-WEB · Sign off the Plan changes spec (WEB-DOC-2 revision 2) (accepted)",
    "- Decision D-00021-WEB · Sign off the Change plan design (WEB-DOC-1 revision 3) (proposed)",
    "- Issue WEB-3 · Let customers change plan without contacting support (current state: In progress)",
  ].join("\n"),
  "2026-12-02": [
    "## Platform launch",
    "",
    "- Decision D-00041-PLAT · Sign off the session storage design (PLAT-DOC-4 revision 5) (proposed)",
    "- Issue PLAT-12 · Issue short-lived API tokens to agents (current state: Todo)",
    "",
    "## Customer portal",
    "",
    "- Decision D-00020-WEB · Sign off the Change plan design (WEB-DOC-1 revision 2) (rejected)",
    "- Issue WEB-7 · Charge the difference when a plan goes up (current state: In progress)",
  ].join("\n"),
  "2026-11-27": [
    "## Customer portal",
    "",
    "- Decision D-00019-WEB · When should a plan change take effect? (accepted)",
    "- Issue WEB-5 · Load the usage chart in under a second (current state: Done)",
  ].join("\n"),
  "2026-11-21": [
    "## Weekly round-up",
    "",
    "- Issue PLAT-2 · Publish issue changes on the update stream (current state: Done)",
    "- Issue WEB-2 · Show invoices in the customer portal (current state: Done)",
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
