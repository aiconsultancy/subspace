/**
 * The sample chat of both fleets, up to 17:45 UTC on 3 December 2026.
 * Together its channels show what Messages can: two days, messages that
 * follow each other, threads, reactions, code, a link, requests that are done
 * and in progress, and unread messages for Ada Kim. Mock mode and the demo put
 * it on the fleets' servers; unit tests start with empty channels and say what
 * they need.
 */
import { projectAddress, shipChats } from "./chat-ships.ts";

/** Ada Kim, whose chat it is, by the account the mock API signs in. */
export const chatReader = "ada";

export interface SampleMessage {
  /** Names the message, for one that answers it. */
  readonly key?: string;
  readonly nick: string;
  readonly at: string;
  /** A message, unless it sets the channel's topic. */
  readonly command?: "PRIVMSG" | "TOPIC";
  readonly text: string;
  /** The key of the message it answers. */
  readonly answers?: string;
  /** Who reacted with what. */
  readonly reactions?: readonly (readonly [nick: string, reaction: string])[];
  /** What the officer it asks reported about it, and when. */
  readonly progress?: {
    readonly nick: string;
    readonly stages: readonly (readonly [stage: string, at: string])[];
  };
}

export interface SampleChannel {
  readonly channel: string;
  /** How far Ada has read. */
  readonly readUntil: string;
  readonly messages: readonly SampleMessage[];
}

const rowan = "example-rowan";
const perseus = "example-perseus";

const starbase: readonly SampleMessage[] = [
  {
    nick: rowan,
    at: "2026-12-02T09:20:10Z",
    text: "marsh/tracker#43 is approved and its checks passed, so it can merge.",
  },
  {
    nick: rowan,
    at: "2026-12-02T09:20:55Z",
    text: "Beacon goes on with PLAT-31, and with WEB-3 in the customer portal.",
  },
  {
    nick: "rui",
    at: "2026-12-02T09:26:00Z",
    text: "Good. My train lost the stream twice this morning, and on that branch it came back by itself.",
    reactions: [
      [rowan, "👍"],
      [chatReader, "👍"],
    ],
  },
  {
    key: "first",
    nick: chatReader,
    at: "2026-12-02T09:31:00Z",
    text: `${rowan}, which of the two do I look at first?`,
    progress: {
      nick: rowan,
      stages: [
        ["accepted", "2026-12-02T09:31:04Z"],
        ["reply", "2026-12-02T09:32:40Z"],
        ["completed", "2026-12-02T09:33:02Z"],
      ],
    },
  },
  {
    nick: rowan,
    at: "2026-12-02T09:33:00Z",
    text: "marsh/tracker#43. The portal does not need you until its design is signed off.",
    answers: "first",
  },
  {
    nick: rowan,
    at: "2026-12-03T09:05:00Z",
    text: "The release plan for self-service billing is ready to sign: D-00023-WEB. It needs Rui, Jane and Ada.",
  },
  {
    nick: "rui",
    at: "2026-12-03T11:31:00Z",
    text: "Signed. I watch the payments on all three days.",
  },
  {
    nick: "jane",
    at: "2026-12-03T14:13:00Z",
    text: "Signed as well.",
    reactions: [["rui", "🎉"]],
  },
  {
    nick: rowan,
    at: "2026-12-03T14:36:00Z",
    text: `Joe’s update on the customer portal is out, and it is back on track: ${projectAddress("WEB")}`,
  },
  {
    nick: rowan,
    at: "2026-12-03T16:56:00Z",
    text: "Anvil has completed everything on WEB-28.",
    reactions: [["joe", "🎉"]],
  },
  {
    nick: rowan,
    at: "2026-12-03T17:23:00Z",
    command: "TOPIC",
    text: "The customer portal first, until 18 December",
  },
  {
    nick: rowan,
    at: "2026-12-03T17:24:00Z",
    text: "The customer portal comes first until 18 December. WEB-4 and WEB-11 are in review.",
  },
  {
    nick: "rui",
    at: "2026-12-03T17:31:00Z",
    text: `@${chatReader} Yours is the last approval on D-00023-WEB. Can you look at it today?`,
  },
  {
    nick: rowan,
    at: "2026-12-03T17:36:00Z",
    text: "Nothing else holds up the release plan.",
  },
];

