import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { updateEvents } from "./decision-collaboration-fixture";
import {
  documentsStack,
  type Caller,
  type Doc,
  type DocumentsStack,
  type Named,
  type Page,
  type Place,
  type Problem,
  type Saved,
  type Versioned,
} from "./documents-stack";
import { testDatabase } from "./entra-stack";

type Send = readonly [method: string, path: string, body?: unknown];
type Passage = { revisionNumber: number; quote: string; before: string; after: string };
type Comment = Versioned & {
  documentId: string;
  parentCommentId: string | null;
  body: string;
  passage: Passage | null;
  replyCount: number;
  resolved: boolean;
  deletedAt: string | null;
};
type CommentReceipt = Omit<Comment, "body" | "passage" | "replyCount">;
type Notice = {
  id: string;
  type: string;
  title: string;
  body: string;
  documentId: string | null;
  commentId: string | null;
  actorUserId: string;
  isRead: boolean;
};
type Followed = Doc & { subscription: { subscribed: boolean; explicitChoice: boolean } };

const uuid = expect.stringMatching(/^[0-9a-f-]{36}$/);
const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
const missingComment = [404, "Comment not found."] as const;
const missingDocument = [404, "Document not found."] as const;
const mention = ({ id }: Caller, name = "you") => `@[${name}](member:${id})`;
const bodies = (page: Page<Comment>) => page.items.map(({ body }) => body);

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`document comments on ${engine}`, () => {
    let stack: DocumentsStack;
    let atlas: Place;
    let nav: Place;
    let hidden: Place;
    let keys = 0;

    const newProject = async (initiativeId: string, leadId?: string): Promise<Place> => {
      const { id, name } = await stack.project(`C${++keys}`, initiativeId, leadId);
      return { kind: "project", id, name };
    };
    const comments = (doc: Named | Doc) => `/documents/${doc.id}/comments`;
    /** Adds a comment a moment after the last change, as one millisecond has no order of its own. */
    const add = async (doc: Doc, body: string, by: Caller, fields: object = {}) => {
      await Bun.sleep(2);
      return stack.post<Comment>(comments(doc), { body, ...fields }, by, 201);
    };
    const save = async (doc: Doc, content: string, by: Caller, title = doc.title) => {
      await Bun.sleep(2);
      const { version } = await stack.call<Doc>(200, `/documents/${doc.id}`);
      return stack.put(`/documents/${doc.id}`, { title, content, version }, by);
    };
    const refuse = async (
      by: Caller,
      [method, path, body]: Send,
      [status, detail]: readonly [number, string],
      currentVersion: number | null = null,
    ) => {
      const problem = await stack.call<Problem>(status, path, by, method, body);
      expect([problem.detail, problem.currentVersion ?? null], `${method} ${path}`).toEqual([
        detail,
        currentVersion,
      ]);
    };
    /** What each person's inbox has about the document, oldest first. */
    const heard = async (doc: Doc, by: Caller) =>
      (await stack.call<Page<Notice>>(200, "/notifications?limit=100", by)).items
        .filter(({ documentId }) => documentId === doc.id)
        .toReversed();
    const follow = (doc: Doc, by: Caller, subscribed = true) =>
      stack.put<object>(`/documents/${doc.id}/subscription`, { subscribed }, by);
    const setArchived = async ({ kind, id }: Place, archived: boolean) => {
      const { version } = await stack.call<Versioned>(200, `/${kind}s/${id}`);
      await stack.post(`/${kind}s/${id}/${archived ? "archive" : "unarchive"}`, { version });
    };

    beforeAll(async () => {
      stack = await documentsStack(engine);
      const { id, name } = await stack.initiative("Atlas");
      atlas = { kind: "initiative", id, name };
      nav = await newProject(id);
      const secret = await stack.post<Versioned>(
        "/initiatives",
        { name: "Hidden", ownerId: stack.admin.id },
        stack.admin,
        201,
      );
      hidden = await newProject(secret.id, stack.admin.id);
    }, 30_000);
    afterAll(() => stack?.close());

    test("carries a thread from its first comment to its deletion", async () => {
      const { contributor, lead, viewer } = stack;
      const doc = await stack.create(nav, "Thread");
      const root = await add(doc, "  Is this current? ", contributor);
      const author = { userId: contributor.id, kind: "human" };
      expect(root).toEqual({
        id: uuid,
        documentId: doc.id,
        parentCommentId: null,
        passage: null,
        body: "Is this current?",
        version: 1,
        actualAuthor: expect.objectContaining(author),
        createdAt: time,
        editedAt: null,
        deletedAt: null,
        resolved: false,
        resolvedBy: null,
        resolvedAt: null,
        replyCount: 0,
        hasReplies: false,
        mentions: [],
      } as never);
      const path = `${comments(doc)}/${root.id}`;
      const reply = await add(doc, "It is.", lead, { parentCommentId: root.id });
      expect(reply).toMatchObject({ parentCommentId: root.id, replyCount: 0 });
      expect(await stack.call(200, `${path}/replies`, viewer)).toEqual({
        items: [reply],
        nextCursor: null,
      } as never);
      expect(await stack.call(200, comments(doc), viewer)).toEqual({
        items: [{ ...root, replyCount: 1, hasReplies: true }],
        nextCursor: null,
      } as never);

      const nested = { body: "Nested", parentCommentId: reply.id };
      await refuse(lead, ["POST", comments(doc), nested], [404, "Comment thread not found."]);
      await refuse(
        lead,
        ["GET", `${comments(doc)}/${reply.id}/replies`],
        [404, "Comment thread not found."],
      );
      await refuse(
        lead,
        ["PUT", `${comments(doc)}/${reply.id}/resolution`, { resolved: true }],
        [400, "Resolution applies to root threads."],
      );

      const edited = await stack.put<Comment>(path, { body: "Still so?", version: 1 }, contributor);
      expect(edited).toMatchObject({ body: "Still so?", version: 2, editedAt: time } as never);
      expect(await stack.put<Comment>(path, { body: "Still so?" }, contributor)).toEqual(edited);
      await refuse(
        lead,
        ["PUT", path, { body: "Mine now" }],
        [403, "You cannot change this comment."],
      );

      const resolved = await stack.put<Comment>(`${path}/resolution`, { resolved: true }, lead);
      expect(resolved).toMatchObject({
        resolved: true,
        resolvedBy: { userId: lead.id },
        resolvedAt: time,
        version: 3,
      } as never);
      expect(
        await stack.put<Comment>(`${path}/resolution`, { resolved: false, version: 3 }, lead),
      ).toMatchObject({ resolved: false, resolvedBy: null, resolvedAt: null, version: 4 } as never);

      const removed = await stack.post<Comment>(`${path}/delete`, { version: 4 }, lead);
      expect(removed).toMatchObject({
        body: "",
        deletedAt: time,
        version: 5,
        replyCount: 1,
      } as never);
      expect(await stack.post<Comment>(`${path}/delete`, {}, lead)).toEqual(removed);
      await refuse(
        contributor,
        ["PUT", path, { body: "Back" }],
        [409, "The comment has been deleted."],
      );
      await refuse(
        lead,
        ["POST", comments(doc), { body: "Late", parentCommentId: root.id }],
        [404, "Comment thread not found."],
      );
      expect(await stack.call(200, `${path}/replies`, viewer)).toMatchObject({
        items: [{ body: "It is." }],
      });
      const audited = await stack.run(
        `select action from audit_logs where entity_type = 'Document' and entity_id = '${doc.id}'`,
      );
      expect(audited.map(({ action }) => action).toSorted()).toEqual([
        "document.comment.created",
        "document.comment.created",
        "document.comment.deleted",
        "document.comment.edited",
        "document.comment.resolved",
        "document.comment.resolved",
      ]);
    });

    test("lists comments oldest first, a page at a time", async () => {
      const doc = await stack.create(nav, "Pages");
      for (const body of ["One", "Two", "Three"]) await add(doc, body, stack.lead);
      const first = await stack.call<Page<Comment>>(200, `${comments(doc)}?limit=2`);
      expect(bodies(first)).toEqual(["One", "Two"]);
      const next = `${comments(doc)}?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`;
      const second = await stack.call<Page<Comment>>(200, next);
      expect([bodies(second), second.nextCursor]).toEqual([["Three"], null]);

      const other = await stack.create(nav, "Other pages");
      const moved = next.replace(doc.id, other.id);
      expect((await stack.send(moved, stack.admin, "GET")).status).toBe(400);
    });

    test("lets one of two edits from the same version win", async () => {
      const doc = await stack.create(nav, "Race");
      const { id } = await add(doc, "Start", stack.lead);
      const answers = await Promise.all(
        ["Left", "Right"].map((body) =>
          stack.send(`${comments(doc)}/${id}`, stack.lead, "PUT", { body, version: 1 }),
        ),
      );
      expect(answers.map(({ status }) => status).toSorted()).toEqual([200, 409]);
      const { body: lost } = answers.find(({ status }) => status === 409)!;
      expect(lost).toMatchObject({ detail: "The comment version is stale.", currentVersion: 2 });
      const { body: won } = answers.find(({ status }) => status === 200)!;
      expect(await stack.call(200, `${comments(doc)}/${id}`)).toEqual(won as never);
    });

    test("records the passage a comment is about, and keeps it when the text goes", async () => {
      const { contributor } = stack;
      const content = "# Route\r\n\r\nSail north. Then rest.\r\nSail south. Then rest.\r\n";
      const doc = await stack.create(nav, "Passages", content);
      const on = (passage: object) => add(doc, "Why?", contributor, { passage });
      const refused = (passage: object, detail: string) =>
        refuse(contributor, ["POST", comments(doc), { body: "Why?", passage }], [400, detail]);

      const comment = await on({ revisionNumber: 1, quote: "Then rest.", before: "south. " });
      expect(comment.passage).toEqual({
        revisionNumber: 1,
        quote: "Then rest.",
        before: "# Route\n\nSail north. Then rest.\nSail south. ",
        after: "\n",
      });
      expect((await on({ revisionNumber: 1, quote: "north. Then rest.\r\nSail" })).passage).toEqual(
        {
          revisionNumber: 1,
          quote: "north. Then rest.\nSail",
          before: "# Route\n\nSail ",
          after: " south. Then rest.\n",
        },
      );
      await refused(
        { revisionNumber: 1, quote: "Then rest." },
        "The passage appears more than once. Send more of the text around it.",
      );
      const absent = "The quoted passage is not in that revision.";
      await refused({ revisionNumber: 1, quote: "Sail west." }, absent);
      await refused({ revisionNumber: 1, quote: "Sail north.", after: " Never" }, absent);
      await refuse(
        contributor,
        ["POST", comments(doc), { body: "Why?", passage: { revisionNumber: 9, quote: "Sail" } }],
        [404, "Document revision not found."],
      );
      for (const quote of ["", " \n ", "x".repeat(10_001), "\ud83d"]) {
        const input = { body: "Why?", passage: { revisionNumber: 1, quote } };
        expect((await stack.send(comments(doc), contributor, "POST", input)).status).toBe(400);
      }
      await refuse(
        contributor,
        [
          "POST",
          comments(doc),
          {
            body: "So",
            parentCommentId: comment.id,
            passage: { revisionNumber: 1, quote: "Route" },
          },
        ],
        [400, "A reply cannot quote a passage."],
      );

      await save(doc, "Stay in harbour.", contributor);
      const path = `${comments(doc)}/${comment.id}`;
      expect(await stack.call(200, path)).toEqual(comment as never);
      expect(await stack.put<Comment>(path, { body: "Why rest?" }, contributor)).toMatchObject({
        passage: comment.passage,
      });
      await refused({ revisionNumber: 2, quote: "Sail north." }, absent);
      expect((await on({ revisionNumber: 1, quote: "Sail north." })).passage).toMatchObject({
        revisionNumber: 1,
      });
    });

    test("keeps whole characters in the text around a passage", async () => {
      const doc = await stack.create(
        nav,
        "Characters",
        `x${"🌊".repeat(300)}HERE${"🌊".repeat(300)}`,
      );
      const { passage } = await add(doc, "Look", stack.lead, {
        passage: { revisionNumber: 1, quote: "HERE" },
      });
      expect(passage).toMatchObject({ before: "🌊".repeat(200), after: "🌊".repeat(200) });
    });

    test("takes comments from the people who can comment on issues in that home", async () => {
      const { admin, contributor, lead, owner, viewer, waiting } = stack;
      for (const home of [nav, atlas]) {
        const doc = await stack.create(home, `Rights in ${home.name}`);
        const { id } = await add(doc, "Question", contributor);
        const path = `${comments(doc)}/${id}`;
        for (const by of [admin, contributor, lead, owner]) await add(doc, "Answer", by);
        const writes: Send[] = [
          ["POST", comments(doc), { body: "Mine" }],
          ["PUT", path, { body: "Mine" }],
          ["PUT", `${path}/resolution`, { resolved: true }],
          ["POST", `${path}/delete`, {}],
        ];
        for (const send of writes) {
          await refuse(viewer, send, [
            403,
            `Contributing to this ${home.kind} requires Contributor access.`,
          ]);
          await refuse(waiting, send, missingDocument);
        }
        for (const read of [comments(doc), path, `${path}/replies`]) {
          await stack.call(200, read, viewer);
          await refuse(waiting, ["GET", read], missingDocument);
        }
        await refuse(
          waiting,
          ["PUT", `/documents/${doc.id}/subscription`, { subscribed: true }],
          missingDocument,
        );
      }
    });

    test("answers 404 for a hidden document, an issue document and another document's comment", async () => {
      const { admin, contributor } = stack;
      const doc = await stack.create(nav, "Here");
      const secret = await stack.create(hidden, "Secret");
      const { id } = await add(secret, "Between us", admin);
      for (const read of [comments(secret), `${comments(secret)}/${id}`])
        await refuse(contributor, ["GET", read], missingDocument);
      const reply = { body: "Hello", parentCommentId: id };
      const strays: Send[] = [
        ["GET", `${comments(doc)}/${id}`],
        ["PUT", `${comments(doc)}/${id}`, { body: "Moved" }],
        ["PUT", `${comments(doc)}/${id}/resolution`, { resolved: true }],
        ["POST", `${comments(doc)}/${id}/delete`, {}],
      ];
      for (const send of strays)
        for (const by of [contributor, admin]) await refuse(by, send, missingComment);
      for (const send of [
        ["GET", `${comments(doc)}/${id}/replies`],
        ["POST", comments(doc), reply],
      ] as Send[])
        await refuse(admin, send, [404, "Comment thread not found."]);

      const issue = await stack.post<Versioned>(
        "/issues",
        { projectId: nav.id, title: "Plan", summary: "Has a document" },
        admin,
        201,
      );
      const attached = await stack.post<Doc>(
        `/issues/${issue.id}/documents`,
        { type: "general", title: "Attached", content: "Text" },
        admin,
        201,
      );
      await refuse(admin, ["GET", comments(attached)], missingDocument);
      await refuse(admin, ["POST", comments(attached), { body: "Hello" }], missingDocument);
    });

    test("keeps the comments of an archived document or home readable and closed", async () => {
      const { contributor, viewer } = stack;
      const { id } = await stack.initiative("Harbour");
      const place = await newProject(id);
      const doc = await stack.create(place, "Closing");
      const comment = await add(doc, "Before", contributor);
      const path = `${comments(doc)}/${comment.id}`;
      const closed = async (detail: string) => {
        expect(bodies(await stack.call(200, comments(doc), viewer))).toEqual(["Before"]);
        for (const send of [
          ["POST", comments(doc), { body: "After" }],
          ["PUT", path, { body: "After" }],
          ["PUT", `${path}/resolution`, { resolved: true }],
          ["POST", `${path}/delete`, {}],
        ] as Send[])
          await refuse(contributor, send, [409, detail]);
        await follow(doc, viewer);
      };
      await stack.post(`/documents/${doc.id}/archive`);
      await closed("Unarchive the document before editing.");
      await stack.post(`/documents/${doc.id}/unarchive`);
      await setArchived(place, true);
      await closed("Unarchive the project before changing documents.");
      await setArchived(place, false);
      expect(await stack.put<Comment>(path, { body: "After" }, contributor)).toMatchObject({
        body: "After",
      });
    });

    test("follows a document for its author, editors and commenters until they choose", async () => {
      const { admin, contributor, lead, owner, viewer } = stack;
      const doc = await stack.create(nav, "Followed");
      const state = async (by: Caller) =>
        (await stack.call<Followed>(200, `/documents/${doc.id}`, by)).subscription;
      const automatic = { subscribed: true, explicitChoice: false };
      const nothing = { subscribed: false, explicitChoice: false };
      const never = { subscribed: false, explicitChoice: true };
      expect([await state(admin), await state(lead), await state(viewer)]).toEqual([
        automatic,
        nothing,
        nothing,
      ]);
      const saved = await save(doc, "Second edition.", lead);
      expect((saved.document as Followed).subscription).toEqual(automatic);
      await add(doc, "Good", contributor);
      expect(await state(contributor)).toEqual(automatic);

      expect(await follow(doc, viewer)).toEqual({
        documentId: doc.id,
        subscribed: true,
        explicitChoice: true,
      });
      await follow(doc, owner, false);
      await follow(doc, lead, false);
      await save(doc, "Third edition.", owner);
      await add(doc, "Indeed", owner);
      await add(doc, "Quite", lead);
      expect([await state(owner), await state(lead)]).toEqual([never, never]);
    });

    test("tells the followers about comments, replies, mentions and new revisions", async () => {
      const { admin, contributor, lead, owner, viewer } = stack;
      const doc = await stack.create(nav, "News");
      await follow(doc, viewer);
      await follow(doc, lead, false);
      const root = await add(doc, "First", contributor);
      const reply = await add(doc, `Ask ${mention(owner)} and ${mention(viewer)}`, admin, {
        parentCommentId: root.id,
      });
      await save(doc, "Second edition.", contributor, "Latest news");

      const about = { documentId: doc.id, issueId: null, decisionId: null, isRead: false };
      const target = `/api/v1/documents/${doc.id}`;
      const onComment = (type: string, by: Caller, { id }: Comment, body: string) => ({
        ...about,
        type,
        title: "News",
        body,
        actorUserId: by.id,
        commentId: id,
        actionUrl: `${target}/comments/${id}`,
        relatedEntityType: "DocumentComment",
        relatedEntityId: id,
      });
      const newRevision = {
        ...about,
        type: "documentRevisionAdded",
        title: "Latest news",
        body: "Cy saved a new version of a document you follow.",
        actorUserId: contributor.id,
        commentId: null,
        actionUrl: target,
        relatedEntityType: "Document",
        relatedEntityId: doc.id,
      };
      const firstComment = onComment(
        "documentCommentAdded",
        contributor,
        root,
        "Cy commented on a document you follow.",
      );
      const named = onComment("mentioned", admin, reply, "Ada mentioned you.");
      const replied = onComment(
        "documentCommentAdded",
        admin,
        reply,
        "Ada commented on a document you follow.",
      );
      expect(await heard(doc, admin)).toMatchObject([firstComment, newRevision] as never);
      expect(await heard(doc, viewer)).toMatchObject([firstComment, named, newRevision] as never);
      expect(await heard(doc, contributor)).toMatchObject([replied] as never);
      expect(await heard(doc, owner)).toMatchObject([named] as never);
      expect(await heard(doc, lead)).toEqual([]);

      // An edit tells only the people it newly mentions.
      const path = `${comments(doc)}/${reply.id}`;
      const body = `Ask ${mention(viewer)} and ${mention(lead)}`;
      await stack.put<Comment>(path, { body }, admin);
      expect((await heard(doc, lead)).map(({ type, commentId }) => [type, commentId])).toEqual([
        ["mentioned", reply.id],
      ]);
      expect(await heard(doc, viewer)).toHaveLength(3);
      expect(await heard(doc, contributor)).toHaveLength(1);
    });

    test("sends nothing for a save that changes nothing, a type, an archive or a resolution", async () => {
      const { admin, contributor, viewer } = stack;
      const doc = await stack.create(nav, "Quiet", "Same");
      await follow(doc, viewer);
      const same = await stack.put(
        `/documents/${doc.id}`,
        { title: "Quiet", content: "Same", version: 1 },
        contributor,
      );
      expect(same.outcome).toBe("unchanged");
      const path = `/documents/${doc.id}`;
      expect((await stack.call<Followed>(200, path, contributor)).subscription.subscribed).toBe(
        false,
      );
      await stack.post(`${path}/archive`);
      await stack.post(`${path}/unarchive`);
      const { id } = await add(doc, "Hm", contributor);
      await stack.put(`${comments(doc)}/${id}/resolution`, { resolved: true }, contributor);
      await stack.post(`${comments(doc)}/${id}/delete`, {}, contributor);
      for (const by of [admin, viewer])
        expect(await heard(doc, by)).toMatchObject([{ type: "documentCommentAdded" }]);
    });

    test("puts document notifications through the inbox's own routes", async () => {
      const { admin, contributor, viewer } = stack;
      const count = async (type: string) =>
        (
          await stack.call<Page<Notice>>(
            200,
            `/notifications?types=${type}&unreadOnly=true`,
            viewer,
          )
        ).items.length;
      await stack.post("/notifications/read-all", {}, viewer);
      const doc = await stack.create(nav, "Inbox");
      await follow(doc, viewer);
      await add(doc, "One", contributor);
      await save(doc, "Two", admin);
      expect([await count("documentCommentAdded"), await count("documentRevisionAdded")]).toEqual([
        1, 1,
      ]);
      const counts = await stack.call<{ total: number }>(
        200,
        "/notifications/unread-counts",
        viewer,
      );
      expect(counts).toEqual({
        total: 2,
        groups: expect.arrayContaining([
          { type: "documentCommentAdded", from: "people", count: 1 },
          { type: "documentRevisionAdded", from: "people", count: 1 },
        ]),
      } as never);
      const [comment, revision] = await heard(doc, viewer);
      await stack.post(`/notifications/${comment!.id}/read`, undefined, viewer);
      expect(await count("documentCommentAdded")).toBe(0);
      await stack.post(`/notifications/${comment!.id}/unread`, undefined, viewer);
      expect(await count("documentCommentAdded")).toBe(1);
      await stack.post("/notifications/read-all", { types: ["documentRevisionAdded"] }, viewer);
      expect((await heard(doc, viewer)).map(({ isRead }) => isRead)).toEqual([false, true]);
      await refuse(
        contributor,
        ["POST", `/notifications/${revision!.id}/read`],
        [404, "Notification not found."],
      );
    });

    test("hides a document's notifications from someone who lost it", async () => {
      const { admin, contributor, viewer } = stack;
      const doc = await stack.create(nav, "Moving");
      await add(doc, "Watching", contributor);
      await follow(doc, viewer);
      await add(doc, "While you could read it", admin);
      const [notice] = await heard(doc, viewer);
      expect(notice).toMatchObject({ type: "documentCommentAdded" });

      const { version } = await stack.call<Doc>(200, `/documents/${doc.id}`);
      const home = { kind: "project", projectId: hidden.id };
      await stack.put(`/documents/${doc.id}/home`, { home, version });
      await add(doc, `After it moved, ${mention(viewer)}`, admin);
      await save(doc, "Private now.", admin);
      for (const by of [viewer, contributor]) expect(await heard(doc, by)).toEqual([]);
      await refuse(
        viewer,
        ["POST", `/notifications/${notice!.id}/read`],
        [404, "Notification not found."],
      );
      await refuse(viewer, ["GET", comments(doc)], missingDocument);
      const unread = await stack.call(200, "/notifications?unreadOnly=true&limit=100", viewer);
      expect(JSON.stringify(unread)).not.toContain(doc.id);
    });

    test("lets a fleet agent take part where it has access", async () => {
      const { admin } = stack;
      const agent = await stack.captain("comments");
      const doc = await stack.create(atlas, "For the agent");
      const root = await add(doc, "Please check", admin);
      await refuse(agent, ["GET", comments(doc)], missingDocument);
      await stack.grant("initiatives", atlas.id, agent, "contributor");
      const reply = await add(doc, "Checked", agent, { parentCommentId: root.id });
      expect(reply).toMatchObject({ actualAuthor: { userId: agent.id, kind: "agent" } } as never);
      expect(await heard(doc, admin)).toMatchObject([
        { type: "documentCommentAdded", actorKind: "agent" },
      ] as never);
      await stack.put(`${comments(doc)}/${root.id}/resolution`, { resolved: true }, agent);
      await refuse(
        agent,
        ["POST", `${comments(doc)}/${root.id}/delete`, {}],
        [403, "You cannot change this comment."],
      );
      await stack.post(`${comments(doc)}/${reply.id}/delete`, {}, agent);
    });

    test("tells the open clients of everyone who can read the document", async () => {
      const { admin, contributor, viewer } = stack;
      const doc = await stack.create(atlas, "Live");
      const secret = await stack.create(hidden, "Unseen");
      const streams = await Promise.all(
        [viewer, admin].map(async (by) => updateEvents(await stack.updates(nav.id, by))),
      );
      const [reader, administrator] = streams as [(typeof streams)[0], (typeof streams)[0]];
      try {
        for (const stream of streams)
          expect(await stream.next()).toEqual({ event: "ready", data: null });
        const change = (documentId: string, commentId: string | null, action: string) => ({
          event: "documentChanged",
          data: { documentId, commentId, action, actorType: "human" },
        });
        const unseen = await add(secret, "Between us", admin);
        const { id } = await add(doc, "Look", contributor);
        const path = `${comments(doc)}/${id}`;
        await stack.put(path, { body: "Look here" }, contributor);
        await stack.put(`${path}/resolution`, { resolved: true }, contributor);
        await stack.post(`${path}/delete`, {}, contributor);
        await save(doc, "Second edition.", contributor);
        const visible = ["created", "edited", "resolved", "deleted"].map((action) =>
          change(doc.id, id, `comment.${action}`),
        );
        visible.push(change(doc.id, null, "revision.created"));
        for (const expected of visible) expect(await reader.next()).toEqual(expected);
        for (const expected of [change(secret.id, unseen.id, "comment.created"), ...visible])
          expect(await administrator.next()).toEqual(expected);
      } finally {
        await Promise.all(streams.map((stream) => stream.close()));
      }
    });

    test("tells everyone in an organisation without initiative access", async () => {
      const { admin, waiting } = stack;
      const setMode = (mode: string) =>
        stack.run(`update organisations set initiative_access_mode = '${mode}'`);
      const doc = await stack.create(hidden, "Open to all");
      await setMode("organisation");
      try {
        const stream = updateEvents(await stack.updates(nav.id, waiting));
        try {
          expect(await stream.next()).toEqual({ event: "ready", data: null });
          const { id } = await add(doc, `Welcome, ${mention(waiting)}`, admin);
          expect(await stream.next()).toMatchObject({
            event: "documentChanged",
            data: { commentId: id },
          });
        } finally {
          await stream.close();
        }
        expect(await heard(doc, waiting)).toMatchObject([{ type: "mentioned" }]);
        await add(doc, "Thank you", waiting);
      } finally {
        await setMode("scoped");
      }
    });

    test("serves the same discussion over MCP", async () => {
      const { admin, contributor, tool, viewer } = stack;
      expect((await stack.call<{ features: string[] }>(200, "/me", viewer)).features).toContain(
        "documentComments",
      );
      const doc = await stack.create(nav, "By tool", "Sail north. Sail south.");
      const document = doc.id;
      const passage = { revisionNumber: 1, quote: "Sail south." };
      const root = await tool<CommentReceipt>(
        "subspace_create_document_comment",
        { document, body: "Why south?", passage },
        contributor,
      );
      const reply = await tool<{ id: string }>("subspace_create_document_comment", {
        document,
        body: "For the wind.",
        parentCommentId: root.id,
      });
      const receipt = { documentId: document, deletedAt: null, resolved: false };
      expect(root).toEqual({ ...receipt, id: root.id, parentCommentId: null, version: 1 });
      const list = (args: object) =>
        tool<Page<Comment>>("subspace_list_document_comments", { document, ...args }, viewer);
      expect(await list({})).toMatchObject({
        items: [
          {
            id: root.id,
            body: "Why south?",
            replyCount: 1,
            passage: { ...passage, before: "Sail north. " },
          },
        ],
      });
      expect(await list({ rootId: root.id })).toMatchObject({
        items: [{ id: reply.id, parentCommentId: root.id, body: "For the wind." }],
        nextCursor: null,
      });
      const comment = { document, commentId: reply.id };
      expect(
        await tool<CommentReceipt>("subspace_edit_document_comment", {
          ...comment,
          body: "For the tide.",
        }),
      ).toEqual({ ...receipt, id: reply.id, parentCommentId: root.id, version: 2 });
      expect(await list({ rootId: root.id })).toMatchObject({
        items: [{ id: reply.id, body: "For the tide.", version: 2 }],
      });
      expect(
        await tool<CommentReceipt>("subspace_set_document_comment_resolution", {
          document,
          rootId: root.id,
          resolved: true,
        }),
      ).toEqual({ ...receipt, id: root.id, parentCommentId: null, resolved: true, version: 2 });
      expect(
        await tool<CommentReceipt>("subspace_delete_document_comment", { ...comment, version: 2 }),
      ).toEqual({
        ...receipt,
        id: reply.id,
        parentCommentId: root.id,
        deletedAt: expect.any(String),
        version: 3,
      });
      expect(await list({ rootId: root.id })).toMatchObject({
        items: [{ id: reply.id, body: "" }],
      });
      await tool("subspace_create_document_comment", { document, body: "Hi" }, viewer, 403);
      await tool("subspace_edit_document_comment", { ...comment, body: "Hi" }, admin, 409);
    });

    test("publishing a draft follows the document and tells its followers once", async () => {
      const { contributor, viewer } = stack;
      const doc = await stack.create(nav, "Drafted", "One");
      await follow(doc, viewer);
      const path = `/projects/${nav.id}/document-drafts/project/${doc.id}`;
      const draft = await stack.put<{ draft: { token: string } }>(
        path,
        { baseRevision: 1, title: "Drafted", content: "Two" },
        contributor,
      );
      await stack.post(`${path}/publish`, { token: draft.draft.token }, contributor);
      expect(await heard(doc, viewer)).toMatchObject([{ type: "documentRevisionAdded" }]);
      const { subscription } = await stack.call<Followed>(200, `/documents/${doc.id}`, contributor);
      expect(subscription).toEqual({ subscribed: true, explicitChoice: false });

      const { items } = await stack.call<Page<{ id: string }>>(
        200,
        `/documents/${doc.id}/revisions`,
      );
      const { version } = await stack.call<Saved["document"]>(200, `/documents/${doc.id}`);
      await stack.post(`/documents/${doc.id}/revisions/${items.at(-1)!.id}/restore`, { version });
      expect(await heard(doc, viewer)).toHaveLength(2);
    });
  });
}
