/**
 * The chat of the ships beside Beacon, and of the Training fleet. Each
 * captain says where the work stands, with the issues, decisions, documents
 * and project updates it is about. Anvil's says that its tracker is completed.
 */
import type { SampleChannel } from "./chat.ts";

/**
 * A project's page, where its latest update is, on the site that shows the
 * chat. Updates have no key, so agents post the page's address. Node, where
 * the mock API also runs, has no site.
 */
export const projectAddress = (key: string) =>
  new URL(
    `${import.meta.env.BASE_URL}projects/${key}`,
    (globalThis.location as Location | undefined)?.origin ??
      "https://subspace.example.test",
  ).href;

const rowan = "example-rowan";
const moss = "example-moss";
const juno = "example-juno";
const sable = "example-sable";
const hazel = "training-hazel";
const finch = "training-finch";

const anvil: SampleChannel = {
  channel: "#example-anvil",
  readUntil: "2026-12-03T16:00:00Z",
  messages: [
    {
      nick: moss,
      at: "2026-11-23T09:05:00Z",
      command: "TOPIC",
      text: "Builds and releases, WEB-28",
    },
    {
      nick: moss,
      at: "2026-11-24T15:16:00Z",
      text: "WEB-29 is done. A release is now the same build that the checks passed: marsh/portal#18.",
    },
    {
      nick: moss,
      at: "2026-12-01T11:43:00Z",
      text: "WEB-30 is done. One command puts the last release back, in 40 seconds.",
      reactions: [["rui", "👍"]],
    },
    {
      nick: "rui",
      at: "2026-12-01T11:50:00Z",
      text: "WEB-DOC-3 allows five minutes, so that is plenty. Thank you.",
    },
    {
      key: "left",
      nick: "ada",
      at: "2026-12-03T14:20:00Z",
      text: `@${moss} What is left on WEB-28?`,
      progress: {
        nick: moss,
        stages: [
          ["accepted", "2026-12-03T14:20:04Z"],
          ["reply", "2026-12-03T14:21:10Z"],
          ["completed", "2026-12-03T14:21:32Z"],
        ],
      },
    },
    {
      nick: moss,
      at: "2026-12-03T14:21:30Z",
      text: "One issue: WEB-31, releasing to a list of customers first. It works on the test site. I am checking it with 20 customers on the list and 20 who are not.",
      answers: "left",
    },
    {
      nick: moss,
      at: "2026-12-03T16:52:00Z",
      text: [
        "**Everything on WEB-28 is completed.** All three issues are done, with evidence on each:",
        "WEB-29: we release the build that we tested",
        "WEB-30: the last release is back in 40 seconds",
        "WEB-31: a release can go to a list of customers first",
      ].join("\n"),
      reactions: [
        [rowan, "🎉"],
        ["joe", "🎉"],
        ["rui", "👍"],
      ],
    },
    {
      nick: moss,
      at: "2026-12-03T16:53:00Z",
      text: "The release plan needs nothing more from Anvil. It waits for the last approval on D-00023-WEB.",
    },
    {
      nick: "joe",
      at: "2026-12-03T17:12:00Z",
      text: "Thank you, Moss. That goes into my next update.",
    },
  ],
};

const compass: SampleChannel = {
  channel: "#example-compass",
  readUntil: "2026-12-01T12:10:00Z",
  messages: [
    {
      nick: juno,
      at: "2026-11-20T10:05:00Z",
      command: "TOPIC",
      text: "Search, PLAT-20",
    },
    {
      nick: juno,
      at: "2026-12-01T11:47:00Z",
      text: "I have paused PLAT-22. The search box has nothing to ask until PLAT-21 gives it an index.",
    },
    {
      key: "size",
      nick: "ada",
      at: "2026-12-01T11:58:00Z",
      text: `@${juno} Does that hold up all of PLAT-20?`,
      progress: {
        nick: juno,
        stages: [
          ["accepted", "2026-12-01T11:58:05Z"],
          ["reply", "2026-12-01T11:59:20Z"],
          ["completed", "2026-12-01T11:59:44Z"],
        ],
      },
    },
    {
      nick: juno,
      at: "2026-12-01T11:59:40Z",
      text: "Yes. Both of its issues wait for the index. PLAT-21 is with Perseus, who has WEB-3 first.",
      answers: "size",
    },
    {
      nick: "ada",
      at: "2026-12-01T12:04:00Z",
      text: "That is the right order. Search can wait until the portal is out.",
      reactions: [[juno, "👍"]],
    },
    {
      nick: rowan,
      at: "2026-12-03T17:28:00Z",
      text: `${juno}: your status is two days old. Is PLAT-22 still paused?`,
    },
  ],
};

