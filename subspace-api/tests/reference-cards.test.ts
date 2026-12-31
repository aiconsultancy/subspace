import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ReferenceCards } from "../src/references";
import { chatUploadReferencePrefix, shortReference } from "../src/short-reference";
import {
  documentsStack,
  type Caller,
  type DocumentsStack,
  type Versioned,
} from "./documents-stack";
import { testDatabase } from "./entra-stack";

type Cards = typeof ReferenceCards.Type;
type Card = Cards["items"][number];
type Person = { displayName: string; kind: string } | null;
type IssueRead = Versioned & {
  identifier: string;
  state: { type: string; name: string };
  parent: { identifier: string; title: string } | null;
  progress: { total: number; done: number } | null;
  assignee: Person;
  owner: Person;
};
type DecisionRead = {
  id: string;
  identifier: string;
  madeBy: Person;
  choices: { designApproval?: Record<string, unknown> } | null;
};
type DocumentRead = { id: string; issueId: string; reference: string };

const pick = <T extends object, K extends keyof T>(from: T, ...keys: K[]) =>
  Object.fromEntries(keys.map((key) => [key, from[key]]));
const person = (from: Person) => from && pick(from, "displayName", "kind");

/** The card that a record's own endpoint gives the content of. */
const cardOf = {
  issue: (read: IssueRead & Record<string, unknown>) => ({
    ...pick(read, "identifier", "type", "title", "summary", "archivedAt", "lastActivityAt"),
    state: pick(read.state, "type", "name"),
    parent: read.parent && pick(read.parent, "identifier", "title"),
    progress: read.progress && pick(read.progress, "total", "done"),
    assignee: person(read.assignee),
    owner: person(read.owner),
  }),
  document: (read: DocumentRead & Record<string, unknown>) =>
    pick(read, "reference", "title", "type", "revision"),
  decision: (read: DecisionRead & Record<string, unknown>) => {
    const { designApproval: target } = read.choices ?? {};
    return {
      ...pick(read, "identifier", "title", "status", "decidedOn", "madeByAgentName"),
      madeBy: person(read.madeBy),
      designApproval: target ? pick(target, "issueId", "documentId", "documentRevision") : null,
    };
  },
};

