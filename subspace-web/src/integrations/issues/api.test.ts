import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { MAX_THREAD_REPLY_CONCURRENCY } from "@/lib/map-with-concurrency.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { fetchChildren, fetchThreads } from "./api.ts";

describe("fetchThreads", () => {
  it("bounds concurrent reply fetches while returning all threads in oldest-first order", async () => {
    const rootCount = 10;
    let inFlight = 0;
    let peakInFlight = 0;

    const roots = Array.from({ length: rootCount }, (_, i) => ({
      id: `root-${String(i).padStart(2, "0")}`,
      issueId: "issue-1",
      parentCommentId: null,
      authorType: "user",
      authorId: "user-1",
      authorName: "Ada Kim",
      body: `Root ${i}`,
      hasReplies: true,
      replyCount: 1,
      createdAt: `2026-12-04T09:${String(rootCount - 1 - i).padStart(2, "0")}:00Z`,
      updatedAt: `2026-12-04T09:${String(rootCount - 1 - i).padStart(2, "0")}:00Z`,
    }));

    server.use(
      http.get("*/api/v1/issues/PLAT-99/comments", () =>
        HttpResponse.json({ items: roots, nextCursor: null }),
      ),
      http.get(
        "*/api/v1/issues/PLAT-99/comments/:root/replies",
        async ({ params }) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);

          const gate = Promise.withResolvers<void>();

          queueMicrotask(() => {
            gate.resolve();
          });
          await gate.promise;
          inFlight -= 1;

          return HttpResponse.json({
            items: [
              {
                id: `reply-${String(params["root"])}`,
                issueId: "issue-1",
                parentCommentId: String(params["root"]),
                authorType: "user",
                authorId: "user-1",
                authorName: "Ada Kim",
                body: `Reply to ${String(params["root"])}`,
                hasReplies: false,
                replyCount: 0,
                createdAt: "2026-12-04T10:00:00Z",
                updatedAt: "2026-12-04T10:00:00Z",
              },
            ],
            nextCursor: null,
          });
        },
      ),
    );

    const services = createTestServices();

    await signInAs(services, "admin");

    const { items: threads } = await fetchThreads(services.api, "PLAT-99");

    expect(threads).toHaveLength(rootCount);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(MAX_THREAD_REPLY_CONCURRENCY);
    expect(threads[0]?.root.id).toBe("root-09");
    expect(threads.at(-1)?.root.id).toBe("root-00");
  });

  it("aborts sibling reply fetches and rejects with the first error when one thread fails", async () => {
    const roots = Array.from({ length: 6 }, (_, i) => ({
      id: `root-${String(i).padStart(2, "0")}`,
      issueId: "issue-1",
      parentCommentId: null,
      authorType: "user",
      authorId: "user-1",
      authorName: "Ada Kim",
      body: `Root ${i}`,
      hasReplies: true,
      replyCount: 1,
      createdAt: `2026-12-04T09:0${String(i)}:00Z`,
      updatedAt: `2026-12-04T09:0${String(i)}:00Z`,
    }));

    const requested: string[] = [];
    let abortedSiblings = 0;

    server.use(
      http.get("*/api/v1/issues/PLAT-98/comments", () =>
        HttpResponse.json({ items: roots, nextCursor: null }),
      ),
      http.get("*/api/v1/issues/PLAT-98/comments/root-00/replies", () => {
        requested.push("root-00");

        return HttpResponse.json(
          { message: "Replies unavailable" },
          { status: 500 },
        );
      }),
      http.get(
        "*/api/v1/issues/PLAT-98/comments/:root/replies",
        async ({ params, request }) => {
          requested.push(String(params["root"]));

          const gate = Promise.withResolvers<never>();

          request.signal.addEventListener(
            "abort",
            () => {
              abortedSiblings += 1;
              gate.reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );

          return await gate.promise;
        },
      ),
    );

    const services = createTestServices();

    await signInAs(services, "admin");

    await expect(fetchThreads(services.api, "PLAT-98")).rejects.toThrow(
      /The request failed/u,
    );
    expect(abortedSiblings).toBeGreaterThan(0);
    expect(requested.length).toBeLessThanOrEqual(MAX_THREAD_REPLY_CONCURRENCY);
  });

  it("asks once for an issue whose replies all come with their roots", async () => {
    const services = createTestServices();
    await signInAs(services, "admin");
    const asked: string[] = [];

    server.use(
      http.get("*/api/v1/issues/PLAT-99/comments", ({ request }) => {
        asked.push(new URL(request.url).search);

        return HttpResponse.json({
          items: Array.from({ length: 10 }, (_, index) =>
            rootWith(index, null),
          ),
          nextCursor: null,
        });
      }),
      http.get("*/api/v1/issues/PLAT-99/comments/:root/replies", () => {
        asked.push("replies");

        return replyPage("reply-2");
      }),
    );

    const { items: threads } = await fetchThreads(services.api, "PLAT-99");

    expect(asked).toStrictEqual(["?limit=200&replies=10"]);
    expect(threads).toHaveLength(10);
    expect(threads[0]).toStrictEqual({
      root: {
        id: "root-0",
        parentCommentId: null,
        hasReplies: true,
        createdAt: "2026-11-20",
      },
      replies: [{ id: "root-0-reply", parentCommentId: "root-0" }],
      nextReplyCursor: null,
    });
  });

  it("reads the rest of a long thread from where its first replies end", async () => {
    const services = createTestServices();
    await signInAs(services, "admin");
    const cursors: (string | null)[] = [];

    server.use(
      http.get("*/api/v1/issues/PLAT-99/comments", () =>
        HttpResponse.json({
          items: [rootWith(0, "reply-2"), rootWith(1, null)],
          nextCursor: null,
        }),
      ),
      http.get(
        "*/api/v1/issues/PLAT-99/comments/root-0/replies",
        ({ request }) => {
          const cursor = new URL(request.url).searchParams.get("cursor");
          cursors.push(cursor);

          return replyPage(cursor);
        },
      ),
    );

    const { items: threads } = await fetchThreads(services.api, "PLAT-99");

    expect(cursors).toStrictEqual(["reply-2"]);
    expect(
      threads.map(({ replies }) => replies.map((reply) => reply.id)),
    ).toStrictEqual([["root-0-reply", "reply-2"], ["root-1-reply"]]);
  });

  it("pages archived roots and reads each reply page with its own cursor", async () => {
    const services = createTestServices();
    await signInAs(services, "admin");
    const queries: (string | null)[][] = [];
    const replies: (string | null)[] = [];

    server.use(
      http.get("*/api/v1/issues/PLAT-99/comments", ({ request }) => {
        const query = new URL(request.url).searchParams;
        const cursor = query.get("cursor");
        queries.push([query.get("archived"), cursor]);

        return rootPage(cursor);
      }),
      http.get(
        "*/api/v1/issues/PLAT-99/comments/first/replies",
        ({ request }) => {
          const cursor = new URL(request.url).searchParams.get("cursor");
          replies.push(cursor);

          return replyPage(cursor);
        },
      ),
    );

    const { items: threads } = await fetchThreads(
      services.api,
      "PLAT-99",
      true,
    );

    expect(queries).toStrictEqual([
      ["true", null],
      ["true", "second"],
    ]);
    expect(replies).toStrictEqual([null, "reply-2"]);
    expect(threads.map(({ root }) => root.id)).toStrictEqual([
      "first",
      "second",
    ]);
    expect(threads[0]?.replies.map((reply) => reply.id)).toStrictEqual([
      "reply-1",
      "reply-2",
    ]);
  });
});

