import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ExportedDocument, ImportedDocuments } from "../src/core-documents/transfer";
import { documentsStack, type Doc, type DocumentsStack, type Versioned } from "./documents-stack";
import { testDatabase } from "./entra-stack";

type Results = typeof ImportedDocuments.Type;
type Bundle = typeof ExportedDocument.Type;
const imports = "/documents/imports";
const file = (path: string, content: string, revision = "r1") => ({
  source: { system: "docs-repo", path, revision },
  title: "Guide",
  content,
});
const project = (projectId: string) => ({ kind: "project", projectId });

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`document transfer on ${engine}`, () => {
    let stack: DocumentsStack;
    let home: ReturnType<typeof project>;
    let initiative: { kind: string; initiativeId: string };

    beforeAll(async () => {
      stack = await documentsStack(engine);
      const { id } = await stack.initiative("Documentation");
      initiative = { kind: "initiative", initiativeId: id };
      home = project((await stack.project("DOC", id)).id);
    });
    afterAll(() => stack?.close());

    const send = (files: object[], by = stack.lead, status = 200) =>
      stack.post<Results>(imports, { home, files }, by, status);
    const read = (id: string) => stack.call<Doc>(200, `/documents/${id}`, stack.viewer);
    const bundle = (id: string, query = "") =>
      stack.call<Bundle>(200, `/documents/${id}/export${query}`, stack.viewer);

    test("round trips linked files, preserving Markdown, references and destination authority", async () => {
      const type = await stack.post<Versioned>(
        "/document-types",
        { name: "Guide" },
        stack.admin,
        201,
      );
      const link = '[Setup](how/Set%20up.md#install "First")';
      const code = [
        "`" + link + "`",
        "```",
        link,
        "```",
        "\\" + link,
        "![image](how/Set%20up.md)",
        "[Outside](https://example.com/doc.md)",
        "[Missing](missing.md)",
        "[Top](#overview)",
      ].join("\n");
      const intro = {
        ...file("docs/start.md", code + "\n\n" + link + "\n\n[a]: how/Set%20up.md\n\n[Next][a]"),
        documentTypeId: type.id,
      };
      const setup = file("docs/how/Set up.md", "[Back](../start.md)\r\n");
      const results = await send([intro, setup]);
      expect(results.items.map(({ outcome }) => outcome)).toEqual(["created", "created"]);
      const first = results.items[0]!.documentId;
      const second = results.items[1]!.documentId;
      expect((await read(first)).content).toBe(
        code +
          `\n\n[Setup](/documents/${second}#install "First")\n\n[a]: /documents/${second}\n\n[Next][a]`,
      );
      expect((await read(second)).content).toBe(`[Back](/documents/${first})\n`);
      const exported = await bundle(first);
      expect(exported).toMatchObject({
        format: "markdown-v1",
        source: intro.source,
        title: intro.title,
        content: intro.content,
        revisionNumber: 1,
        documentId: first,
        documentType: { id: type.id, name: "Guide" },
        home: { kind: "project", id: home.projectId },
      });
      const back = await stack.tool<Bundle>(
        "subspace_export_document",
        { document: second },
        stack.viewer,
      );
      expect(back.content).toBe("[Back](../start.md)\n");
      const copied = await stack.tool<Results>(
        "subspace_import_documents",
        {
          home: initiative,
          files: [
            { ...exported, documentType: { ...exported.documentType, id: crypto.randomUUID() } },
            back,
          ],
        },
        stack.owner,
      );
      const copy = copied.items[0]!.documentId;
      expect(copy).not.toBe(first);
      expect(await read(copy)).toMatchObject({
        home: { id: initiative.initiativeId },
        documentType: { id: type.id },
        content: (await read(first)).content.replaceAll(second, copied.items[1]!.documentId),
      });
      expect((await send([exported])).items[0]?.outcome).toBe("unchanged");
    });

    test("export resolves moved links only after the target reaches the same home", async () => {
      const text = "[Setup](start.md)";
      const { items } = await send([file("moved/page.md", text), file("moved/start.md", "Ready")]);
      const page = items[0]!.documentId;
      const target = items[1]!.documentId;
      const move = (id: string) =>
        stack.put(`/documents/${id}/home`, { version: 1, home: initiative });
      await move(page);
      expect((await bundle(page)).content).toBe(`[Setup](/documents/${target})`);
      await move(target);
      expect((await bundle(page)).content).toBe(text);
    });

    test("rewrites only the live destination alongside identical quoted examples and images", async () => {
      const link = "[Setup](start.md)";
      const examples = [
        "> ~~~",
        "> " + link,
        "> ~~~",
        "",
        "- ~~~",
        "  " + link,
        "  ~~~",
        "",
        "| Step |",
        "| --- |",
        "| Start |",
        "    " + link,
        "",
        "![Setup][badge]",
        "",
        "[badge]: start.md",
        "",
      ].join("\n");
      const badge = "[![Build](start.md)]";
      const source = examples + "\n" + link + " " + badge + "(<start.md>)";
      const results = await send([
        file("samples/example.md", source),
        file("samples/start.md", "Ready"),
      ]);
      const page = results.items[0]!.documentId;
      const url = "/documents/" + results.items[1]!.documentId;
      expect((await read(page)).content).toBe(
        examples + "\n[Setup](" + url + ") " + badge + "(<" + url + ">)",
      );
      expect((await bundle(page)).content).toBe(source);
    });

    test("isolates live table links from code after tables inside quotes and lists", async () => {
      const sample = (target: string) =>
        [
          "> | Step |",
          "> | --- |",
          "> | [Setup](" + target + ") |",
          ">     [Setup](start.md)",
          "",
          "10. Steps",
          "",
          "    | Step |",
          "    | --- |",
          "    | [Setup](" + target + ") |",
          "        [Setup](start.md)",
          "",
          ">10. Steps",
          ">",
          ">     | Step |",
          ">     | --- |",
          ">        | [Setup](" + target + ") |",
          ">         [Setup](start.md)",
        ].join("\n");
      const source = sample("start.md");
      const { items } = await send([
        file("tables/page.md", source),
        file("tables/start.md", "Ready"),
      ]);
      const page = items[0]!.documentId;
      expect((await read(page)).content).toBe(sample("/documents/" + items[1]!.documentId));
      expect((await bundle(page)).content).toBe(source);
    });

    test("retries, no-op commits, stale replays and collisions preserve the correct published history", async () => {
      const first = file("status.md", "Initial");
      const { documentId } = (await send([first])).items[0]!;
      const repeat = file("status.md", "Initial", "r2");
      expect((await send([repeat])).items[0]).toMatchObject({
        documentId,
        revisionNumber: 1,
        outcome: "unchanged",
      });
      expect((await read(documentId)).version).toBe(1);
      const changed = file("status.md", "Next", "r3");
      expect((await send([changed])).items[0]).toMatchObject({
        documentId,
        revisionNumber: 2,
        outcome: "updated",
      });
      expect((await send([first])).items[0]?.outcome).toBe("unchanged");
      expect(await bundle(documentId, "?revisionNumber=1")).toMatchObject({
        content: first.content,
        source: repeat.source,
      });
      expect(await bundle(documentId)).toMatchObject({
        content: changed.content,
        source: changed.source,
      });
      const extra = file("extra.md", "[Existing](status.md)");
      await send([extra, { ...first, content: "Conflicting" }], stack.lead, 409);
      const retried = (await send([extra])).items[0]!;
      expect(retried.outcome).toBe("created");
      expect((await read(retried.documentId)).content).toBe(`[Existing](/documents/${documentId})`);
      await stack.put(
        `/documents/${documentId}`,
        { version: 2, title: "Local", content: "Edited" },
        stack.lead,
      );
      await send([file("status.md", "Remote", "r4")], stack.lead, 409);
      expect(await bundle(documentId)).toMatchObject({
        title: "Local",
        content: "Edited",
        source: { system: "subspace", revision: "3" },
      });
    });

    test("checks access before matching a source, validates paths and refuses archived targets", async () => {
      const item = file("private.md", "Private");
      const hidden = project((await stack.project("HID", null, stack.admin.id)).id);
      const payload = { home: hidden, files: [item] };
      const { items } = await stack.post<Results>(imports, payload);
      await stack.post(imports, payload, stack.lead, 404);
      await stack.call(404, `/documents/${items[0]!.documentId}/export`, stack.viewer);
      await stack.tool(
        "subspace_import_documents",
        { home, files: [item] },
        stack.contributor,
        403,
      );
      await send([item, item], stack.lead, 400);
      for (const path of ["../out.md", "/root.md", "dir//name.md", "dir\\file.md"])
        await send([file(path, "Invalid")], stack.lead, 400);
      const { documentId } = (await send([item])).items[0]!;
      expect(documentId).not.toBe(items[0]!.documentId);
      await stack.post(`/documents/${documentId}/archive`, undefined, stack.lead);
      await send([item], stack.lead, 409);
    });

    test("serialises simultaneous imports and validates local type mappings", async () => {
      const typed = {
        ...file("manual.md", "Example"),
        documentType: { id: crypto.randomUUID(), name: "Missing", isActive: true },
      };
      await send([typed], stack.lead, 400);
      const mapped = { ...typed, documentTypeId: null };
      const replies = await Promise.all([send([mapped]), send([mapped])]);
      expect(replies.map((reply) => reply.items[0]!.outcome).sort()).toEqual([
        "created",
        "unchanged",
      ]);
      expect(replies[0].items[0]!.documentId).toBe(replies[1].items[0]!.documentId);
    });

    test("keeps later imports private until a reviewer approves exactly that draft", async () => {
      await stack.put(
        `/document-review-policies/project/${home.projectId}`,
        { version: 0, mode: "home-managers" },
        stack.lead,
      );
      const initial = file("review.md", "Public");
      const { documentId } = (await send([initial])).items[0]!;
      const change = file("review.md", "For review", "r2");
      expect((await send([change])).items[0]).toMatchObject({
        documentId,
        draftNumber: 1,
        outcome: "drafted",
        revisionNumber: 1,
      });
      expect((await send([change])).items[0]).toMatchObject({
        draftNumber: 1,
        outcome: "unchanged",
      });
      expect(await bundle(documentId)).toMatchObject({
        content: initial.content,
        source: initial.source,
      });
      const requests = `/documents/${documentId}/review-requests`;
      await stack.post(requests, { draftNumber: 1 }, stack.lead);
      await send([file("review.md", initial.content, "revert")], stack.lead, 409);
      await stack.post(
        `${requests}/verdicts`,
        { draftNumber: 1, decision: "request-changes", feedback: "Recheck this." },
        stack.admin,
      );
      expect((await send([change])).items[0]).toMatchObject({
        draftNumber: null,
        outcome: "unchanged",
      });
      const next = file("review.md", change.content, "r3");
      expect((await send([next])).items[0]).toMatchObject({ draftNumber: 2, outcome: "drafted" });
      await stack.post(requests, { draftNumber: 2 }, stack.lead);
      await stack.post(
        `${requests}/verdicts`,
        { draftNumber: 2, decision: "approve" },
        stack.admin,
      );
      expect(await bundle(documentId)).toMatchObject({
        content: change.content,
        source: next.source,
        revisionNumber: 2,
      });
      expect((await send([next])).items[0]).toMatchObject({
        draftNumber: null,
        outcome: "unchanged",
        revisionNumber: 2,
      });
    });
  });
}
