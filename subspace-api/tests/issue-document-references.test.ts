import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { IssueFields } from "../src/issue-contract";
import {
  documentsStack,
  type Caller,
  type DocumentsStack,
  type Page,
  type Place,
  type Problem,
  type Versioned,
} from "./documents-stack";
import { testDatabase } from "./entra-stack";

type Issue = typeof IssueFields.Type;
type Target = { kind: "project" | "issue"; id: string };
type Use = {
  target: Target;
  label: string;
  archived: boolean;
  project: { id: string; name: string } | null;
};
type RefPage = Pick<Versioned, "version"> &
  Page<{ id: string; alreadyAttached?: boolean }> & {
    target: Target;
    canChangeReferences: boolean;
  };
type Change = { version: number; target: Target; orgId: string; outcome: string };

const references = (id: string) => `/document-references/issue/${id}`;
const issuePath = (issue: Issue) => `/issues/${issue.id}`;

async function nextIssueUpdate(reader: ReadableStreamDefaultReader<Uint8Array>, issueId: string) {
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Error("The update stream ended before the issue changed.");
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    const frame = frames.find(
      (entry) => entry.startsWith("event: issueChanged\n") && entry.includes(issueId),
    );
    if (frame) return JSON.parse(frame.split("\n")[1]!.slice(6));
  }
}

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `issue document references on ${engine}`,
    () => {
      let stack: DocumentsStack;
      let visible: Place;
      let hidden: Place;
      let home: Place;
      const get = <T>(path: string, by?: Caller) => stack.call<T>(200, path, by);
      const refs = (id: string, by?: Caller) => get<RefPage>(references(id), by);
      const uses = (id: string, by?: Caller, query = "") =>
        get<Page<Use>>(`/documents/${id}/references${query}`, by);
      const newIssue = (title: string, project = visible) =>
        stack.post<Issue>(
          "/issues",
          { title, summary: title, projectId: project.id },
          stack.admin,
          201,
        );
      const change = (issue: Issue, ids: string[], action: "add" | "remove" = "add", by?: Caller) =>
        stack.post<Change>(
          `${references(issue.id)}/${action}`,
          { version: issue.version, documentIds: ids },
          by,
        );
      const refused = (
        status: number,
        issue: Issue,
        ids: string[],
        by?: Caller,
        action: "add" | "remove" = "add",
      ) =>
        stack.call<Problem>(status, `${references(issue.id)}/${action}`, by, "POST", {
          version: issue.version,
          documentIds: ids,
        });

      beforeAll(async () => {
        stack = await documentsStack(engine);
        const initiative = await stack.initiative("Navigation");
        home = { kind: "initiative", ...initiative };
        const nav = await stack.project("NAV", initiative.id);
        const privateProject = await stack.project("HID", null, stack.admin.id);
        visible = { kind: "project", id: nav.id, name: nav.name };
        hidden = { kind: "project", id: privateProject.id, name: privateProject.name };
      }, 60_000);
      afterAll(() => stack?.close());

      test("adds a batch once, publishes an ordinary issue change, and leaves documents untouched", async () => {
        const issue = await newIssue("Bring charts");
        const first = await stack.create(visible, "Navigation chart");
        const second = await stack.create(home, "Navigation instructions");
        const path = references(issue.identifier.toLowerCase());
        const target: Target = { kind: "issue", id: issue.id };
        const stream = await stack.updates("NAV", stack.viewer);
        expect(stream.headers.get("content-type")).toContain("text/event-stream");
        const reader = stream.body!.getReader();
        let changed: Change;
        try {
          changed = await stack.post<Change>(
            `${path}/add`,
            { version: issue.version, documentIds: [first.id, second.id] },
            stack.contributor,
          );
          expect(await nextIssueUpdate(reader, issue.id)).toMatchObject({
            issueId: issue.id,
            version: issue.version + 1,
            action: "issueUpdated",
          });
        } finally {
          await reader.cancel();
        }
        expect(changed).toEqual({
          orgId: stack.organisationId,
          target,
          version: issue.version + 1,
          outcome: "updated",
        });
        const current = await get<Issue>(issuePath(issue));
        expect(current.lastActivityAt > issue.lastActivityAt).toBe(true);
        expect(await get(`/documents/${first.id}`)).toEqual(first);
        expect(await get(`/documents/${second.id}`)).toEqual(second);
        const unchanged = await change(current, [first.id, second.id], "add", stack.contributor);
        expect(unchanged).toEqual({ ...changed, outcome: "unchanged" });
        expect(await get<Issue>(issuePath(issue))).toEqual(current);
        expect(await refused(409, issue, [first.id])).toMatchObject({
          currentVersion: current.version,
        });

        const activity = async () =>
          get<Page<{ kind: string; data: unknown }>>(`${issuePath(issue)}/activity`);
        expect(
          (await activity()).items.filter(({ kind }) => kind === "issue.changed"),
        ).toMatchObject([{ kind: "issue.changed", data: { fields: ["documentReferences"] } }]);
        const audit = await stack.run(`select actor_id, action, changes from audit_logs
        where entity_id = '${issue.id}' and action = 'issueUpdated'`);
        expect(audit).toHaveLength(1);
        expect(audit[0]?.actor_id).toBe(stack.contributor.id);

        const attached = await get<RefPage>(
          `${path}/candidates?group=attached&query=Navigation&sort=title&limit=1`,
          stack.contributor,
        );
        expect(attached).toMatchObject({
          target,
          version: current.version,
          canChangeReferences: true,
          totalCount: 2,
        });
        expect(attached.items).toMatchObject([{ id: first.id, alreadyAttached: true }]);
        const next = await get<RefPage>(
          `${path}/candidates?group=attached&query=Navigation&sort=title&limit=1&cursor=${encodeURIComponent(attached.nextCursor!)}`,
          stack.contributor,
        );
        expect(next.items).toMatchObject([{ id: second.id, alreadyAttached: true }]);
        const read = await refs(issue.id, stack.viewer);
        expect(read).toMatchObject({ target, canChangeReferences: false, totalCount: 2 });
        const removed = await change(current, [first.id, second.id], "remove", stack.contributor);
        expect(removed).toEqual({ ...changed, version: current.version + 1 });
        expect(await refs(issue.id)).toMatchObject({ items: [], totalCount: 0 });
        expect(
          await change(
            { ...current, version: removed.version },
            [first.id],
            "remove",
            stack.contributor,
          ),
        ).toEqual({ ...removed, outcome: "unchanged" });
        expect(
          (await activity()).items.filter(({ kind }) => kind === "issue.changed"),
        ).toHaveLength(2);
      });

      test("filters before counting and refuses forbidden, stale, archived and hidden changes", async () => {
        const issue = await newIssue("Keep private references private");
        const doc = await stack.create(visible, "Visible link target");
        const secret = await stack.create(hidden, "Hidden link target");
        const rejected = () => refs(issue.id, stack.contributor);
        await stack.call(400, `/document-references/task/${issue.id}`);
        const available = await get<RefPage>(
          `${references(issue.id)}/candidates?group=available&query=Visible%20link%20target`,
          stack.contributor,
        );
        expect(available).toMatchObject({
          totalCount: 1,
          items: [{ id: doc.id, alreadyAttached: false }],
        });
        await stack.call(403, `${references(issue.id)}/candidates`, stack.viewer);
        await refused(403, { ...issue, version: issue.version + 5 }, [doc.id], stack.viewer);
        await refused(404, issue, [doc.id, secret.id], stack.contributor);
        await refused(404, issue, [doc.id, crypto.randomUUID()], stack.contributor);
        expect(await rejected()).toMatchObject({
          version: issue.version,
          items: [],
          totalCount: 0,
        });

        const linked = await change(issue, [doc.id, secret.id]);
        expect((await refs(issue.id)).totalCount).toBe(2);
        expect(await rejected()).toMatchObject({
          version: linked.version,
          totalCount: 1,
          items: [{ id: doc.id }],
        });
        await stack.call(404, `/documents/${secret.id}`, stack.contributor);
        const current = { ...issue, version: linked.version };
        await refused(404, current, [secret.id], stack.contributor, "remove");
        await stack.post(`/documents/${doc.id}/archive`);
        expect(await rejected()).toMatchObject({ totalCount: 1, items: [{ id: doc.id }] });
        const candidates = await get<RefPage>(
          `${references(issue.id)}/candidates?group=attached`,
          stack.contributor,
        );
        expect(candidates.totalCount).toBe(0);
        expect(await refused(409, issue, [doc.id], stack.contributor)).toMatchObject({
          currentVersion: linked.version,
        });
        expect((await refused(400, current, [doc.id], stack.contributor)).errors).toHaveProperty(
          "documentIds",
        );
        const removed = await change(current, [doc.id], "remove", stack.contributor);
        expect(removed.outcome).toBe("updated");
        const archived = await stack.post<Issue>(`${issuePath(issue)}/archive`, {
          version: removed.version,
        });
        expect(await refs(issue.id)).toMatchObject({ canChangeReferences: false });
        expect(await refused(409, archived, [secret.id])).toMatchObject({
          detail: "Unarchive the issue and project before editing.",
        });
        await stack.call(409, `${references(issue.id)}/candidates`);
        expect((await uses(secret.id)).items).toMatchObject([
          { target: { kind: "issue", id: issue.id }, archived: true },
          { target: { kind: "project", id: hidden.id } },
        ]);
      });

      test("shows only readable backlinks and keeps them on an issue after it moves", async () => {
        const issue = await newIssue("Original link");
        const other = await newIssue("Hidden link", hidden);
        const doc = await stack.create(visible, "Shared backlink");
        const linked = await change(issue, [doc.id]);
        await change(other, [doc.id]);
        await stack.call(404, references(other.identifier), stack.viewer);
        await refused(404, other, [doc.id], stack.viewer);

        const first = await uses(doc.id, stack.viewer, "?limit=1");
        expect(first).toMatchObject({
          totalCount: 2,
          items: [
            {
              target: { kind: "issue", id: issue.id },
              label: `${issue.identifier}: ${issue.title}`,
              archived: false,
              project: { id: visible.id, name: visible.name },
            },
          ],
        });
        expect(
          await uses(
            doc.id,
            stack.viewer,
            `?limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`,
          ),
        ).toEqual({
          items: [
            {
              target: { kind: "project", id: visible.id },
              label: visible.name,
              archived: false,
              project: null,
            },
          ],
          totalCount: 2,
          nextCursor: null,
        });
        expect((await uses(doc.id)).items.slice(0, 2).map(({ target }) => target.id)).toEqual(
          [issue.id, other.id].sort(),
        );

        const move = { destinationProjectId: hidden.id, version: linked.version };
        const { token } = await stack.post<{ token: string }>(
          `${issuePath(issue)}/move-preview`,
          move,
        );
        await stack.post(`${issuePath(issue)}/move`, { ...move, token });
        const moved = await get<Issue>(issuePath(issue));
        expect(await refs(issue.identifier)).toMatchObject({
          target: { id: issue.id },
          items: [{ id: doc.id }],
        });
        expect(
          (await uses(doc.id)).items.find(({ target }) => target.id === issue.id),
        ).toMatchObject({
          label: `${moved.identifier}: ${issue.title}`,
          project: { id: hidden.id, name: hidden.name },
        });
        const visibleUses = await uses(doc.id, stack.viewer);
        expect(visibleUses.totalCount).toBe(1);
        const listing = await get<Page<{ id: string; usedIn: Page<Use> }>>(
          "/documents?q=Shared%20backlink",
          stack.viewer,
        );
        expect(listing.items).toMatchObject([{ id: doc.id, usedIn: visibleUses }]);
      });

      test("creates and links atomically with an explicit home and rights to both places", async () => {
        const issue = await newIssue("Prepare cross-project documentation");
        const target: Target = { kind: "issue", id: issue.id };
        const body = {
          title: "Departure instructions",
          referenceContext: { target, version: issue.version },
        };
        expect(
          (await stack.call<Problem>(400, "/documents", stack.admin, "POST", body)).errors,
        ).toHaveProperty("home");
        const input = { ...body, home: { kind: "project", projectId: visible.id } };
        await stack.call(403, "/documents", stack.contributor, "POST", input);
        await stack.call(404, "/documents", stack.lead, "POST", {
          ...input,
          home: { kind: "project", projectId: hidden.id },
        });
        const unseen = await newIssue("Unseen issue", hidden);
        await stack.call(404, "/documents", stack.lead, "POST", {
          ...input,
          referenceContext: { target: { kind: "issue", id: unseen.id }, version: unseen.version },
        });
        const created = await stack.post("/documents", input, stack.lead, 201);
        expect(created.document.home).toEqual(visible);
        expect((await uses(created.document.id)).items.map(({ target }) => target)).toEqual([
          target,
          { kind: "project", id: visible.id },
        ]);
        const stale = await stack.call<Problem>(409, "/documents", stack.lead, "POST", input);
        expect(stale.currentVersion).toBe(issue.version + 1);
        expect(await refs(issue.id)).toMatchObject({ version: issue.version + 1, totalCount: 1 });
        expect((await get<Page<unknown>>("/documents?q=Departure%20instructions")).totalCount).toBe(
          1,
        );
      });

      test("serialises competitors using the same issue version", async () => {
        const issue = await newIssue("Write in parallel");
        const first = await stack.create(visible, "First concurrent reference");
        const second = await stack.create(home, "Second concurrent reference");
        const add = (version: number, id: string) =>
          stack.send(`${references(issue.id)}/add`, stack.contributor, "POST", {
            version,
            documentIds: [id],
          });
        const links = await Promise.all([
          add(issue.version, first.id),
          add(issue.version, second.id),
        ]);
        expect(links.map(({ status }) => status).sort()).toEqual([200, 409]);
        const version = issue.version + 1;
        expect(links.find(({ status }) => status === 409)?.body).toMatchObject({
          currentVersion: version,
        });
        expect(await refs(issue.id)).toMatchObject({ version, totalCount: 1 });
        const loser = links[0]?.status === 409 ? first : second;
        const edits = await Promise.all([
          add(version, loser.id),
          stack.send(issuePath(issue), stack.contributor, "PATCH", {
            title: "Concurrent title edit",
            version,
          }),
        ]);
        expect(edits.map(({ status }) => status).sort()).toEqual([200, 409]);
        expect(edits.find(({ status }) => status === 409)?.body).toMatchObject({
          currentVersion: version + 1,
        });
        expect(await refs(issue.id)).toMatchObject({
          version: version + 1,
          totalCount: edits[0]?.status === 200 ? 2 : 1,
        });
        expect((await get<Issue>(issuePath(issue))).title).toBe(
          edits[1]?.status === 200 ? "Concurrent title edit" : issue.title,
        );
      });
    },
  );
}
