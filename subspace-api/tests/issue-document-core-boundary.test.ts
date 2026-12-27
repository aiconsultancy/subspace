import { expect, test } from "bun:test";
import { documentsStack, type Page, type Row, type Versioned } from "./documents-stack";
import { testDatabase } from "./entra-stack";

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `keeps issue homes outside core document routes on ${engine}`,
    async () => {
      const stack = await documentsStack(engine);
      try {
        const initiative = await stack.initiative("Navigation");
        const host = { ...(await stack.project("NAV", initiative.id)), kind: "project" as const };
        const otherInitiative = await stack.post<Versioned>(
          "/initiatives",
          { name: "Signals", ownerId: stack.waiting.id },
          stack.admin,
          201,
        );
        const other = await stack.project("OTHER", otherInitiative.id, stack.waiting.id);
        const createIssue = (projectId: string) =>
          stack.post<Versioned>(
            "/issues",
            { projectId, title: "Plan", summary: "Plan the voyage" },
            stack.admin,
            201,
          );
        const issue = await createIssue(host.id);
        const otherIssue = await createIssue(other.id);
        const doc = await stack.post<{ id: string; revision: number }>(
          `/issues/${issue.id}/documents`,
          { type: "spec", title: "Shared phrase issue", content: "Published issue text." },
          stack.admin,
          201,
        );
        const core = await stack.create(host, "Shared phrase core");
        const issueRefs = `/document-references/issue/${issue.id}`;
        const { version } = await stack.call<Versioned>(200, issueRefs);
        await stack.post(`${issueRefs}/add`, { version, documentIds: [core.id] });

        // Even if a reference is written directly, it cannot turn an issue document into a core document.
        await stack.run(`insert into project_document_references (organisation_id, project_id, document_id)
        values ('${stack.organisationId}', '${host.id}', '${doc.id}'), ('${stack.organisationId}', '${other.id}', '${doc.id}')`);
        await stack.run(`insert into issue_document_references (organisation_id, issue_id, document_id)
        values ('${stack.organisationId}', '${issue.id}', '${doc.id}'), ('${stack.organisationId}', '${otherIssue.id}', '${doc.id}')`);

        const path = `/documents/${doc.id}`;
        for (const [caller, canRead, project, issueId] of [
          [stack.admin, true, host.id, issue.id],
          [stack.lead, true, host.id, issue.id],
          [stack.waiting, false, other.id, otherIssue.id],
        ] as const) {
          const expected = canRead ? [core.id] : [];
          const list = await stack.call<Page<Row>>(200, "/documents?q=Shared%20phrase", caller);
          expect(list.totalCount).toBe(expected.length);
          expect(list.items.map(({ id }) => id)).toEqual(expected);
          if (canRead) {
            expect(list.items[0]?.usedIn).toMatchObject({
              items: expect.arrayContaining([
                expect.objectContaining({ target: { kind: "project", id: project } }),
                expect.objectContaining({ target: { kind: "issue", id: issueId } }),
              ]),
              totalCount: 2,
            });
            expect(await stack.call(200, path, caller)).toMatchObject({ id: doc.id, revision: 1 });
          } else {
            await stack.call(404, path, caller);
          }
          const { documents } = await stack.call<{ documents: { items: Row[] } }>(
            200,
            "/search?q=Shared%20phrase&types=documents",
            caller,
          );
          expect(documents.items.map(({ id }) => id)).toEqual(expected);

          for (const target of [
            `/document-references/project/${project}`,
            `/document-references/issue/${issueId}`,
          ]) {
            const links = await stack.call<Page<Row> & { version: number }>(200, target, caller);
            expect(links.totalCount).toBe(expected.length);
            expect(links.items.map(({ id }) => id)).toEqual(expected);
            for (const group of ["attached", "available"]) {
              const candidates = await stack.call<Page<Row>>(
                200,
                `${target}/candidates?group=${group}&query=Shared%20phrase`,
                caller,
              );
              const ids = group === "attached" ? expected : [];
              expect(candidates.totalCount).toBe(ids.length);
              expect(candidates.items.map(({ id }) => id)).toEqual(ids);
            }
            await stack.post(
              `${target}/add`,
              { version: links.version, documentIds: [doc.id] },
              caller,
              404,
            );
          }
          await stack.call(404, `${path}/references`, caller);
          await stack.put(
            `${path}/home`,
            { version: 1, home: { kind: "project", projectId: project } },
            caller,
            404,
          );
          await stack.put(
            path,
            { version: 1, title: "Core edit", content: "Changed text" },
            caller,
            canRead ? 400 : 404,
          );
        }

        expect(await stack.call(200, path)).toMatchObject({
          revision: 1,
          content: "Published issue text.",
        });
      } finally {
        await stack.close();
      }
    },
  );
}
