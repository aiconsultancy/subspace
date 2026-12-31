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
  });
}
