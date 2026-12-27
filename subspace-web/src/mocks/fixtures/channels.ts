/**
 * Sample channel statuses: one ship with a decision for the reader, one with
 * nothing to ask and a long history, one overdue, one with no status, and a
 * training ship that asks for many things at once.
 */
import { decisionId } from "./decisions.ts";
import { exampleFleet, ships, trainingFleet } from "./fleets.ts";
import { people } from "./people.ts";

import type {
  ChannelBriefing,
  ChannelRequest,
  ChannelStatus,
} from "@/integrations/channels/types.ts";

export interface FixtureChannel {
  readonly fleetId: string;
  /** Null for Starbase. */
  readonly shipId: string | null;
  /** False with no status, or with one the fleet has stopped checking. */
  readonly enabled: boolean;
  readonly confirmed: boolean;
  readonly freshness: ChannelStatus["freshness"];
  /** Newest first; the first is the current one. */
  readonly briefings: readonly ChannelBriefing[];
  /** What the channel itself asks, each of one person. */
  readonly requests: readonly (Omit<ChannelRequest, "shipId"> & {
    readonly assigneeId: string;
  })[];
}

function briefing(
  fields: Pick<
    ChannelBriefing,
    "author" | "body" | "headline" | "revision" | "updatedAt"
  > &
    Partial<ChannelBriefing>,
): ChannelBriefing {
  return { nextStep: "", phase: "started", generated: false, ...fields };
}

/** Enough earlier revisions for a second page of history. */
const soakRuns = Array.from({ length: 23 }, (_, index) => {
  const revision = 23 - index;

  return briefing({
    revision,
    author: "Sable",
    updatedAt: new Date(
      Date.UTC(2026, 10, 9 + Math.floor(revision / 2), 9 + (revision % 2) * 6),
    ).toISOString(),
    headline: `Soak run ${revision} passed`,
    body: "The comment endpoint held its limit for an hour under PLAT-14.",
    generated: revision % 5 === 0,
  });
});