/** A root that comes with its first reply, and a cursor when it has more. */
function rootWith(index: number, nextCursor: string | null) {
  const id = `root-${String(index)}`;

  return {
    id,
    parentCommentId: null,
    hasReplies: true,
    createdAt: `2026-11-${String(20 + index)}`,
    replies: {
      items: [{ id: `${id}-reply`, parentCommentId: id }],
      nextCursor,
    },
  };
}

function rootPage(cursor: string | null) {
  return HttpResponse.json({
    items: [
      {
        id: cursor ?? "first",
        parentCommentId: null,
        hasReplies: cursor === null,
        createdAt: cursor === null ? "2026-11-28" : "2026-11-29",
      },
    ],
    nextCursor: cursor === null ? "second" : null,
  });
}

function replyPage(cursor: string | null) {
  return HttpResponse.json({
    items: [{ id: cursor ?? "reply-1", parentCommentId: "first" }],
    nextCursor: cursor === null ? "reply-2" : null,
  });
}

function childrenPage(query: URLSearchParams) {
  return HttpResponse.json(
    query.has("cursor")
      ? { items: [{ identifier: "PLAT-2" }], nextCursor: null }
      : { items: [{ identifier: "PLAT-31" }], nextCursor: "next" },
  );
}

describe("fetchChildren", () => {
  it("requests manual sibling order on every page and preserves the server order", async () => {
    const queries: URLSearchParams[] = [];

    server.use(
      http.get("*/api/v1/issues", ({ request }) => {
        const query = new URL(request.url).searchParams;

        queries.push(query);

        return childrenPage(query);
      }),
    );

    const services = createTestServices();

    await signInAs(services, "admin");
    const rows = await fetchChildren(services.api, "PLAT-1");

    expect(rows.map((row) => row.identifier)).toStrictEqual([
      "PLAT-31",
      "PLAT-2",
    ]);
    expect(
      queries.map((query) => [
        query.get("parent"),
        query.get("order"),
        query.get("cursor"),
      ]),
    ).toStrictEqual([
      ["PLAT-1", "manual", null],
      ["PLAT-1", "manual", "next"],
    ]);
  });
});