const collections = { issue: "issues", decision: "decisions", document: "documents" } as const;

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`reference cards on ${engine}`, () => {
    let stack: DocumentsStack;
    let captain: Caller;
    let nav: string;
    let hidden: string;

    const resolve = async (references: readonly string[], by?: Caller) =>
      (await stack.post<Cards>("/resolve", { references }, by)).items;
    const createIssue = (projectId: string, title: string, input = {}) =>
      stack.post<IssueRead>(
        "/issues",
        { projectId, title, summary: `About ${title}`, ...input },
        stack.admin,
        201,
      );
    const createDocument = (issue: string, title: string, type = "design") =>
      stack.post<DocumentRead>(
        `/issues/${issue}/documents`,
        { title, type, content: "First edition." },
        stack.admin,
        201,
      );
    const approve = ({ id: documentId, issueId }: DocumentRead) => ({
      choices: {
        options: [
          { id: "approve-design", label: "Approve" },
          { id: "request-changes", label: "Request changes" },
        ],
        recommendedOptionId: "approve-design",
        designApproval: { issueId, documentId, documentRevision: 1 },
      },
    });
    const propose = (projectId: string, title: string, input = {}, by = stack.admin) =>
      stack.post<DecisionRead>(
        "/decisions",
        { projectId, title, decidedOn: "2026-01-02", decision: "Do it.", ...input },
        by,
        201,
      );
    const move = async (key: string, destinationProjectId: string) => {
      const { version } = await stack.call<Versioned>(200, `/issues/${key}`);
      const input = { destinationProjectId, version };
      const { token } = await stack.post<{ token: string }>(`/issues/${key}/move-preview`, input);
      return (await stack.post<{ issue: IssueRead }>(`/issues/${key}/move`, { ...input, token }))
        .issue;
    };
    async function upload(source: string | null, { verified = true, expired = false } = {}) {
      const id = crypto.randomUUID();
      const at = new Date(Date.now() + (expired ? -1 : 1) * 86_400_000);
      const expiresAt = engine === "sqlite" ? at.valueOf() : `'${at.toISOString()}'`;
      const now = engine === "sqlite" ? Date.now() : "now()";
      await stack.run(`insert into uploads (id, organisation_id, client_id, uploaded_by_id, kind, state,
          file_name, content_type, size_bytes, sha256, source_issue_id, chat_source_verified,
          expires_at, created_at)
        values ('${id}', '${stack.organisationId}', '${id}', '${stack.admin.id}', 'chat', 'ready',
          'notes.txt', 'text/plain', 5, '${"a".repeat(64)}', ${source ? `'${source}'` : "null"},
          ${verified}, ${expiresAt}, ${now})`);
      return shortReference(chatUploadReferencePrefix, id);
    }
    /** What the record's own endpoint says to this reader, as the card that must match it. */
    async function expected(kind: keyof typeof collections, reference: string, by: Caller) {
      const { status, body } = await stack.send(`/${collections[kind]}/${reference}`, by, "GET");
      expect([200, 404], reference).toContain(status);
      const card = status === 200 ? cardOf[kind](body as never) : null;
      return { reference, kind, status: card ? "available" : "missing", [kind]: card };
    }

    beforeAll(async () => {
      stack = await documentsStack(engine);
      const initiative = await stack.initiative("Atlas");
      const secret = await stack.post<Versioned>(
        "/initiatives",
        { name: "Hidden", ownerId: stack.admin.id },
        stack.admin,
        201,
      );
      nav = (await stack.project("NAV", initiative.id)).id;
      hidden = (await stack.project("HID", secret.id, stack.admin.id)).id;
      captain = await stack.captain("example-fleet");
      await stack.grant("initiatives", initiative.id, captain, "contributor");
    }, 30_000);
    afterAll(() => stack?.close());

    test("show each reader exactly what the records' own endpoints show", async () => {
      const { admin, viewer, waiting } = stack;
      const tracker = await createIssue(nav, "Tracker", { type: "tracker" });
      const child = await createIssue(nav, "Child", {
        parentId: tracker.id,
        assigneeId: captain.id,
        ownerId: stack.lead.id,
      });
      const archived = await createIssue(nav, "Archived");
      await stack.post(`/issues/${archived.id}/archive`, { version: archived.version });
      const moved = await createIssue(hidden, "Moved in");
      const { identifier: movedTo } = await move(moved.identifier, nav);
      const secret = await createIssue(hidden, "Secret");
      const design = await createDocument(child.identifier, "Shown design");
      const spec = await createDocument(secret.identifier, "Secret spec", "spec");
      const leaving = await createIssue(nav, "Leaves with its design");
      const leftDesign = await createDocument(leaving.identifier, "Design that left");
      const decisions = [
        await propose(nav, "An agent's", { status: "accepted" }, captain),
        await propose(nav, "A person's"),
        await propose(nav, "Design", approve(design), captain),
        await propose(nav, "Design that moves", approve(leftDesign), captain),
        await propose(hidden, "Secret"),
      ];
      await move(leaving.identifier, hidden);

      const references = {
        issue: [
          tracker.identifier,
          child.identifier.toLowerCase(),
          archived.identifier,
          moved.identifier,
          movedTo,
          secret.identifier,
          leaving.identifier,
          "NAV-9999",
        ],
        decision: [
          ...decisions.map(({ identifier }) => identifier),
          decisions[2]!.id,
          decisions[2]!.identifier.toLowerCase(),
          decisions[4]!.id,
          crypto.randomUUID(),
          "D-99999-NAV",
        ],
        document: [
          design.reference,
          design.reference.toLowerCase(),
          spec.reference,
          leftDesign.reference,
          "NAV-DOC-9999",
        ],
      };
      const seen: Record<string, number> = {};
      for (const [name, by] of Object.entries({ admin, viewer, waiting, captain })) {
        const wanted = [];
        for (const kind of ["issue", "decision", "document"] as const)
          for (const reference of references[kind])
            wanted.push(await expected(kind, reference, by));
        const cards: unknown = await resolve(
          wanted.map(({ reference }) => reference),
          by,
        );
        expect(cards, name).toEqual(wanted);
        seen[name] = wanted.filter(({ status }) => status === "available").length;
      }
      expect(seen).toEqual({ admin: 19, viewer: 13, waiting: 0, captain: 13 });
    }, 30_000);

    test("apply the chat upload rule to every upload in a batch", async () => {
      const shown = await createIssue(nav, "Upload source");
      const secret = await createIssue(hidden, "Secret upload source");
      const references = [
        await upload(null),
        await upload(shown.id),
        await upload(secret.id),
        await upload(null, { verified: false }),
        await upload(null, { expired: true }),
        await upload(secret.id, { expired: true }),
        shortReference(chatUploadReferencePrefix, crypto.randomUUID()),
        "unknown",
        "NAV-0",
        "NAV-DOC-0",
      ];
      const statuses = async (by: Caller): Promise<string[]> =>
        (await resolve(references, by)).map((card): string => {
          expect(card.kind).toBe("chatUpload");
          return card.status;
        });
      const unknown = Array.from({ length: 4 }, () => "missing");
      const shownToAll = ["available", "available"];
      expect(await statuses(stack.admin)).toEqual(
        shownToAll.concat("available", "available", "expired", "expired", unknown),
      );
      expect(await statuses(stack.viewer)).toEqual(
        shownToAll.concat("missing", "missing", "expired", "missing", unknown),
      );
    });

    test("read 50 references with the statements that one of each kind takes", async () => {
      const tracker = await createIssue(nav, "Counted tracker", { type: "tracker" });
      const keys: Record<Exclude<Card["kind"], "pullRequest">, string[]> = {
        issue: [tracker.identifier],
        decision: [],
        document: [],
        chatUpload: [],
      };
      for (let made = 0; made < 12; made++) {
        const issue = await createIssue(nav, `Counted ${made}`, { parentId: tracker.id });
        const design = await createDocument(issue.identifier, `Design ${made}`);
        keys.issue.push(issue.identifier);
        keys.document.push(design.reference);
        keys.decision.push(
          (await propose(nav, `Counted ${made}`, approve(design), captain)).identifier,
        );
        keys.chatUpload.push(await upload(issue.id));
      }
      const count = async (references: readonly string[]) => {
        stack.statements();
        const cards = await resolve(references, stack.viewer);
        expect(cards.map(({ status }) => status)).toEqual(references.map(() => "available"));
        return stack.statements().length;
      };
      const each = Object.values(keys);
      const all = await count(each.flat());
      expect(each.flat()).toHaveLength(49);
      expect(all).toBe(await count(each.map(([first]) => first!)));
      expect(all).toBeLessThanOrEqual(13);
    }, 30_000);
  });
}