const command: readonly SampleMessage[] = [
  {
    nick: rowan,
    at: "2026-12-03T17:02:00Z",
    text: `${perseus}: a second change has to be refused (WEB-7) before you try the whole page.`,
  },
  {
    nick: perseus,
    at: "2026-12-03T17:03:00Z",
    text: "Understood. Lynx is on it.",
  },
  {
    nick: rowan,
    at: "2026-12-03T17:05:00Z",
    text: "example-sable: PLAT-24 is yours. Please write it from what the soak runs showed.",
  },
  {
    nick: "example-sable",
    at: "2026-12-03T17:06:00Z",
    text: "I will have a first version tomorrow.",
  },
];

/** Enough of them for a second page of history. */
const portalChecks = Array.from({ length: 108 }, (_, index): SampleMessage => ({
  nick: perseus,
  at: new Date(Date.UTC(2026, 10, 9, 8 + index * 5)).toISOString(),
  text:
    index % 12 === 7
      ? `Run ${index + 1} of the portal checks failed on one page. Lynx is on it.`
      : `Run ${index + 1} of the portal checks passed in ${6 + (index % 4)} minutes.`,
}));

const beacon: readonly SampleMessage[] = [
  {
    nick: perseus,
    at: "2026-11-09T07:30:00Z",
    command: "TOPIC",
    text: "Changing plan in the customer portal, WEB-3",
  },
  ...portalChecks,
  {
    nick: perseus,
    at: "2026-12-02T10:12:00Z",
    text: "Lynx has a first version for PLAT-12 in marsh/tracker#47. Two of three load runs are back, level with the PLAT-2 baseline.",
  },
  {
    nick: perseus,
    at: "2026-12-02T10:12:40Z",
    text: "How long a token lasts is Ada’s choice, in D-00042-PLAT.",
  },
  {
    nick: "rui",
    at: "2026-12-02T10:40:00Z",
    text: "What people ask support about tokens is at https://support.example.com/tokens",
  },
  {
    key: "refused",
    nick: chatReader,
    at: "2026-12-03T09:41:00Z",
    text: `@${perseus} What does the page get when a card is refused?`,
    progress: {
      nick: perseus,
      stages: [
        ["accepted", "2026-12-03T09:41:05Z"],
        ["tool", "2026-12-03T09:41:40Z"],
        ["reply", "2026-12-03T09:43:50Z"],
        ["completed", "2026-12-03T09:44:12Z"],
      ],
    },
  },
  {
    nick: perseus,
    at: "2026-12-03T09:44:10Z",
    text: [
      "The customer keeps their plan, limits and next invoice, and the page gets this:",
      "```http",
      "HTTP/1.1 402 Payment Required",
      "Content-Type: application/problem+json",
      "",
      '{ "status": 402, "detail": "Your bank refused the card." }',
      "```",
    ].join("\n"),
    answers: "refused",
  },
  {
    nick: "joe",
    at: "2026-12-03T09:52:00Z",
    text: "The page should say which card, by its last four digits.",
    answers: "refused",
  },
  {
    key: "digits",
    nick: chatReader,
    at: "2026-12-03T09:55:00Z",
    text: "Agreed. Can you add it to WEB-3?",
    answers: "refused",
  },
  {
    nick: perseus,
    at: "2026-12-03T17:20:00Z",
    text: "WEB-3 runs against the test API. Its design waits for Jane or Joe in D-00021-WEB.",
  },
  {
    nick: "joe",
    at: "2026-12-03T17:33:00Z",
    text: "Added. Support asks for the expiry date as well. Shall we show it?",
    answers: "digits",
  },
  {
    nick: chatReader,
    at: "2026-12-03T17:41:00Z",
    text: `@${perseus} Please try the whole page with a card that is refused.`,
    progress: {
      nick: perseus,
      stages: [
        ["accepted", "2026-12-03T17:41:05Z"],
        ["tool", "2026-12-03T17:43:30Z"],
      ],
    },
  },
];

export const sampleChat: readonly SampleChannel[] = [
  {
    channel: "#example-starbase",
    readUntil: "2026-12-03T17:25:00Z",
    messages: starbase,
  },
  {
    channel: "#example-command",
    readUntil: "2026-12-03T17:10:00Z",
    messages: command,
  },
  {
    channel: "#example-beacon",
    readUntil: "2026-12-03T17:25:00Z",
    messages: beacon,
  },
  ...shipChats,
];
