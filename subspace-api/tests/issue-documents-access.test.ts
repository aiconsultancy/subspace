import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Caller, Named, Problem, Versioned } from "./documents-stack";
import { testDatabase } from "./entra-stack";
import {
  general,
  issueDocumentsStack,
  systemTypes,
  type Issue,
  type IssueDoc,
  type IssueDocumentsStack,
  type Listed,
} from "./issue-documents-stack";

type Send = readonly [method: string, path: string, body?: unknown];
type Refusal = readonly [status: number, detail: string];

const noIssue = [404, "Issue not found."] as const;
const noDocument = [404, "Document not found."] as const;
const viewerOnly = [403, "Contributing to this project requires Contributor access."] as const;
const stale = [409, "The document version is stale."] as const;
const archivedPlace = [409, "Unarchive the issue and project before changing documents."] as const;
const text = { title: "Plan", body: "Text", systemTypeId: general };

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`issue access on ${engine}`, () => {
    let stack: IssueDocumentsStack;
    let initiative: Named;

    const refuse = async (
      by: Caller,
      [method, path, body]: Send,
      [status, detail]: Refusal,
      currentVersion: number | null = null,
    ) => {
      const problem = await stack.call<Problem>(status, path, by, method, body);
      const answer = [problem.status, problem.detail, problem.currentVersion ?? null];
      expect(answer, `${method} ${path}`).toEqual([status, detail, currentVersion]);
    };
    /** Every read and write of a document, under the path of an issue that may not hold it. */
    const reads = (issue: string, doc: IssueDoc): Send[] => {
      const path = `${stack.list(issue)}/${doc.id}`;
      return [
        ["GET", path],
        ["GET", `${path}/revisions`],
        ["GET", `${path}/revisions/${doc.revisionId}`],
        ["GET", `${path}/reviews`],
      ];
    };
    const updates = (issue: string, doc: IssueDoc, version = doc.version): Send[] => {
      const path = `${stack.list(issue)}/${doc.id}`;
      return [
        ["PUT", path, { version, body: crypto.randomUUID() }],
        ["PUT", path, { version, archived: true }],
        ["PUT", path, { version, systemTypeId: general, customSubtypeId: null }],
      ];
    };
    const setArchived = async (path: string, archived: boolean) => {
      const { version } = await stack.call<Versioned>(200, path);
      await stack.post(`${path}/${archived ? "archive" : "unarchive"}`, { version });
    };

    beforeAll(async () => {
      stack = await issueDocumentsStack(engine);
      initiative = await stack.initiative("Atlas");
    }, 30_000);
    afterAll(() => stack?.close());

    test("hides every route of an issue in a project that the caller cannot see", async () => {
      const { issue } = await stack.issue(null, stack.admin.id);
      const doc = await stack.add(issue);
      for (const reference of [issue.id, issue.identifier])
        for (const send of [
          ["GET", stack.list(reference)] as const,
          ["POST", stack.list(reference), text] as const,
          ...reads(reference, doc),
          ...updates(reference, doc),
        ])
          await refuse(stack.contributor, send, noIssue);
      const nowhere = crypto.randomUUID();
      await refuse(stack.admin, ["GET", stack.list(nowhere)], noIssue);
      await refuse(stack.admin, ["GET", `${stack.list(nowhere)}/${doc.id}`], noIssue);
    });

    test("finds a document only under its own issue", async () => {
      const { issue } = await stack.issue(initiative);
      const { issue: other } = await stack.issue(initiative);
      const { issue: hidden } = await stack.issue(null, stack.admin.id);
      const own = await stack.add(issue);
      for (const doc of [own, await stack.add(hidden)])
        for (const send of [...reads(other.id, doc), ...updates(other.id, doc)])
          await refuse(stack.contributor, send, noDocument);
      expect((await stack.call<Listed<IssueDoc>>(200, stack.list(other.id))).items).toEqual([]);
      expect(await stack.call(200, stack.path(own))).toEqual(own as never);
    });

    test("lets a viewer read and a contributor write", async () => {
      const { issue } = await stack.issue(initiative);
      const doc = await stack.add(issue, {}, stack.contributor);
      expect(doc as object).toMatchObject({ lastSavedBy: { userId: stack.contributor.id } });
      for (const [, path] of reads(issue.id, doc)) await stack.call(200, path, stack.viewer);
      await refuse(stack.viewer, ["POST", stack.list(issue.id), text], viewerOnly);
      // A caller who may not write learns nothing about the version.
      for (const send of updates(issue.id, doc, 9)) await refuse(stack.viewer, send, viewerOnly);
      const saved = await stack.change(doc, { body: "By the lead" }, stack.lead);
      expect(saved.document as object).toMatchObject({ lastSavedBy: { userId: stack.lead.id } });
    });

    test("follows an issue that moves to another project", async () => {
      const { issue } = await stack.issue(initiative);
      const doc = await stack.add(issue);
      const { project: hidden } = await stack.issue(null, stack.admin.id);
      const { project: open } = await stack.issue(initiative);
      const move = async (destinationProjectId: string) => {
        const { version } = await stack.call<Versioned>(200, `/issues/${issue.id}`);
        const to = { destinationProjectId, version };
        const { token } = await stack.post<{ token: string }>(
          `/issues/${issue.id}/move-preview`,
          to,
        );
        await stack.post(`/issues/${issue.id}/move`, { ...to, token });
        return stack.call<Issue>(200, `/issues/${issue.id}`);
      };

      const moved = await move(open.id);
      expect(moved.identifier).not.toBe(issue.identifier);
      for (const reference of [issue.id, issue.identifier, moved.identifier]) {
        const path = `${stack.list(reference)}/${doc.id}`;
        expect(await stack.call(200, path, stack.viewer)).toEqual(doc as never);
      }
      const saved = await stack.change(doc, { body: "After the move" }, stack.contributor);
      expect(saved).toMatchObject({ outcome: "updated", document: { reference: doc.reference } });

      const away = await move(hidden.id);
      for (const reference of [issue.id, issue.identifier, away.identifier])
        for (const send of [...reads(reference, doc), ...updates(reference, saved.document)])
          await refuse(stack.contributor, send, noIssue);
      await stack.call(200, `${stack.list(away.identifier)}/${doc.id}`);
    });

    test("reads but does not change the documents of an archived issue or project", async () => {
      const { project, issue } = await stack.issue(initiative);
      const doc = await stack.add(issue);
      const archivedDoc = (await stack.change(await stack.add(issue), { archived: true })).document;
      for (const path of [`/issues/${issue.id}`, `/projects/${project.id}`]) {
        await setArchived(path, true);
        for (const [, read] of reads(issue.id, doc)) await stack.call(200, read, stack.viewer);
        expect(
          (await stack.call<Listed<IssueDoc>>(200, stack.list(issue.id), stack.viewer)).items,
        ).toHaveLength(1);
        await refuse(stack.contributor, ["POST", stack.list(issue.id), text], archivedPlace);
        for (const send of updates(issue.id, doc)) {
          await refuse(stack.viewer, send, viewerOnly);
          await refuse(stack.contributor, send, archivedPlace);
        }
        // An old version comes before the archived issue, which comes before the archived document.
        for (const send of updates(issue.id, doc, 9))
          await refuse(stack.contributor, send, stale, 1);
        for (const send of updates(issue.id, archivedDoc))
          await refuse(stack.contributor, send, archivedPlace);
        await setArchived(path, false);
      }
      await stack.change(doc, { body: "Active again" }, stack.contributor);
    });

    test("holds a fleet agent to its access and to people's approval", async () => {
      const agent = await stack.captain("alpha");
      const { project, issue } = await stack.issue(initiative);
      for (const route of ["documents", "issue-documents"])
        await refuse(agent, ["GET", `/issues/${issue.id}/${route}`], noIssue);
      await stack.grant("initiatives", initiative.id, agent, "contributor");
      await stack.put(`/projects/${project.id}`, {
        name: project.name,
        version: project.version,
        requiredHumanApprovalTypes: ["spec"],
      });
      const waitingFor = async () => {
        const path = `/issues/${issue.id}/human-approval-status`;
        type Item = { revision: number; status: string };
        const { items } = await stack.call<{ items: Item[] }>(200, path);
        return items.map(({ revision, status }) => [revision, status]);
      };

      const spec = await stack.add(issue, { systemTypeId: systemTypes.spec[0] }, agent);
      expect(spec as object).toMatchObject({ lastSavedBy: { userId: agent.id, kind: "agent" } });
      expect(await waitingFor()).toEqual([[1, "proposed"]]);
      const { document } = await stack.change(spec, { body: "Two" }, agent);
      expect(await waitingFor()).toEqual([[2, "proposed"]]);
      await refuse(
        agent,
        ["PUT", stack.path(document), { version: document.version, archived: true }],
        [403, "Ask a person to archive a document that requires human approval."],
      );
      const notes = await stack.add(issue, {}, agent);
      expect((await stack.change(notes, { archived: true }, agent)).outcome).toBe("updated");
      expect((await stack.change(document, { archived: true })).outcome).toBe("updated");
      const { issue: hidden } = await stack.issue(null, stack.admin.id);
      await refuse(agent, ["GET", stack.list(hidden.id)], noIssue);
    });
  });
}