export const fixtureChannels: readonly FixtureChannel[] = [
  {
    fleetId: exampleFleet.id,
    shipId: null,
    enabled: true,
    confirmed: true,
    freshness: "current",
    briefings: [
      briefing({
        revision: 12,
        author: "Rowan",
        updatedAt: "2026-12-02T09:36:00Z",
        headline: "One merge is ready and one decision is open.",
        body: "marsh/tracker#43 is approved. Beacon follows with PLAT-31 once its review finishes.",
        nextStep: "Next: Beacon starts PLAT-17 and Harbour takes PLAT-24.",
      }),
      briefing({
        revision: 11,
        author: "Rowan",
        updatedAt: "2026-12-01T16:20:00Z",
        headline: "The update stream is the priority this week",
        body: "Beacon has PLAT-31. Harbour keeps the comment endpoint steady.",
      }),
    ],
    requests: [
      {
        id: "request:starbase:merge-43",
        assigneeId: people.ada.id,
        kind: "merge",
        reference: "marsh/tracker#43",
        title: "Back off before reconnecting the update stream",
        urgent: false,
        createdAt: "2026-12-02T09:20:00Z",
      },
      {
        id: "request:starbase:review-43",
        assigneeId: people.rui.id,
        kind: "review",
        reference: "marsh/tracker#43",
        reviewerLogin: "rui",
        title: "Back off before reconnecting the update stream",
        urgent: false,
        createdAt: "2026-12-02T09:20:00Z",
      },
    ],
  },
  {
    fleetId: exampleFleet.id,
    shipId: ships.beacon,
    enabled: true,
    confirmed: true,
    freshness: "current",
    briefings: [
      briefing({
        revision: 4,
        author: people.perseus.displayName,
        updatedAt: "2026-12-02T09:41:00Z",
        headline: "The token work is in review and needs one choice from you.",
        body: "Lynx has PLAT-31 up in marsh/tracker#42. Two of three load runs are back, level with the PLAT-2 baseline.",
        nextStep:
          "Next: when marsh/tracker#42 merges, Lynx starts PLAT-17. Your answer decides how long a token lasts.",
      }),
      briefing({
        revision: 3,
        author: people.perseus.displayName,
        updatedAt: "2026-12-01T15:10:00Z",
        headline: "Tokens now carry their expiry",
        body: "PLAT-12 is ready for review. The account menu in PLAT-17 comes next.",
        nextStep: "Next: run the load test against the update stream.",
      }),
      briefing({
        revision: 2,
        author: people.perseus.displayName,
        updatedAt: "2026-11-30T11:05:00Z",
        headline: "PLAT-12 has started",
        body: "The first token is issued from the new endpoint.",
        generated: true,
      }),
    ],
    requests: [
      {
        id: decisionId(42),
        assigneeId: people.ada.id,
        kind: "decision",
        reference: "D-00042-PLAT",
        title: "Rotate agent API tokens every 30 days",
        urgent: false,
        createdAt: "2026-12-02T09:30:00Z",
      },
      {
        id: `request:${ships.beacon}:tokens`,
        assigneeId: people.rui.id,
        kind: "question",
        reference: "PLAT-12",
        title: "Which agents should get the new tokens first?",
        urgent: false,
        createdAt: "2026-12-02T09:32:00Z",
      },
    ],
  },
  {
    fleetId: exampleFleet.id,
    shipId: ships.harbour,
    enabled: true,
    confirmed: true,
    freshness: "current",
    briefings: [
      briefing({
        revision: 24,
        author: "Sable",
        updatedAt: "2026-12-02T09:22:00Z",
        headline: "The comment limit is holding under load",
        body: "PLAT-14 has run for a day without a refusal. PLAT-DOC-4 has the numbers.",
        nextStep: "Next: write the guide in PLAT-24.",
      }),
      ...soakRuns,
    ],
    requests: [],
  },
  {
    fleetId: exampleFleet.id,
    shipId: ships.compass,
    enabled: true,
    confirmed: false,
    freshness: "stale",
    briefings: [
      briefing({
        revision: 2,
        author: "Juno",
        updatedAt: "2026-12-01T11:48:00Z",
        headline: "Search is waiting for the new index",
        body: "Juno paused PLAT-22 until PLAT-21 is in.",
        nextStep: "Next: restart the search box work.",
      }),
    ],
    requests: [],
  },
  {
    fleetId: exampleFleet.id,
    shipId: ships.anvil,
    enabled: false,
    confirmed: false,
    freshness: "empty",
    briefings: [],
    requests: [],
  },
  {
    fleetId: trainingFleet.id,
    shipId: null,
    enabled: true,
    confirmed: false,
    freshness: "pending",
    briefings: [
      briefing({
        revision: 7,
        author: "Hazel",
        updatedAt: "2026-12-02T08:15:00Z",
        headline: "Skiff has questions on the offline work",
        body: "MOB-3 and MOB-4 are both in progress.",
        generated: true,
      }),
    ],
    requests: [],
  },
  {
    fleetId: trainingFleet.id,
    shipId: ships.skiff,
    enabled: true,
    confirmed: false,
    freshness: "current",
    briefings: [
      briefing({
        revision: 9,
        author: "Finch",
        updatedAt: "2026-12-02T08:10:00Z",
        headline: "Offline comments queue, but the order needs settling.",
        body: "MOB-3 stores a comment and sends it later. MOB-4 is next.",
        nextStep: "Next: finish the sync in MOB-4.",
      }),
    ],
    requests: [
      {
        id: `request:${ships.skiff}:storage`,
        assigneeId: people.ada.id,
        kind: "approval",
        reference: "MOB-13",
        title: "Approve a larger offline store for the prototype",
        urgent: true,
        createdAt: "2026-12-02T08:05:00Z",
      },
      {
        id: `request:${ships.skiff}:order`,
        assigneeId: people.ada.id,
        kind: "question",
        reference: "channel",
        title: "Send queued comments oldest first?",
        urgent: false,
        createdAt: "2026-12-02T07:40:00Z",
      },
      {
        id: decisionId(112),
        assigneeId: people.ada.id,
        kind: "decision",
        reference: "D-00012-MOB",
        title: "Cache the issue list for offline reading",
        urgent: false,
        createdAt: "2026-12-01T10:00:00Z",
      },
      {
        id: `request:${ships.skiff}:retry`,
        assigneeId: people.ada.id,
        kind: "issue",
        reference: "MOB-4",
        title: "Say how long a failed sync should keep trying",
        urgent: false,
        createdAt: "2026-12-02T07:55:00Z",
      },
    ],
  },
];
