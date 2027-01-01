import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Tracer } from "effect";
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
type Member = {
  userId: string;
  displayName: string;
  isFormerMember: boolean;
  kind: string;
  agent: { rank: string } | null;
} | null;
type IssueRead = Versioned & {
  identifier: string;
  state: { type: string; name: string };
  parent: { identifier: string; title: string } | null;
  progress: { total: number; done: number } | null;
  assignee: Member;
  owner: Member;
  pullRequestSummary: Record<string, unknown> | null;
  lastActivity: {
    kind: string;
    occurredAt: string;
    actor: { type: string; person: Member; label: string | null };
  } | null;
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
const member = (from: Member) =>
  from && {
    ...pick(from, "userId", "displayName", "isFormerMember", "kind"),
    agent: from.agent && pick(from.agent, "rank"),
  };

/** The card that a record's own endpoint gives the content of. */
const cardOf = {
  issue: (read: IssueRead & Record<string, unknown>) => ({
    ...pick(read, "identifier", "type", "title", "summary", "archivedAt", "lastActivityAt"),
    ...pick(read, "priority", "dueDate", "readyForAgents"),
    pullRequestSummary:
      read.pullRequestSummary &&
      pick(
        read.pullRequestSummary,
        "total",
        "open",
        "closed",
        "merged",
        "closingPending",
        "lastObservedAt",
      ),
    state: pick(read.state, "type", "name"),
    parent: read.parent && pick(read.parent, "identifier", "title"),
    progress: read.progress && pick(read.progress, "total", "done"),
    assignee: member(read.assignee),
    owner: member(read.owner),
    lastActivity: read.lastActivity && {
      ...pick(read.lastActivity, "kind", "occurredAt"),
      actor: {
        ...pick(read.lastActivity.actor, "type", "label"),
        person: member(read.lastActivity.actor.person),
      },
    },
  }),
  document: (read: DocumentRead & Record<string, unknown>) =>
    pick(read, "reference", "title", "type", "revision"),
  decision: (read: DecisionRead & Record<string, unknown>) => {
    const { designApproval: target } = read.choices ?? {};
    return {
      ...pick(read, "identifier", "title", "status", "version", "decidedOn", "madeByAgentName"),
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
    /** The spans of a request that a test measures; null keeps none. */
    let traced: Tracer.Span[] | null = null;
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        traced?.push(span);
        return span;
      },
    });

    const resolve = async (references: readonly string[], by?: Caller) =>
      (await stack.post<Cards>("/resolve", { references }, by)).items;
    const createIssue = (projectId: string, title: string, input = {}, by = stack.admin) =>
      stack.post<IssueRead>(
        "/issues",
        { projectId, title, summary: `About ${title}`, ...input },
        by,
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
    /** A pull request linked to an issue, of a repository that NAV maps unless it is `foreign`. */
    async function pullRequest(issueId: string, name: string, state = "open", foreign = false) {
      const id = crypto.randomUUID();
      const repository = `example/${name}`;
      const now = engine === "sqlite" ? Date.now() : "now()";
      if (!foreign)
        await stack.run(`insert into project_repositories (organisation_id, project_id, repository)
          values ('${stack.organisationId}', '${nav}', '${repository}')`);
      await stack.run(`insert into github_pull_requests (id, organisation_id, repository, number, title,
          state, is_draft, head_branch, base_branch, github_updated_at, last_observed_at)
        values ('${id}', '${stack.organisationId}', '${repository}', 1, 'Counted change',
          '${state}', false, 'feature', 'main', ${now}, ${now})`);
      await stack.run(`insert into issue_pull_request_links (organisation_id, issue_id,
          pull_request_id, kind, sources)
        values ('${stack.organisationId}', '${issueId}', '${id}', 'closes', '["title"]')`);
      return `${repository}#1`;
    }
    /** What the record's own endpoint says to this reader, as the card that must match it. */
    async function expected(kind: keyof typeof collections, reference: string, by: Caller) {
      const { status, body } = await stack.send(`/${collections[kind]}/${reference}`, by, "GET");
      expect([200, 404], reference).toContain(status);
      const card = status === 200 ? cardOf[kind](body as never) : null;
      return { reference, kind, status: card ? "available" : "missing", [kind]: card };
    }

    beforeAll(async () => {
      stack = await documentsStack(engine, tracer);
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
        priority: 1,
        dueDate: "2026-11-20",
      });
      await pullRequest(child.id, "child-open");
      await pullRequest(child.id, "child-merged", "merged");
      // Only an unrestricted reader sees one from a repository that the project does not map.
      await pullRequest(child.id, "child-foreign", "closed", true);
      // The viewer cannot see this sub-issue of a tracker, nor the tracker of the next one.
      await createIssue(hidden, "Secret child", { parentId: tracker.id });
      const secretTracker = await createIssue(hidden, "Secret tracker", { type: "tracker" });
      const adopted = await createIssue(nav, "Under a secret tracker", {
        parentId: secretTracker.id,
        readyForAgents: true,
      });
      // GitHub has no person, and an imported comment is not the newest activity.
      const event = (kind: string, data: string, after: number) => {
        const at = new Date(Date.now() + after * 1000);
        const createdAt = engine === "sqlite" ? at.valueOf() : `'${at.toISOString()}'`;
        return stack.run(`insert into issue_activity (id, organisation_id, issue_id, source, kind,
            data, created_at)
          values ('${crypto.randomUUID()}', '${stack.organisationId}', '${adopted.id}', 'github',
            '${kind}', '${data}', ${createdAt})`);
      };
      await event("pull-request.merged", "{}", 60);
      await event("comment.created", '{"imported":true}', 120);
      const archived = await createIssue(nav, "Archived");
      await stack.post(`/issues/${archived.id}/archive`, { version: archived.version });
      const moved = await createIssue(hidden, "Moved in");
      const { identifier: movedTo } = await move(moved.identifier, nav);
      const secret = await createIssue(hidden, "Secret");
      const design = await createDocument(child.identifier, "Shown design");
      const spec = await createDocument(secret.identifier, "Secret spec", "spec");
      const leaving = await createIssue(nav, "Leaves with its design");
      const leftDesign = await createDocument(leaving.identifier, "Design that left");
      // Its issue is now in NAV, but the document still belongs to the hidden project it began in.
      const arriving = await createIssue(hidden, "Arrives with its design");
      const hiddenDesign = await createDocument(arriving.identifier, "Design from elsewhere");
      const { identifier: arrivedAt } = await move(arriving.identifier, nav);
      const decisions = [
        await propose(nav, "An agent's", { status: "accepted" }, captain),
        await propose(nav, "A person's"),
        await propose(nav, "Design", approve(design), captain),
        await propose(nav, "Design that moves", approve(leftDesign), captain),
        await propose(hidden, "Secret"),
        await propose(nav, "Design from elsewhere", approve(hiddenDesign), captain),
      ];
      await move(leaving.identifier, hidden);
      // The decision still asks for the first revision.
      await stack.put(`/documents/${design.reference}`, {
        title: "Shown design, second edition",
        type: "design",
        content: "Second edition.",
        baseRevision: 1,
      });

      const references = {
        issue: [
          tracker.identifier,
          child.identifier.toLowerCase(),
          adopted.identifier,
          archived.identifier,
          moved.identifier,
          movedTo,
          secret.identifier,
          leaving.identifier,
          arrivedAt,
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
          hiddenDesign.reference,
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
      expect(seen).toEqual({ admin: 23, viewer: 16, waiting: 0, captain: 16 });
      const facts = async (by: Caller) =>
        (await resolve([child.identifier, adopted.identifier], by)).map((card) =>
          card.kind === "issue" ? card.issue : null,
        );
      const pulls = { open: 1, merged: 1, closingPending: 1 };
      const [assigned, offered] = await facts(admin);
      expect(assigned).toMatchObject({
        priority: 1,
        dueDate: "2026-11-20",
        readyForAgents: false,
        assignee: { userId: captain.id, agent: { rank: "rearAdmiral" } },
        pullRequestSummary: { total: 3, closed: 1, ...pulls },
      });
      expect(offered).toMatchObject({
        readyForAgents: true,
        pullRequestSummary: null,
        lastActivity: {
          kind: "pull-request.merged",
          actor: { type: "integration", person: null, label: "GitHub" },
        },
      });
      const [seenByViewer] = await facts(viewer);
      expect(seenByViewer).toMatchObject({ pullRequestSummary: { total: 2, closed: 0, ...pulls } });
      const [revised, proposal] = await resolve([design.reference, decisions[2]!.id], viewer);
      expect(revised).toMatchObject({
        document: { title: "Shown design, second edition", revision: 2 },
      });
      expect(proposal).toMatchObject({ decision: { designApproval: { documentRevision: 1 } } });
      const [issue, decision, document] = await resolve(
        [arrivedAt, decisions[5]!.identifier, hiddenDesign.reference],
        viewer,
      );
      expect(issue).toMatchObject({ status: "available" });
      expect(decision).toMatchObject({ status: "available", decision: { designApproval: null } });
      expect(document).toMatchObject({ status: "missing" });
    }, 30_000);

    test.skipIf(engine === "sqlite")("resolve an issue that moves while it is read", async () => {
      const { id, identifier } = await createIssue(nav, "Moves meanwhile");
      const spans: Tracer.Span[] = (traced = []);
      const waits = () =>
        spans.some(({ attributes }) =>
          String(attributes.get("db.query.text")).includes('from "issues" as issue'),
        );
      let ended = false;
      try {
        // The reader looks up the aliases, and then waits here for the issues.
        await stack.run("begin; lock table issues in access exclusive mode");
        const cards = resolve([identifier]).finally(() => (ended = true));
        cards.catch(() => {});
        for (const limit = Date.now() + 10_000; !waits(); await Bun.sleep(5))
          if (ended || Date.now() > limit)
            throw new Error("The reader did not wait for the issues");
        await stack.run(`update issues set identifier = 'NAV-9000' where id = '${id}';
          insert into issue_identifier_aliases (organisation_id, identifier, issue_id)
            values ('${stack.organisationId}', '${identifier}', '${id}');
          commit`);
        expect(await cards).toMatchObject([{ reference: identifier, issue: { identifier } }]);
      } finally {
        traced = null;
        // Without the commit, this gives the lock back to the other tests.
        await stack.run("rollback");
      }
      expect(await resolve([identifier])).toMatchObject([{ issue: { identifier: "NAV-9000" } }]);
    });

    test("show an administrator nothing of another organisation", async () => {
      const issue = await createIssue(nav, "Theirs");
      const moved = await createIssue(hidden, "Theirs, moved");
      await move(moved.identifier, nav);
      const design = await createDocument(issue.identifier, "Their design");
      const decision = await propose(nav, "Theirs");
      const references = [
        issue.identifier,
        moved.identifier,
        design.reference,
        decision.identifier,
        decision.id,
        await upload(null),
        await pullRequest(issue.id, "theirs"),
      ];
      const statuses = async () => (await resolve(references)).map(({ status }) => status);
      expect(await statuses()).toEqual(references.map(() => "available"));
      const rename = (change: string, which: string) =>
        stack.run(`update organisations set external_id = ${change}
          where id ${which} '${stack.organisationId}'`);
      // The next sign-in makes the tenant a new organisation, which the same person administers.
      await rename("external_id || '-first'", "=");
      try {
        expect(await stack.call(200, "/me")).toMatchObject({ isAdmin: true });
        expect(await statuses()).toEqual(references.map(() => "missing"));
      } finally {
        await rename("external_id || '-second'", "<>");
        await rename("replace(external_id, '-first', '')", "=");
      }
    });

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
      const statuses = async (by: Caller, asked = references): Promise<string[]> =>
        (await resolve(asked, by)).map((card): string => {
          expect(card.kind).toBe("chatUpload");
          return card.status;
        });
      const unknown = Array.from({ length: 4 }, () => "missing");
      const shownToAll = ["available", "available"];
      expect(await statuses(stack.admin)).toEqual(
        shownToAll.concat("available", "available", "expired", "expired", unknown),
      );
      const shownToViewer = shownToAll.concat("missing", "missing", "expired", "missing", unknown);
      expect(await statuses(stack.viewer)).toEqual(shownToViewer);
      // Alone, nothing else in the batch asks for the scope that hides it.
      const alone = references.map((reference) => statuses(stack.viewer, [reference]));
      expect((await Promise.all(alone)).flat()).toEqual(shownToViewer);
    });

    test("read 50 references with the statements that one of each kind takes", async () => {
      const keys: Record<Card["kind"], string[]> = {
        issue: [],
        decision: [],
        document: [],
        chatUpload: [],
        pullRequest: [],
      };
      const trackers: string[] = [];
      const people = [stack.admin, stack.lead, stack.contributor];
      for (const name of ["one", "two", "three"]) {
        const tracker = await createIssue(nav, `Counted ${name}`, { type: "tracker" });
        trackers.push(tracker.id);
        keys.issue.push(tracker.identifier);
        keys.pullRequest.push(await pullRequest(tracker.id, name));
      }
      for (let made = 0; made < 11; made++) {
        const parentId = trackers[made % trackers.length];
        const [by, owner, assignee] = [0, 1, 2].map((next) => people[(made + next) % 3]!);
        const assigneeId = (made % 2 ? captain : assignee!).id;
        const input = { parentId, ownerId: owner!.id, assigneeId };
        const issue = await createIssue(nav, `Counted ${made}`, input, by);
        const design = await createDocument(issue.identifier, `Design ${made}`);
        keys.issue.push(issue.identifier);
        keys.document.push(design.reference);
        keys.decision.push(
          (await propose(nav, `Counted ${made}`, approve(design), captain)).identifier,
        );
        keys.chatUpload.push(await upload(issue.id));
      }
      const count = async (references: readonly string[]) => {
        const spans: Tracer.Span[] = (traced = []);
        const cards = await resolve(references, stack.viewer).finally(() => (traced = null));
        expect(cards.map(({ status }) => status)).toEqual(references.map(() => "available"));
        const statements = spans.flatMap((span) => {
          const text = span.attributes.get("db.query.text");
          return typeof text === "string" ? [text] : [];
        });
        // Without this, a count of nothing would pass.
        expect(statements.some((text) => text.includes('from "uploads"'))).toBe(true);
        return statements.length;
      };
      const each = Object.values(keys);
      const all = await count(each.flat());
      expect(each.flat()).toHaveLength(50);
      expect(all).toBe(await count(each.map(([first]) => first!)));
      expect(all).toBeLessThanOrEqual(17);
      // The caller, the snapshot and the upload: no scope decides who sees this one.
      expect(await count([await upload(null)])).toBeLessThanOrEqual(3);
    }, 30_000);
  });
}