const harbour: SampleChannel = {
  channel: "#example-harbour",
  readUntil: "2026-12-03T17:30:00Z",
  messages: [
    {
      nick: sable,
      at: "2026-11-20T09:00:00Z",
      command: "TOPIC",
      text: "The comment endpoint and its limits",
    },
    {
      nick: sable,
      at: "2026-12-02T09:22:00Z",
      text: "The trial limit on the comment endpoint has run for a day, and refused no person. PLAT-14 asks to keep it for good.",
    },
    {
      key: "agents",
      nick: "rui",
      at: "2026-12-02T09:48:00Z",
      text: `@${sable} And agents? They write more than we do.`,
      progress: {
        nick: sable,
        stages: [
          ["accepted", "2026-12-02T09:48:06Z"],
          ["tool", "2026-12-02T09:49:00Z"],
          ["reply", "2026-12-02T09:52:10Z"],
          ["completed", "2026-12-02T09:52:41Z"],
        ],
      },
    },
    {
      nick: sable,
      at: "2026-12-02T09:52:40Z",
      text: "One agent was refused twice while it copied old comments. It read this, waited, and went on:\n```http\nHTTP/1.1 429 Too Many Requests\nRetry-After: 20\n```",
      answers: "agents",
    },
    {
      nick: sable,
      at: "2026-12-03T17:10:00Z",
      text: "I write the guide in PLAT-24 tomorrow. Whether it lists every limit is Rui’s choice, in D-00039-PLAT.",
    },
    {
      nick: "rui",
      at: "2026-12-03T17:26:00Z",
      text: "I will answer it before you start.",
      reactions: [[sable, "👍"]],
    },
  ],
};

const trainingStarbase: SampleChannel = {
  channel: "#training-starbase",
  readUntil: "2026-12-02T08:30:00Z",
  messages: [
    {
      nick: hazel,
      at: "2026-12-01T15:10:00Z",
      text: `Rui’s update on the mobile app is out, and it is at risk: writing offline is behind. ${projectAddress("MOB")}`,
    },
    {
      nick: hazel,
      at: "2026-12-02T08:15:00Z",
      text: "Skiff has MOB-3 in progress, and MOB-4 after it. Its questions are in #training-skiff.",
    },
    {
      nick: "ada",
      at: "2026-12-02T08:24:00Z",
      text: "I will answer them, and D-00012-MOB, this week.",
      reactions: [[hazel, "👍"]],
    },
  ],
};

const trainingCommand: SampleChannel = {
  channel: "#training-command",
  readUntil: "2026-12-02T08:30:00Z",
  messages: [
    {
      nick: hazel,
      at: "2026-12-02T08:02:00Z",
      text: `${finch}: settle the order of comments in MOB-3 before you start on MOB-4.`,
    },
    {
      nick: finch,
      at: "2026-12-02T08:03:00Z",
      text: "Understood. I have asked Ada in our channel.",
    },
  ],
};

const skiff: SampleChannel = {
  channel: "#training-skiff",
  readUntil: "2026-12-02T08:30:00Z",
  messages: [
    {
      nick: finch,
      at: "2026-11-30T09:00:00Z",
      command: "TOPIC",
      text: "Writing offline, MOB-3 and MOB-4",
    },
    {
      nick: finch,
      at: "2026-12-01T09:40:00Z",
      text: "Reading offline works on every test phone (MOB-2). D-00012-MOB asks whether to turn it on for everyone.",
    },
    {
      nick: finch,
      at: "2026-12-02T08:10:00Z",
      text: "MOB-3 keeps a comment and sends it later. When the signal drops twice, two comments can change places. May I send them oldest first?",
    },
    {
      nick: finch,
      at: "2026-12-03T09:20:00Z",
      text: "The order holds on my test phone now, over 30 drops. MOB-4 still waits for your answer.",
    },
  ],
};

export const shipChats: readonly SampleChannel[] = [
  anvil,
  compass,
  harbour,
  trainingStarbase,
  trainingCommand,
  skiff,
];
