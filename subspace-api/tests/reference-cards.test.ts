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
type Issue = Versioned & { identifier: string };

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`reference cards on ${engine}`, () => {
    let stack: DocumentsStack;
    let nav: string;
    let hidden: string;

    const resolve = async (references: readonly string[], by?: Caller) =>
      (await stack.post<Cards>("/resolve", { references }, by)).items;
    const createIssue = (projectId: string, title: string, input = {}) =>
      stack.post<Issue>(
        "/issues",
        { projectId, title, summary: `About ${title}`, ...input },
        stack.admin,
        201,
      );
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
    }, 30_000);
    afterAll(() => stack?.close());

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

    test("read 20 uploads with the statements that one takes", async () => {
      const references: string[] = [];
      for (let made = 0; made < 20; made++)
        references.push(await upload((await createIssue(nav, `Counted ${made}`)).id));
      const count = async (batch: readonly string[]) => {
        stack.statements();
        const cards = await resolve(batch, stack.viewer);
        expect(cards.map(({ status }) => status)).toEqual(batch.map(() => "available"));
        return stack.statements().length;
      };
      const all = await count(references);
      expect(all).toBe(await count(references.slice(0, 1)));
      expect(all).toBeLessThanOrEqual(7);
    }, 30_000);
  });
}
