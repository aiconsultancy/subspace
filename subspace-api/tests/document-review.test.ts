import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ReviewState } from "../src/core-documents/review";
import { documentsStack, type Doc, type DocumentsStack } from "./documents-stack";
import { testDatabase } from "./entra-stack";

type State = typeof ReviewState.Type;
const change = { version: 1, title: "Shipping", content: "Trial on Monday." };
const draft = { ...change, draftNumber: 0 };
const request = { draftNumber: 1 };
const approve = { ...request, decision: "approve" };
const managers = { version: 0, mode: "home-managers" };

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`document reviews on ${engine}`, () => {
    let stack: DocumentsStack;
    beforeAll(async () => {
      stack = await documentsStack(engine);
    });
    afterAll(async () => {
      await stack.close();
    });

    async function setup(key: string) {
      const initiative = await stack.initiative(key);
      const project = await stack.project(key, initiative.id);
      const policy = `/document-review-policies/project/${project.id}`;
      const home = { ...project, kind: "project" as const };
      return { home, initiative, policy };
    }

    test("only a manager can opt in, and new documents still publish immediately", async () => {
      const { home, policy } = await setup("OPT");
      const { call, put, post, lead, viewer, contributor, waiting } = stack;
      expect(await call(200, policy, contributor)).toEqual({
        version: 0,
        mode: "off",
        reviewerIds: [],
        canManage: false,
      });
      const direct = await stack.create(home, "First");
      expect(
        (await put(`/documents/${direct.id}`, change, contributor)).document.revisionNumber,
      ).toBe(2);
      await put(policy, managers, contributor, 403);
      await put(policy, managers, lead);
      await put(policy, managers, lead, 409);
      const doc = await stack.create(home, "Next");
      const path = `/documents/${doc.id}`;
      expect(doc.revisionNumber).toBe(1);
      await put(path, change, contributor, 409);
      const personal = `/projects/${home.id}/document-drafts/project/${doc.id}`;
      const saved = await put<{ draft: { token: string } }>(
        personal,
        {
          baseRevision: 1,
          title: "Personal notes",
          content: "Keep private",
        },
        lead,
      );
      await post(`${personal}/publish`, { token: saved.draft.token }, lead, 409);
      expect((await call<State>(200, `${path}/review-requests`, contributor)).draft).toBeNull();
      await post(`${path}/drafts`, draft, contributor);
      for (const by of [viewer, waiting]) {
        await call(404, `${path}/review-requests`, by);
        await post(`${path}/drafts`, draft, by, 404);
      }
      expect(await call(200, path, viewer)).toMatchObject({ title: "Next", revisionNumber: 1 });
      expect(await call(200, personal, lead)).toMatchObject({ draft: { content: "Keep private" } });
    });

    test("feedback stays on the reviewed text, and only the exact current request publishes once", async () => {
      const { home, policy } = await setup("PUB");
      const { call, put, post, lead, contributor, viewer } = stack;
      await put(policy, managers, lead);
      const doc = await stack.create(home, "Release");
      const path = `/documents/${doc.id}`;
      const drafts = `${path}/drafts`;
      const reviews = `${path}/review-requests`;
      const verdict = `${reviews}/verdicts`;
      expect(await post<State>(drafts, draft, contributor)).toMatchObject({
        draft: { number: 1, authorId: contributor.id, status: "draft", baseRevisionNumber: 1 },
      });
      expect(await call(200, path, contributor)).toMatchObject({
        subscription: { subscribed: true },
      });
      await post(drafts, draft, lead, 409);
      await post(reviews, request, contributor);
      await post(reviews, request, contributor, 409);
      await post(verdict, approve, contributor, 403);
      const feedback = {
        ...request,
        decision: "request-changes",
        feedback: "Move this to Friday.",
      };
      await post(verdict, { ...feedback, passage: { quote: "absent" } }, lead, 400);
      const passage = { quote: "Monday", before: "Trial on ", after: "." };
      await post(verdict, { ...feedback, passage }, lead);
      expect((await call<State>(200, reviews, contributor)).draft).toMatchObject({
        status: "changes-requested",
        feedback: feedback.feedback,
        reviewerId: lead.id,
        passage,
      });
      await post(verdict, approve, lead, 409);
      await post(drafts, { ...draft, ...request, content: "Trial on Friday." }, contributor);
      await post(reviews, { draftNumber: 2 }, contributor);
      const final = "Trial on Friday.\n\nBring a notebook.";
      await post(drafts, { ...draft, draftNumber: 2, content: final }, contributor);
      await post(verdict, { ...approve, draftNumber: 2 }, lead, 409);
      await post(verdict, { ...approve, draftNumber: 3 }, lead, 409);
      expect(await call(200, path, viewer)).toMatchObject({ revisionNumber: 1, title: "Release" });
      await post(reviews, { draftNumber: 3 }, contributor);
      expect((await call<State>(200, reviews, lead)).canReview).toBe(true);
      const decide = () => stack.send(verdict, lead, "POST", { ...approve, draftNumber: 3 });
      const responses = await Promise.all([decide(), decide()]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await call<State>(200, reviews, lead)).draft).toMatchObject({
        status: "approved",
        number: 3,
        publishedRevisionNumber: 2,
      });
      const published = await call<Doc>(200, path, viewer);
      expect(published).toMatchObject({ revisionNumber: 2, title: draft.title, content: final });
      expect(await call(200, `${path}/revisions/2`)).toMatchObject({
        savedBy: { userId: contributor.id },
      });
      const first = await call<{ id: string }>(200, `${path}/revisions/1`);
      await post(
        `${path}/revisions/${first.id}/restore`,
        { version: published.version },
        lead,
        409,
      );
      await post(
        drafts,
        { draftNumber: 3, version: published.version, restoreFromRevisionId: first.id },
        contributor,
      );
      await post(reviews, { draftNumber: 4 }, contributor);
      await post(verdict, { ...approve, draftNumber: 4 }, lead);
      expect(await call(200, `${path}/revisions/3`)).toMatchObject({
        title: "Release",
        restoredFromRevisionNumber: 1,
      });
    });

    test("a named reviewer needs current access and a current policy on the initiative", async () => {
      const initiative = await stack.initiative("Planning");
      const { put, call, post, owner, viewer, contributor, lead } = stack;
      const policy = `/document-review-policies/initiative/${initiative.id}`;
      const named = { version: 0, mode: "named", reviewerIds: [lead.id] };
      for (const reviewerIds of [[], [viewer.id], [lead.id, lead.id]]) {
        await put(policy, { ...named, reviewerIds }, owner, 400);
      }
      await put(policy, named, owner);
      const doc = await stack.create({ ...initiative, kind: "initiative" }, "First");
      const path = `/documents/${doc.id}`;
      const reviews = `${path}/review-requests`;
      const verdict = `${reviews}/verdicts`;
      await post(`${path}/drafts`, draft, contributor);
      await post(reviews, request, contributor);
      expect((await call<State>(200, reviews, lead)).canReview).toBe(true);
      await post(verdict, approve, owner, 403);
      await stack.grant("initiatives", initiative.id, lead, "viewer");
      await post(verdict, approve, lead, 404);
      await put(policy, { ...managers, version: 1 }, owner);
      await post(verdict, approve, owner, 409);
      expect((await call<State>(200, reviews, owner)).draft).toBeNull();
      await post(`${path}/drafts`, draft, owner);
      await post(reviews, { draftNumber: 2 }, owner);
      await post(verdict, { ...approve, draftNumber: 2 }, owner, 403);
      await put(policy, { mode: "off", version: 2 }, owner);
      expect((await put(path, change, contributor)).document.revisionNumber).toBe(2);
    });

    test("moving a parent away and back retires its children's review requests", async () => {
      const { home, initiative, policy } = await setup("PLN");
      const { admin, call, contributor, create, lead, owner, post, put } = stack;
      await put(policy, managers, lead);
      await put(`/document-review-policies/initiative/${initiative.id}`, managers, owner);
      const parent = await create(home, "Handbook");
      const { document } = await post(
        "/documents",
        { title: "Plan", parentId: parent.id },
        admin,
        201,
      );
      const path = `/documents/${document.id}`;
      const reviews = `${path}/review-requests`;
      await post(`${path}/drafts`, draft, contributor);
      await post(reviews, request, contributor);

      const move = `/documents/${parent.id}/home`;
      const check = async () => {
        expect((await call<State>(200, reviews, admin)).draft).toBeNull();
        await post(`${reviews}/verdicts`, approve, admin, 409);
      };
      await put(move, { home: { kind: "initiative", initiativeId: initiative.id }, version: 1 });
      await check();
      await put(move, { home: { kind: "project", projectId: home.id }, version: 2 });
      await check();

      const result = await post<State>(`${path}/drafts`, { ...draft, version: 3 }, contributor);
      expect(result.draft).toMatchObject({ number: 2, baseVersion: 3, status: "draft" });
    });
  });
}
