import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Option, Tracer } from "effect";
import {
  documentsStack,
  type Caller,
  type DocumentsStack,
  type Versioned,
} from "./documents-stack";
import { testDatabase } from "./entra-stack";

type Issue = Versioned & { identifier: string };
type Comment = Versioned & {
  body: string;
  mentions: { userId: string; displayName: string | null }[];
  media: { mediaId: string }[];
  resolvedBy: { userId: string } | null;
  archivedAt: string | null;
  deletedAt: string | null;
  replyCount: number;
  replies?: Page<Comment>;
};
/** What `discuss` gave a comment, as the API returns it. */
const shown = ({ id, mentions, media }: Comment) => ({
  id,
  userId: mentions[0]!.userId,
  mediaId: media[0]!.mediaId,
});
type Page<T> = { items: T[]; nextCursor: string | null };
type Shown = ReturnType<typeof shown>;

/** Whether a span belongs to an HTTP request, and not to a job that runs in the background. */
const ofRequest = (span: Tracer.AnySpan): boolean =>
  span._tag === "Span" &&
  (span.kind === "server" || (Option.isSome(span.parent) && ofRequest(span.parent.value)));

const uuid = (value: number) => `00000000-0000-4000-8000-${value.toString(16).padStart(12, "0")}`;
/** Enough people for twelve comments to name more than 500, each of them 50 of its own. */
const crowd = Array.from({ length: 600 }, (_, index) => uuid(index + 3e6));
const minutes = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`issue reads on ${engine}`, () => {
    let stack: DocumentsStack;
    let project: string;
    /** The spans of a request that a test measures; null keeps none. */
    let traced: Tracer.Span[] | null = null;
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        traced?.push(span);
        return span;
      },
    });
    let made = 0;

    const create = (title: string, input = {}) =>
      stack.post<Issue>(
        "/issues",
        { projectId: project, title, summary: `About ${title}`, ...input },
        stack.admin,
        201,
      );

    /** A time in one January. PostgreSQL also stores the microseconds, which must not count. */
    const time = (minute: number, micros = 0) => {
      const at = Date.UTC(2026, 0, 1, 0, minute);
      if (engine === "sqlite") return at;
      return `${new Date(at).toISOString().slice(0, -1)}${String(micros).padStart(3, "0")}Z`;
    };
    const insert = (table: string, rows: readonly Record<string, string | number | null>[]) => {
      const values = rows.map((row) =>
        Object.values(row).map((value) =>
          typeof value === "string" ? `'${value}'` : (value ?? "null"),
        ),
      );
      return stack.run(`insert into ${table} (${Object.keys(rows[0]!).join(", ")})
        values ${values.map((row) => `(${row.join(", ")})`).join(", ")}`);
    };

    /**
     * Stores a comment for each minute, with its activity, that names a person and shows a picture
     * of its own. IDs count up, so comments of the same minute keep the order given here. They are
     * stored newest first, with falling microseconds, so that no other order gives the same.
     */
    async function discuss({ id: issueId }: Issue, at: readonly number[], root?: string) {
      const people = [stack.lead, stack.owner, stack.contributor, stack.viewer];
      const scope = { organisation_id: stack.organisationId, issue_id: issueId };
      const by = stack.admin.id;
      const seeds = at.map((minute, index) => {
        const order = ++made;
        const comment: Shown = {
          id: uuid(order),
          userId: people[order % people.length]!.id,
          mediaId: uuid(order + 1e6),
        };
        const from = (order * 50) % crowd.length;
        const named = [comment.userId, ...crowd.slice(from, from + 50)];
        return { order, comment, named, at: time(minute, at.length - index) };
      });
      const stored = seeds.toReversed();
      await insert(
        "uploads",
        stored.map(({ comment, at: created_at }) => ({
          ...scope,
          id: comment.mediaId,
          uploaded_by_id: by,
          kind: "image",
          state: "ready",
          file_name: "shot.png",
          content_type: "image/png",
          size_bytes: 5,
          sha256: "a".repeat(64),
          created_at,
        })),
      );
      await insert(
        "issue_comments",
        stored.map(({ comment: { id, mediaId }, named, at: created_at }) => ({
          ...scope,
          id,
          parent_comment_id: root ?? null,
          author_id: by,
          body: `For ${named.map((userId) => `@[Someone](member:${userId})`).join(" ")}
            ![Shot](subspace-media:${mediaId})`,
          created_at,
          resolved_at: root ? null : created_at,
          resolved_by_id: root ? null : by,
        })),
      );
      await insert(
        "issue_activity",
        stored.map(({ order, comment, named }) => ({
          ...scope,
          id: uuid(order + 2e6),
          actor_id: by,
          kind: "comment.created",
          data: JSON.stringify({ commentId: comment.id, mentionUserIds: named }),
          created_at: time(order),
        })),
      );
      return seeds.map(({ comment }) => comment);
    }

    async function read<T>(path: string, by: Caller) {
      const spans: Tracer.Span[] = (traced = []);
      const body = await stack.call<T>(200, path, by).finally(() => (traced = null));
      const statements = spans.filter(ofRequest).flatMap((span) => {
        const text = span.attributes.get("db.query.text");
        return typeof text === "string" ? [text] : [];
      });
      // Without this, a count of nothing would pass.
      expect(statements.some((text) => text.includes('from "issues"'))).toBe(true);
      return { body, statements };
    }

    beforeAll(async () => {
      stack = await documentsStack(engine, tracer);
      const initiative = await stack.initiative("Reads");
      project = (await stack.project("READ", initiative.id)).id;
      const organisation_id = stack.organisationId;
      await insert(
        "users",
        crowd.map((id) => ({ id, organisation_id, subject: id, display_name: `Person ${id}` })),
      );
    }, 30_000);
    afterAll(() => stack?.close());

    test("a page of comments takes as many statements for twelve as for two", async () => {
      const issue = await create("Discussed");
      const roots = await discuss(issue, minutes(1, 12));
      const first = roots[0]!.id;
      // The second and the third are of the same minute, so a page of two ends inside the tie.
      const replies = await discuss(issue, [20, 21, ...minutes(21, 30)], first);
      const newest = [...roots, ...replies].toReversed();
      const path = `/issues/${issue.id}`;
      for (const [who, by] of Object.entries({ admin: stack.admin, viewer: stack.viewer })) {
        const counts: Record<string, number[]> = {};
        const page = async <T>(name: string, query: string) => {
          const { body, statements } = await read<Page<T>>(`${path}/${query}`, by);
          (counts[name] ??= []).push(statements.length);
          return body.items;
        };
        for (const limit of [2, 12]) {
          const plain = await page<Comment>("roots", `comments?limit=${limit}`);
          expect(plain.map(shown)).toEqual(roots.slice(0, limit));
          const named = plain.flatMap(({ mentions }) => mentions.slice(1));
          expect(new Set(named.map(({ displayName }) => displayName)).size).toBe(limit * 50);
          expect(plain.map(({ resolvedBy }) => resolvedBy?.userId)).toEqual(
            plain.map(() => stack.admin.id),
          );
          const threads = await page<Comment>("threads", `comments?limit=${limit}&replies=10`);
          expect(threads.flatMap((root) => root.replies!.items.map(shown))).toEqual(
            replies.slice(0, 10),
          );
          const thread = `comments/${first}/replies?limit=${limit}`;
          expect((await page<Comment>("replies", thread)).map(shown)).toEqual(
            replies.slice(0, limit),
          );
          const activity = `activity?kind=comment.created&limit=${limit}`;
          expect(
            (await page<{ comment: Comment }>("activity", activity)).map(({ comment }) =>
              shown(comment),
            ),
          ).toEqual(newest.slice(0, limit));
        }
        for (const [name, [few, many]] of Object.entries(counts))
          expect(many, `${name} for the ${who}`).toBe(few!);
      }
    }, 60_000);

    test("a page of roots holds each thread's first replies when asked", async () => {
      const issue = await create("Threads");
      const path = `/issues/${issue.id}/comments`;
      const roots = await discuss(issue, [1, 2, 3]);
      const [long, none, short] = roots.map(({ id }) => id) as [string, string, string];
      const longReplies = await discuss(issue, [4, 6, 6, 7, 8], long);
      // The last to be stored is an import, written before the second. It belongs on the first page.
      const imported = longReplies.pop()!;
      await stack.run(`update issue_comments set original_created_at = '${time(5)}'
        where id = '${imported.id}'`);
      // The third and the fourth are now of the same minute, so that page ends inside the tie.
      longReplies.splice(1, 0, imported);
      const shortReplies = await discuss(issue, [4, 5, 6], short);
      const plain = await read<Page<Comment>>(path, stack.viewer);
      expect(plain.body.items.map((root) => "replies" in root)).toEqual([false, false, false]);

      const asked = await read<Page<Comment>>(`${path}?replies=3`, stack.viewer);
      expect(asked.body.items).toMatchObject(plain.body.items);
      expect(asked.body.items.map(({ replies }) => replies!.items.map(shown))).toEqual([
        longReplies.slice(0, 3),
        [],
        shortReplies,
      ]);
      // The people and files of the replies come with those of the roots.
      expect(asked.statements.length).toBe(plain.statements.length + 1);

      const [first, second, third] = asked.body.items.map(({ replies }) => replies!);
      expect([second!.nextCursor, third!.nextCursor]).toEqual([null, null]);
      const thread = (id: string, query = "") =>
        stack.call<Page<Comment>>(200, `${path}/${id}/replies${query}`, stack.viewer);
      const rest = await thread(long, `?cursor=${encodeURIComponent(first!.nextCursor!)}`);
      expect(rest.items.map(shown)).toEqual(longReplies.slice(3));
      expect([...first!.items, ...rest.items]).toEqual((await thread(long)).items);
      expect(rest.nextCursor).toBeNull();
      expect((await thread(none)).items).toEqual([]);

      const [deleted] = third!.items;
      await stack.post(`${path}/${deleted!.id}/delete`, { version: deleted!.version });
      await stack.call(200, `${path}/${short}`, stack.admin, "PATCH", {
        archived: true,
        version: plain.body.items[2]!.version,
      });
      const archived = await stack.call<Page<Comment>>(
        200,
        `${path}?archived=true&replies=2`,
        stack.viewer,
      );
      expect(archived.items.map(({ id }) => id)).toEqual([short]);
      const { items: start, nextCursor } = archived.items[0]!.replies!;
      const last = await thread(short, `?cursor=${encodeURIComponent(nextCursor!)}`);
      expect(last.items).toHaveLength(1);
      expect([...start, ...last.items]).toEqual((await thread(short)).items);
      expect(start[0]).toMatchObject({
        id: deleted!.id,
        body: "",
        mentions: [],
        media: [],
        archivedAt: expect.any(String),
        deletedAt: expect.any(String),
      });
      // The archived thread no longer counts.
      expect(await stack.call(200, `/issues/${issue.id}`, stack.viewer)).toMatchObject({
        commentCount: 2 + longReplies.length,
      });
      for (const refused of ["0", "11"])
        await stack.call(400, `${path}?replies=${refused}`, stack.viewer);
    }, 60_000);

    test("the first replies are read without the comments of other issues", async () => {
      const issue = await create("Long thread");
      const [root] = await discuss(issue, [1]);
      const replies = await discuss(issue, minutes(2, 61), root!.id);
      const { body, statements } = await read<Page<Comment>>(
        `/issues/${issue.id}/comments?replies=10`,
        stack.viewer,
      );
      expect(body.items[0]!.replies!.items.map(shown)).toEqual(replies.slice(0, 10));

      const statement = statements.find((text) => text.includes("row_number()"))!;
      const explained = async (explain: string, reads: RegExp) =>
        (await stack.run(`${explain} ${statement}`))
          .map((row) => String(row.detail ?? row["QUERY PLAN"]))
          .join("\n")
          .match(reads);
      let reads: string[] | null;
      if (engine === "sqlite")
        reads = await explained("explain query plan", /^(SCAN|SEARCH) issue_comments\b.*$/gm);
      else {
        // The tiny fixture makes scans look cheap. Check that the index can serve both reads.
        await stack.run("analyze issue_comments");
        await stack.run("set enable_seqscan = off");
        reads = await explained(
          "explain (generic_plan)",
          /(using|Index Scan on) issue_comments_.*\n.*/g,
        );
      }
      const ofThisIssue = expect.stringMatching(/issue_id ?= ?[$?]/);
      expect(reads).toEqual([ofThisIssue, ofThisIssue]);
    }, 60_000);

    test("one issue is read without asking for the same thing twice", async () => {
      const parent = await create("Parent", { type: "tracker" });
      const copied = await create("Copied");
      const main = await create("Main", {
        parentId: parent.id,
        relations: { duplicateOf: copied.id },
      });
      await create("Child", { parentId: main.id });
      await create("Blocker", { relations: { blocks: [main.id] } });
      await discuss(main, [1, 2]);
      const items = [{ text: "One" }, { text: "Two" }];
      await stack.post(`/issues/${main.id}/todos`, { items }, stack.admin, 201);
      await stack.put(`/issues/${main.id}/subscription`, { subscribed: true }, stack.viewer);

      // PostgreSQL also sets the isolation level of its snapshot. A scoped member's grants, and
      // what the latest activity may name to them, take the other five.
      const own = engine === "postgres" ? 1 : 0;
      for (const [by, most] of [
        [stack.admin, 14 + own],
        [stack.viewer, 19 + own],
      ] as const) {
        const { body, statements } = await read(`/issues/${main.identifier}`, by);
        expect(body).toMatchObject({
          id: main.id,
          parent: { id: parent.id },
          duplicateOf: { id: copied.id },
          children: { items: [{ title: "Child" }] },
          commentCount: 2,
          todoCounts: { total: 2, done: 0 },
          blocked: true,
          subscription: { subscribed: true, explicitChoice: by === stack.viewer },
        });
        expect(statements.length).toBeLessThanOrEqual(most);
      }
    }, 60_000);

    test("the approval check uses the labels of the issue it is read with", async () => {
      const label = await stack.post<Versioned>(
        "/labels",
        { name: "Frontend", color: "#336699" },
        stack.admin,
        201,
      );
      const issue = await create("Screen", { labelIds: [label.id] });
      const design = { title: "Screen design", type: "design", content: "No screenshot." };
      await stack.post(`/issues/${issue.id}/documents`, design, stack.admin, 201);
      await stack.run(`update projects set require_frontend_design_approval = true,
        required_human_approval_types = '["design"]' where id = '${project}'`);
      const { body, statements } = await read(`/issues/${issue.id}`, stack.admin);
      expect(body).toMatchObject({
        humanApproval: {
          items: [{ title: design.title, status: "missing" }],
          frontendDesignRequired: true,
          allMet: false,
        },
      });
      expect(statements.filter((text) => text.includes('"issue_labels"'))).toHaveLength(1);
    }, 60_000);
  });
}
