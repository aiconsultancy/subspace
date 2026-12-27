import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Named, Versioned } from "./documents-stack";
import { testDatabase } from "./entra-stack";
import {
  general,
  issueDocumentsStack,
  systemTypes,
  type Issue,
  type IssueDoc,
  type IssueDocumentsStack,
  type Listed,
  type SavedIssueDoc,
} from "./issue-documents-stack";

type Revision = { id: string; number: number };

const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
const uuid = expect.stringMatching(/^[0-9a-f-]{36}$/);
const ids = (page: { items: { id: string }[] }) => page.items.map(({ id }) => id);

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`issue documents on ${engine}`, () => {
    let stack: IssueDocumentsStack;
    let initiative: Named;
    let project: Named;
    let issue: Issue;
    let documents: string;

    const list = (query = "") => stack.call<Listed<IssueDoc>>(200, `${documents}${query}`);
    const read = (doc: IssueDoc) => stack.call<IssueDoc>(200, stack.path(doc));
    const refused = async (status: number, path: string, method?: string, body?: unknown) =>
      (await stack.refusal(status, path, method, body)).fields;
    const adminPerson = () => ({
      userId: stack.admin.id,
      displayName: "Ada",
      username: "ada",
      isFormerMember: false,
      kind: "human",
      agent: null,
    });

    beforeAll(async () => {
      stack = await issueDocumentsStack(engine);
      initiative = await stack.initiative("Atlas");
    }, 30_000);
    beforeEach(async () => {
      ({ project, issue } = await stack.issue(initiative));
      documents = stack.list(issue.id);
    });
    afterAll(() => stack?.close());

    test("creates a document and gives the same one to a list and a read", async () => {
      const { document, outcome } = await stack.post<SavedIssueDoc>(
        stack.list(issue.identifier),
        {
          title: "  Passage plan ",
          body: "One\r\nTwo\rThree",
          systemTypeId: systemTypes.spec[0].toUpperCase(),
          subtype: "Voyage",
          note: "First edition",
        },
        stack.admin,
        201,
      );
      const summary = {
        id: uuid,
        issueId: issue.id,
        reference: `${issue.identifier.split("-")[0]}-DOC-1`,
        title: "Passage plan",
        version: 1,
        systemTypeId: systemTypes.spec[0],
        systemTypeKey: "system:specification",
        systemTypeName: "Specification",
        customSubtypeId: null,
        customSubtypeKey: null,
        customSubtypeName: null,
        subtype: "Voyage",
        revisionId: uuid,
        revisionNumber: 1,
        lastSavedBy: adminPerson(),
        lastSavedAt: time,
        createdAt: time,
        archived: false,
      };
      expect(outcome).toBe("created");
      expect(document as object).toEqual({ ...summary, body: "One\nTwo\nThree", media: [] });
      expect(await read(document)).toEqual(document);
      expect((await list()) as object).toEqual({ items: [summary], nextCursor: null });
      expect(
        await stack.call<IssueDoc>(
          200,
          `${stack.list(issue.identifier)}/${document.id.toUpperCase()}`,
        ),
      ).toEqual(document);
      expect(await stack.call(200, `/documents/${document.reference}`)).toMatchObject({
        id: document.id,
        type: "spec",
        content: document.body,
        revision: 1,
      });
      expect(await stack.call(200, "/me")).toMatchObject({
        features: expect.arrayContaining(["issueDocuments"]),
      });
    });

    test("names the built-in types and an organisation's own", async () => {
      const type = await stack.post<Named>("/document-types", { name: "Log" }, stack.admin, 201);
      const custom = { customSubtypeId: type.id };
      for (const [systemTypeId, systemTypeKey, systemTypeName] of Object.values(systemTypes)) {
        const doc = await stack.add(issue, { systemTypeId, body: "" });
        expect(doc as object).toMatchObject({ systemTypeId, systemTypeKey, systemTypeName });
        expect(doc.body).toBe("");
        expect(ids(await list(`?systemTypeId=${systemTypeId}`))).toEqual([doc.id]);
        if (systemTypeId !== general) {
          const input = { title: "Log", body: "", systemTypeId, ...custom };
          expect(await refused(400, documents, "POST", input)).toEqual(["customSubtypeId"]);
        }
      }
      const log = await stack.add(issue, custom);
      const named = {
        systemTypeKey: "system:general",
        customSubtypeId: type.id,
        customSubtypeKey: `custom:${type.id}`,
        customSubtypeName: "Log",
      };
      expect(log as object).toMatchObject(named);
      expect(ids(await list(`?customSubtypeId=${type.id.toUpperCase()}`))).toEqual([log.id]);
      expect((await list(`?systemTypeId=${general}`)).items).toHaveLength(2);

      // A retired type stays on the documents that have it, and no other document can take it.
      await stack.put(`/document-types/${type.id}`, { version: 1, isActive: false });
      expect((await read(log)) as object).toMatchObject(named);
      const input = { title: "Log", body: "", systemTypeId: general };
      for (const customSubtypeId of [type.id, crypto.randomUUID()])
        expect(await refused(400, documents, "POST", { ...input, customSubtypeId })).toEqual([
          "customSubtypeId",
        ]);
    });

    test("saves text as a revision and leaves the same text alone", async () => {
      const first = await stack.add(issue, { note: "Draft" });
      const second = await stack.change(first, { body: "Two\r\nlines", note: "Reviewed" });
      expect(second).toMatchObject({
        outcome: "updated",
        document: { title: first.title, body: "Two\nlines", version: 2, revisionNumber: 2 },
      });
      const third = await stack.change(second.document, { title: "Final plan" });
      expect(third).toMatchObject({
        outcome: "updated",
        document: { title: "Final plan", body: "Two\nlines", version: 3, revisionNumber: 3 },
      });
      const before = await stack.call(200, `/issues/${issue.id}/activity`);
      for (const same of [
        { title: " Final plan " },
        { body: "Two\r\nlines", note: "Nothing new" },
        { title: "Final plan", body: "Two\nlines" },
      ])
        expect(await stack.change(third.document, same)).toEqual({
          document: third.document,
          outcome: "unchanged",
        });
      expect(await stack.call(200, `/issues/${issue.id}/activity`)).toEqual(before);

      const revisions = `${stack.path(first)}/revisions`;
      const newest = await stack.call<Listed<Revision>>(200, `${revisions}?limit=2`);
      expect(newest.items as object[]).toEqual([
        {
          id: third.document.revisionId,
          issueId: issue.id,
          documentId: first.id,
          number: 3,
          title: "Final plan",
          note: null,
          savedBy: adminPerson(),
          savedAt: third.document.lastSavedAt,
        },
        expect.objectContaining({ number: 2, note: "Reviewed" }),
      ]);
      const oldest = await stack.call<Listed<Revision>>(
        200,
        `${revisions}?limit=2&cursor=${newest.nextCursor}`,
      );
      expect(oldest).toMatchObject({ items: [{ number: 1, note: "Draft" }], nextCursor: null });
      expect(await stack.call(200, `${revisions}/${first.revisionId.toUpperCase()}`)).toEqual({
        ...oldest.items[0]!,
        body: "One",
        media: [],
        currentDocumentVersion: 3,
        currentRevisionId: third.document.revisionId,
        currentRevisionNumber: 3,
      });
      const other = await stack.add(issue);
      for (const missing of [other.revisionId, crypto.randomUUID()])
        expect(await stack.refusal(404, `${revisions}/${missing}`)).toMatchObject({
          detail: "Document revision not found.",
        });
    });

    test("treats text stored with other line endings as the same text", async () => {
      const doc = await stack.post<{ id: string }>(
        `/issues/${issue.id}/documents`,
        { type: "general", title: "Log", content: "One\r\nTwo" },
        stack.admin,
        201,
      );
      const stored = await stack.call<IssueDoc>(200, `${documents}/${doc.id}`);
      expect(stored.body).toBe("One\r\nTwo");
      expect(await stack.change(stored, { body: "One\nTwo" })).toEqual({
        document: stored,
        outcome: "unchanged",
      });
      // A new title makes a revision, which keeps the text as it was sent.
      expect(await stack.change(stored, { title: "Ledger", body: "One\nTwo" })).toMatchObject({
        outcome: "updated",
        document: { title: "Ledger", body: "One\nTwo", revisionNumber: 2 },
      });
    });

    test("archives and unarchives as a change of its own", async () => {
      const doc = await stack.add(issue);
      expect((await stack.change(doc, { archived: false })).outcome).toBe("unchanged");
      const archived = await stack.change(doc, { archived: true });
      expect(archived).toEqual({
        outcome: "updated",
        document: { ...doc, version: 2, archived: true },
      });
      expect(await stack.change(archived.document, { archived: true })).toEqual({
        document: archived.document,
        outcome: "unchanged",
      });
      expect((await list()).items).toEqual([]);
      expect(ids(await list("?includeArchived=true"))).toEqual([doc.id]);
      const path = stack.path(doc);
      const type = { systemTypeId: general, customSubtypeId: null };
      for (const change of [{ title: "Late" }, { title: doc.title }, type]) {
        expect(await stack.refusal(409, path, "PUT", { version: 2, ...change })).toMatchObject({
          detail: "Unarchive the document before editing.",
        });
        // An old version is the first thing to tell the client.
        expect(await stack.refusal(409, path, "PUT", { version: 1, ...change })).toEqual({
          detail: "The document version is stale.",
          fields: [],
          currentVersion: 2,
        });
      }
      expect(await stack.change(archived.document, { archived: false })).toMatchObject({
        outcome: "updated",
        document: { version: 3, revisionNumber: 1, archived: false },
      });
      const { items } = await stack.call<Listed<{ kind: string }>>(
        200,
        `/issues/${issue.id}/activity`,
      );
      const kinds = items.map(({ kind }) => kind).filter((kind) => kind.startsWith("document."));
      expect(kinds.sort()).toEqual([
        "document.archived",
        "document.created",
        "document.unarchived",
      ]);
    });

    test("keeps the type that a document was created with", async () => {
      const type = await stack.post<Named>("/document-types", { name: "Chart" }, stack.admin, 201);
      const doc = await stack.add(issue, { customSubtypeId: type.id });
      const path = stack.path(doc);
      const same = { systemTypeId: general.toUpperCase(), customSubtypeId: type.id.toUpperCase() };
      expect(await stack.change(doc, same)).toEqual({ document: doc, outcome: "unchanged" });
      for (const other of [
        { systemTypeId: general, customSubtypeId: null },
        { systemTypeId: systemTypes.design[0], customSubtypeId: null },
        { systemTypeId: crypto.randomUUID(), customSubtypeId: null },
        { customSubtypeId: type.id },
      ])
        expect(await refused(400, path, "PUT", { version: 1, ...other })).toEqual(["systemTypeId"]);
      expect(await refused(400, path, "PUT", { version: 1, systemTypeId: general })).toEqual([
        "customSubtypeId",
      ]);
      expect(await read(doc)).toEqual(doc);
    });

    test("names the field that a write gets wrong", async () => {
      const doc = await stack.add(issue);
      const path = stack.path(doc);
      const type = { systemTypeId: general, customSubtypeId: null };
      for (const [change, field] of [
        [{}, "version"],
        [{ note: "Alone" }, "version"],
        [{ archived: true, note: "With a note" }, "version"],
        [{ title: "Two", archived: true }, "version"],
        [{ body: "Two", ...type }, "version"],
        [{ archived: false, ...type }, "version"],
        [{ version: 0, title: "Two" }, "version"],
        [{ version: undefined, title: "Two" }, "version"],
        [{ title: null }, "title"],
        [{ title: "Two\nlines" }, "title"],
        [{ body: null }, "body"],
        [{ body: "x".repeat(200_001) }, "body"],
        [{ body: "Two", note: "x".repeat(2001) }, "note"],
        [{ archived: "yes" }, "archived"],
      ] as const)
        expect(await refused(400, path, "PUT", { version: 1, ...change })).toEqual([field]);
      expect(await refused(400, path, "PUT", { version: 1, title: "Two", colour: "red" })).toEqual(
        [],
      );
      expect(await read(doc)).toEqual(doc);

      const input = { title: "Plan", body: "", systemTypeId: general };
      for (const [change, field] of [
        [{ title: " " }, "title"],
        [{ body: undefined }, "body"],
        [{ systemTypeId: undefined }, "systemTypeId"],
        [{ systemTypeId: crypto.randomUUID() }, "systemTypeId"],
        [{ customSubtypeId: "log" }, "customSubtypeId"],
        [{ subtype: "" }, "subtype"],
      ] as const)
        expect(await refused(400, documents, "POST", { ...input, ...change })).toEqual([field]);
      expect(ids(await list())).toEqual([doc.id]);
      await refused(400, `${documents}/plan`);
    });

    test("finds documents by their current text and pages them, newest first", async () => {
      const made: IssueDoc[] = [];
      for (const [title, body] of [
        ["Über voyage %_", "Old landmark"],
        ["Guide", "Sets out the ÜBER VOYAGE %_ ahead."],
        ["Other", "über voyage"],
      ])
        made.push(await stack.add(issue, { title, body }));
      const [byTitle, byBody, other] = made as [IssueDoc, IssueDoc, IssueDoc];
      await stack.change(byTitle, { body: "New landmark" });
      const inOrder = (...docs: IssueDoc[]) =>
        docs
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
          .map(({ id }) => id);
      const search = async (q: string) =>
        ids(await list(`?${new URLSearchParams({ q, limit: "200" })}`));
      expect(await search("  über voyage %_ ")).toEqual(inOrder(byTitle, byBody));
      expect(await search("ÜBER VOYAGE")).toEqual(inOrder(...made));
      expect(await search("Old landmark")).toEqual([]);
      expect(await search(" ")).toEqual(inOrder(...made));

      const pages: string[] = [];
      let cursor = "";
      for (let page = 0; page < made.length; page++) {
        const found = await list(`?limit=1${cursor}`);
        pages.push(...ids(found));
        cursor = `&cursor=${found.nextCursor}`;
        // A change moves nothing between pages.
        await stack.change((await read(other)) as IssueDoc, { body: `Edition ${page}` });
        if (page === made.length - 1) expect(found.nextCursor).toBeNull();
      }
      expect(pages).toEqual(inOrder(...made));

      const { nextCursor } = await list("?limit=1");
      await refused(400, `${documents}?limit=1&q=guide&cursor=${nextCursor}`);
      const elsewhere = await stack.issue(initiative);
      await refused(400, `${stack.list(elsewhere.issue.id)}?limit=1&cursor=${nextCursor}`);
      for (const [query, fields] of [
        ["sort=title", ["query"]],
        ["title=Guide", ["query"]],
        ["q=one&q=two", ["query"]],
        [`q=${"x".repeat(201)}`, ["q"]],
        ["systemTypeId=spec", ["systemTypeId"]],
        [`systemTypeId=${crypto.randomUUID()}`, ["systemTypeId"]],
        ["limit=0", []],
      ] as const)
        expect(await refused(400, `${documents}?${query}`), query).toEqual([...fields]);
    });

    test("names an agent by its ship's current name, for a save and for a review", async () => {
      const agent = await stack.captain("alpha");
      await stack.grant("initiatives", initiative.id, agent, "contributor");
      const { items } = await stack.call<{ items: Named[] }>(200, "/fleets");
      const ship = await stack.post<Versioned>(
        `/fleets/${items[0]!.id}/ships`,
        { name: "Pioneer" },
        stack.admin,
        201,
      );
      await stack.run(
        `update users set agent_rank = 'captain', agent_ship = 'Pioneer', agent_ship_id = '${ship.id}' where id = '${agent.id}'`,
      );
      const doc = await stack.add(issue, {}, agent);
      const review = { document: doc.id, model: "example-model", verdict: "approved" };
      await stack.post(`/issues/${issue.id}/reviews`, review, agent, 201);
      const rename = { name: "Endeavour", version: ship.version };
      await stack.call(200, `/ships/${ship.id}`, stack.admin, "PATCH", rename);

      const named = { userId: agent.id, agent: { ship: "Endeavour" } };
      expect(await stack.call(200, stack.path(doc))).toMatchObject({ lastSavedBy: named });
      expect(await stack.call(200, `${stack.path(doc)}/reviews`)).toMatchObject({
        items: [{ submittedBy: named }],
      });
    });

    test("lists the reviews that an issue's document has", async () => {
      const first = await stack.add(issue);
      const { document } = await stack.change(first, { body: "Two" });
      const other = await stack.add(issue);
      const record = async (doc: IssueDoc, documentRevision: number, input: object) => {
        const body = { document: doc.id, documentRevision, model: "example-model", ...input };
        return (
          await stack.post<{ id: string }>(`/issues/${issue.id}/reviews`, body, stack.admin, 201)
        ).id;
      };
      const approved = await record(first, 1, { verdict: "approved", reasoning: "high" });
      const commented = await record(first, 2, { verdict: "commented", notes: "Check the tide." });
      await record(other, 1, { verdict: "approved" });
      // Reviews are ordered by the time they were made, so give the two different times.
      const earlier =
        engine === "postgres" ? "created_at - interval '1 minute'" : "created_at - 60000";
      await stack.run(`update issue_reviews set created_at = ${earlier} where id = '${approved}'`);

      const reviews = `${stack.path(first)}/reviews`;
      type Reviews = Listed<{ id: string }> & { totalCount: number };
      const all = await stack.call<Reviews>(200, reviews);
      expect(all as object).toEqual({
        items: [
          {
            id: commented,
            revisionId: document.revisionId,
            revisionNumber: 2,
            verdict: "commented",
            declaredModel: "example-model",
            reasoning: null,
            note: "Check the tide.",
            submittedBy: adminPerson(),
            submittedAt: time,
          },
          expect.objectContaining({
            id: approved,
            revisionId: first.revisionId,
            revisionNumber: 1,
            verdict: "approved",
            reasoning: "high",
            note: null,
          }),
        ],
        nextCursor: null,
        totalCount: 2,
      });
      const page = await stack.call<Reviews>(200, `${reviews}?limit=1`);
      expect(page).toMatchObject({ items: [{ id: commented }], totalCount: 2 });
      expect(
        await stack.call<Reviews>(200, `${reviews}?limit=1&cursor=${page.nextCursor}`),
      ).toMatchObject({ items: [{ id: approved }], nextCursor: null, totalCount: 2 });
      expect(
        await stack.call<Reviews>(200, `${reviews}?revisionId=${first.revisionId.toUpperCase()}`),
      ).toMatchObject({ items: [{ id: approved }], totalCount: 1 });
      expect(await stack.refusal(404, `${reviews}?revisionId=${other.revisionId}`)).toMatchObject({
        detail: "Document revision not found.",
      });
      expect(await refused(400, `${reviews}?verdict=approved`)).toEqual(["query"]);
    });

    test("lets one of two writes from the same state win, through either route", async () => {
      const old = (doc: IssueDoc, body: string) =>
        [`/documents/${doc.id}`, { baseRevision: doc.revisionNumber, content: body }] as const;
      const current = (doc: IssueDoc, body: string) =>
        [stack.path(doc), { version: doc.version, body }] as const;
      for (const [first, second, currentVersion] of [
        [old, current, 2],
        [current, old, 2],
      ] as const) {
        const doc = await stack.add(issue);
        const [winning, change] = first(doc, "Winner");
        await stack.put(winning, change);
        const [path, body] = second(doc, "Loser");
        expect(await stack.refusal(409, path, "PUT", body)).toMatchObject({ currentVersion });
        expect(await read(doc)).toMatchObject({ body: "Winner", version: 2, revisionNumber: 2 });
      }

      const doc = await stack.add(issue);
      const answers = await Promise.all(
        [old(doc, "Old route"), current(doc, "New route")].map(([path, body]) =>
          stack.send(path, stack.admin, "PUT", body),
        ),
      );
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
      const winner = answers[0]!.status === 200 ? "Old route" : "New route";
      expect(await read(doc)).toMatchObject({ body: winner, version: 2, revisionNumber: 2 });

      // An archive through the old route leaves the revision, so only the version can tell.
      await stack.post(`/documents/${doc.id}/archive`);
      await stack.post(`/documents/${doc.id}/unarchive`);
      const stale = { version: 2, body: "From before the archive" };
      expect(await stack.refusal(409, stack.path(doc), "PUT", stale)).toMatchObject({
        currentVersion: 4,
      });
    });

    test("keeps its documents out of the documents of projects", async () => {
      const doc = await stack.add(issue, { title: "Only on the issue" });
      const own = await stack.create({ ...project, kind: "project" }, "Only in the project");
      expect(ids(await stack.call<Listed<IssueDoc>>(200, "/documents?q=Only"))).not.toContain(
        doc.id,
      );
      expect(ids(await list())).toEqual([doc.id]);
      expect(await stack.refusal(404, `${documents}/${own.id}`)).toMatchObject({
        detail: "Document not found.",
      });
    });
  });
}
