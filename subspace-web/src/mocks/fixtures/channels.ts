/**
 * Sample channel statuses: one ship with a decision for the reader, one with
 * nothing to ask and a long history, one overdue, one whose tracker is
 * completed, and a training ship that asks for many things at once.
 */
import { decisionId } from "./decision-seeds.ts";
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
    body: "The comment endpoint held its trial limit for an hour.",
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
        revision: 13,
        author: "Rowan",
        updatedAt: "2026-12-03T17:24:00Z",
        headline: "The customer portal comes first until 18 December.",
        body: "Rui and Jane have signed off the release plan, D-00023-WEB; yours is the last approval. WEB-4 and WEB-11 are in review, and Anvil has completed everything on WEB-28. marsh/tracker#43 is approved and can merge.",
        nextStep:
          "Next: Beacon finishes WEB-3, and Harbour writes the rate-limit guide in PLAT-24.",
      }),
      briefing({
        revision: 12,
        author: "Rowan",
        updatedAt: "2026-12-02T09:36:00Z",
        headline: "One merge is ready and one decision is open.",
        body: "marsh/tracker#43 is approved. Beacon goes on with PLAT-31 and with WEB-3 in the customer portal.",
        nextStep: "Next: Harbour takes PLAT-24.",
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
        revision: 5,
        author: people.perseus.displayName,
        updatedAt: "2026-12-03T17:20:00Z",
        headline: "Changing plan works, and waits for three answers.",
        body: "WEB-3 runs against the test API with revision 3 of the design. The design waits for Jane or Joe (D-00021-WEB), and teams that are too big wait for Joe (D-00024-WEB). The release plan waits for you (D-00023-WEB).",
        nextStep:
          "Next: Lynx refuses a second change while the first is running (WEB-7). Then I try the whole page with a card that is refused.",
      }),
      briefing({
        revision: 4,
        author: people.perseus.displayName,
        updatedAt: "2026-12-02T10:12:00Z",
        headline: "The token work needs one choice from you.",
        body: "Lynx has a first version for PLAT-12 in marsh/tracker#47. Two of three load runs are back, level with the PLAT-2 baseline.",
        nextStep:
          "Next: your answer to D-00042-PLAT decides how long a token lasts. Then PLAT-12 starts for real, and PLAT-17 after it.",
      }),
      briefing({
        revision: 3,
        author: people.perseus.displayName,
        updatedAt: "2026-12-01T15:10:00Z",
        headline: "Tokens now carry their expiry",
        body: "The first version for PLAT-12 works on the test fleet. The account menu in PLAT-17 comes next.",
        nextStep: "Next: run the load test against the update stream.",
      }),
      briefing({
        revision: 2,
        author: people.perseus.displayName,
        updatedAt: "2026-11-30T11:05:00Z",
        headline: "A first version for PLAT-12",
        body: "The test fleet got its first token from the new endpoint.",
        generated: true,
      }),
    ],
    requests: [
      {
        id: decisionId(323),
        assigneeId: people.ada.id,
        kind: "decision",
        reference: "D-00023-WEB",
        title: "Sign off the release plan for self-service billing",
        urgent: true,
        createdAt: "2026-12-03T09:02:00Z",
      },
      {
        id: decisionId(321),
        assigneeId: people.jane.id,
        kind: "decision",
        reference: "D-00021-WEB",
        title: "Sign off the Change plan design",
        urgent: false,
        createdAt: "2026-12-02T09:31:00Z",
      },
      {
        id: decisionId(324),
        assigneeId: people.joe.id,
        kind: "decision",
        reference: "D-00024-WEB",
        title: "What happens when a team is too big for the plan it picks?",
        urgent: false,
        createdAt: "2026-12-03T15:20:00Z",
      },
      {
        id: decisionId(42),
        assigneeId: people.ada.id,
        kind: "decision",
        reference: "D-00042-PLAT",
        title: "Rotate agent API tokens every 30 days",
        urgent: false,
        createdAt: "2026-12-02T10:00:00Z",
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
        author: people.sable.displayName,
        updatedAt: "2026-12-02T09:22:00Z",
        headline: "The comment limit is holding under load",
        body: "The trial limit has run for a day without refusing a person. PLAT-14 asks to keep it for good.",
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
    enabled: true,
    confirmed: true,
    freshness: "current",
    briefings: [
      briefing({
        revision: 4,
        author: people.moss.displayName,
        updatedAt: "2026-12-03T16:54:00Z",
        headline: "Everything on the tracker is completed.",
        body: "Everything on WEB-28 is done: WEB-29, WEB-30 and WEB-31, with evidence on each. We release the build that we tested, to a list of customers first, and the last release is back in 40 seconds.",
        nextStep:
          "Next: the first step of the release plan on 14 December, once D-00023-WEB has its last approval.",
      }),
      briefing({
        revision: 3,
        author: people.moss.displayName,
        updatedAt: "2026-12-01T13:05:00Z",
        headline: "Two of three are done on WEB-28",
        body: "WEB-30 puts the last release back with one command. I tried it five times, and the slowest took 48 seconds.",
        nextStep: "Next: release to a list of customers first, in WEB-31.",
      }),
      briefing({
        revision: 2,
        author: people.moss.displayName,
        updatedAt: "2026-11-24T15:20:00Z",
        headline: "A release is now the build we tested",
        body: "marsh/portal#18 finishes WEB-29. A release takes 3 minutes, down from 11.",
        nextStep: "Next: WEB-30, going back with one command.",
      }),
    ],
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
        body: "Skiff works on MOB-3 with Ada, and MOB-4 comes next.",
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
        author: people.finch.displayName,
        updatedAt: "2026-12-02T08:10:00Z",
        headline: "Offline comments queue, but the order needs settling.",
        body: "Finch works on MOB-3 with Ada: it stores a comment and sends it later. MOB-4 is next.",
        nextStep: "Next: start the sync in MOB-4.",
      }),
    ],
    requests: [
      {
        id: `request:${ships.skiff}:storage`,
        assigneeId: people.ada.id,
        kind: "approval",
        reference: "MOB-3",
        title: "Approve a larger offline store for the field trial",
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
