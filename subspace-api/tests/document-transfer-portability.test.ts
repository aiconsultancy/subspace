import { expect, test } from "bun:test";
import type { ExportedDocument, ImportedDocuments } from "../src/core-documents/transfer";
import { documentsStack, type DocumentsStack } from "./documents-stack";
import { testDatabase } from "./entra-stack";

async function importFiles(stack: DocumentsStack, files: object[]) {
  const { id } = await stack.initiative("Handbook");
  const input = { home: { kind: "initiative", initiativeId: id }, files };
  return (await stack.post<typeof ImportedDocuments.Type>("/documents/imports", input)).items;
}

async function exportFiles(stack: DocumentsStack, files: typeof ImportedDocuments.Type.items) {
  return Promise.all(
    files.map(({ documentId }) =>
      stack.call<typeof ExportedDocument.Type>(200, `/documents/${documentId}/export`),
    ),
  );
}

test.skipIf(!testDatabase)(
  "a linked Markdown bundle travels from SQLite to PostgreSQL and back",
  async () => {
    const sqlite = await documentsStack("sqlite");
    try {
      const postgres = await documentsStack("postgres");
      try {
        const files = [
          {
            title: "Plan",
            content: "See [notes](notes.md).",
            source: { system: "git", path: "plan.md", revision: "abc" },
          },
          {
            title: "Notes",
            content: "[Plan](plan.md)",
            source: { system: "git", path: "notes.md", revision: "abc" },
          },
        ];
        const first = await exportFiles(sqlite, await importFiles(sqlite, files));
        const second = await exportFiles(postgres, await importFiles(postgres, first));
        const third = await exportFiles(sqlite, await importFiles(sqlite, second));
        for (const bundle of [first, second, third]) {
          expect(bundle).toMatchObject(files);
          expect(bundle.map((f) => f.revisionNumber)).toEqual([1, 1]);
        }
        expect(new Set([...first, ...second, ...third].map((f) => f.documentId)).size).toBe(6);
      } finally {
        await postgres.close();
      }
    } finally {
      await sqlite.close();
    }
  },
  60000,
);
