import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
  mentions: { userId: string }[];
  media: { mediaId: string }[];
  resolvedBy: { userId: string } | null;
  archivedAt: string | null;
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

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`issue reads on ${engine}`, () => {
    let stack: DocumentsStack;
    let project: string;

    const create = (title: string, input = {}) =>
      stack.post<Issue>(
        "/issues",
        { projectId: project, title, summary: `About ${title}`, ...input },
        stack.admin,
        201,
      );

    async function image(issueId: string) {
      const id = crypto.randomUUID();
      const now = engine === "sqlite" ? Date.now() : "now()";
      await stack.run(`insert into uploads (id, organisation_id, issue_id, uploaded_by_id, kind,
          state, file_name, content_type, size_bytes, sha256, created_at)
        values ('${id}', '${stack.organisationId}', '${issueId}', '${stack.admin.id}', 'image',
          'ready', 'shot.png', 'image/png', 5, '${"a".repeat(64)}', ${now})`);
      return id;
    }

    /** Posts comments that each name a person and show a picture of their own. */
    async function discuss({ id }: Issue, count: number, parentCommentId?: string) {
      const people = [stack.lead, stack.owner, stack.contributor, stack.viewer];
      const made: { id: string; userId: string; mediaId: string }[] = [];
      for (let index = 0; index < count; index++) {
        const userId = people[index % people.length]!.id;
        const mediaId = await image(id);
        const body = `For @[Someone](member:${userId}) ![Shot](subspace-media:${mediaId})`;
        const input = { body, parentCommentId };
        const comment = await stack.post<Versioned>(
          `/issues/${id}/comments`,
          input,
          stack.admin,
          201,
        );
        made.push({ id: comment.id, userId, mediaId });
      }
      return made;
    }

    async function read<T>(path: string, by: Caller) {
      stack.statements();
      const body = await stack.call<T>(200, path, by);
      return { body, statements: stack.statements() };
    }

    beforeAll(async () => {
      stack = await documentsStack(engine);
      const initiative = await stack.initiative("Reads");
      project = (await stack.project("READ", initiative.id)).id;
    }, 30_000);
    afterAll(() => stack?.close());

    test("a page of comments takes as many statements for twelve as for two", async () => {
      const counts: Record<string, number[]> = {};
      const count = (name: string, statements: readonly string[]) =>
        (counts[name] ??= []).push(statements.length);
      for (const size of [2, 12]) {
        const issue = await create(`Discussed ${size}`);
        const path = `/issues/${issue.id}/comments`;
        const roots = await discuss(issue, size);
        const first = roots[0]!.id;
        const replies = await discuss(issue, size, first);
        for (const { id } of roots) await stack.put(`${path}/${id}/resolution`, { resolved: true });
        for (const [who, by] of Object.entries({ admin: stack.admin, viewer: stack.viewer })) {
          const page = await read<Page<Comment>>(path, by);
          expect(page.body.items.map(shown)).toEqual(roots);
          expect(page.body.items.map(({ resolvedBy }) => resolvedBy?.userId)).toEqual(
            roots.map(() => stack.admin.id),
          );
          count(`roots for the ${who}`, page.statements);
          const thread = await read<Page<Comment>>(`${path}/${first}/replies`, by);
          expect(thread.body.items.map(shown)).toEqual(replies);
          count(`replies for the ${who}`, thread.statements);
          const activity = await read(`/issues/${issue.id}/activity`, by);
          count(`activity for the ${who}`, activity.statements);
        }
      }
      for (const [name, [few, many]] of Object.entries(counts)) expect(many, name).toBe(few!);
    }, 60_000);

    test("a page of roots holds each thread's first replies when asked", async () => {
      const issue = await create("Threads");
      const path = `/issues/${issue.id}/comments`;
      const roots = await discuss(issue, 3);
      const [long, none, short] = roots.map(({ id }) => id) as [string, string, string];
      const longReplies = await discuss(issue, 5, long);
      const shortReplies = await discuss(issue, 2, short);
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
      expect([...first!.items, ...rest.items]).toEqual((await thread(long)).items);
      expect(rest.nextCursor).toBeNull();
      expect((await thread(none)).items).toEqual([]);

      await stack.call(200, `${path}/${short}`, stack.admin, "PATCH", {
        archived: true,
        version: plain.body.items[2]!.version,
      });
      const archived = await stack.call<Page<Comment>>(
        200,
        `${path}?archived=true&replies=3`,
        stack.viewer,
      );
      expect(archived.items.map(({ replies }) => replies!.items)).toEqual([
        (await thread(short)).items,
      ]);
      expect(archived.items[0]!.replies!.items[0]!.archivedAt).not.toBeNull();
      for (const refused of ["0", "11"])
        await stack.call(400, `${path}?replies=${refused}`, stack.viewer);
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
      await discuss(main, 2);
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
      await stack.run(
        `update projects set require_frontend_design_approval = true where id = '${project}'`,
      );
      const { body, statements } = await read(`/issues/${issue.id}`, stack.admin);
      expect(body).toMatchObject({
        humanApproval: { items: [], frontendDesignRequired: true, allMet: false },
      });
      expect(statements.filter((text) => text.includes('"issue_labels"'))).toHaveLength(1);
    }, 60_000);
  });
}
