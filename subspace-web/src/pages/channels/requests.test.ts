import { describe, expect, it } from "vitest";

import { requestOf, statusOf } from "@/test/channels.ts";

import {
  answeredInChannel,
  openRequests,
  requestCount,
  requestKicker,
  requestLabels,
  requestTarget,
} from "./requests.ts";

describe("openRequests", () => {
  it("counts a request shown on a ship and on Starbase once", () => {
    const shared = requestOf({ shipId: "ship-1" });

    expect(
      openRequests([
        statusOf({ actions: [shared, requestOf({ id: "request-2" })] }),
        statusOf({ shipId: "ship-1", actions: [shared] }),
      ]).map(({ id }) => id),
    ).toStrictEqual(["request-1", "request-2"]);
  });

  it("puts urgent requests first, then the longest waiting", () => {
    const actions = [
      requestOf({ id: "new", createdAt: "2026-12-02T09:00:00Z" }),
      requestOf({ id: "old", createdAt: "2026-11-02T09:00:00Z" }),
      requestOf({
        id: "urgent",
        urgent: true,
        createdAt: "2026-12-03T09:00:00Z",
      }),
    ];

    expect(
      openRequests([statusOf({ actions })]).map(({ id }) => id),
    ).toStrictEqual(["urgent", "old", "new"]);
  });

  it("keeps a request that arrives before the first briefing", () => {
    const request = requestOf();
    expect(
      openRequests([
        statusOf({
          enabled: false,
          current: null,
          freshness: "empty",
          actions: [request],
        }),
      ]),
    ).toStrictEqual([request]);
  });
});

describe("requestKicker", () => {
  it.each([
    [{ kind: "decision", reference: "D-00042-PLAT" }, "Your decision"],
    [{ kind: "review", reference: "marsh/tracker#4" }, "Review requested"],
    [{ kind: "merge", reference: "marsh/tracker#4" }, "Merge requested"],
    [{ kind: "approval", reference: "PLAT-4" }, "Approval requested"],
    [{ kind: "question", reference: "PLAT-4" }, "Your answer"],
    [{ kind: "issue", reference: "PLAT-4" }, "Needs you"],
    [{ kind: "decision", reference: "D-00042-PLAT", urgent: true }, "Urgent"],
  ] as const)("%o is tagged %s", (fields, tag) => {
    expect(requestKicker(requestOf(fields))).toBe(
      `${tag} · ${fields.reference}`,
    );
  });
});

describe("requestLabels", () => {
  it.each([
    ["review", "marsh/tracker#4", "Review · marsh/tracker#4"],
    ["merge", "marsh/tracker#4", "Merge · marsh/tracker#4"],
    ["question", "PLAT-4", "PLAT-4"],
    ["approval", "channel", "In channel"],
  ] as const)(
    "keeps the compact subject of a %s even when urgent",
    (kind, reference, subject) => {
      expect(
        requestLabels(requestOf({ kind, reference, urgent: true })),
      ).toMatchObject({ priority: "Urgent", subject });
    },
  );
});

describe("requestCount", () => {
  it("names one request and many", () => {
    expect([requestCount(1), requestCount(3)]).toStrictEqual([
      "1 request",
      "3 requests",
    ]);
  });
});

describe("requestTarget", () => {
  it.each([
    ["decision", "D-00042-PLAT", { kind: "decision", key: "D-00042-PLAT" }],
    ["issue", "PLAT-4", { kind: "issue", key: "PLAT-4" }],
    ["approval", "PLAT-4", { kind: "issue", key: "PLAT-4" }],
    ["question", "PLAT-4", { kind: "issue", key: "PLAT-4" }],
    [
      "merge",
      "marsh/tracker#4",
      {
        kind: "pullRequest",
        key: "marsh/tracker#4",
      },
    ],
  ] as const)("opens a %s about %s", (kind, reference, target) => {
    expect(requestTarget(requestOf({ kind, reference }))).toStrictEqual(target);
  });

  it.each([
    ["decision", "PLAT-4"],
    ["issue", "https://example.com/PLAT-4"],
    ["review", "https://example.com/pull/4"],
    ["merge", "PLAT-4"],
    ["question", "channel"],
  ] as const)("opens nothing for a %s about %s", (kind, reference) => {
    expect(
      requestTarget(
        requestOf({ kind, reference, title: "https://example.com PLAT-4" }),
      ),
    ).toBeNull();
  });
});

describe("answeredInChannel", () => {
  it("is a question or approval about the channel itself", () => {
    expect(
      [
        requestOf({ kind: "question", reference: "channel" }),
        requestOf({ kind: "approval", reference: "channel" }),
        requestOf({ kind: "question", reference: "PLAT-4" }),
        requestOf({ kind: "issue", reference: "channel" }),
      ].map((request) => answeredInChannel(request)),
    ).toStrictEqual([true, true, false, false]);
  });
});
