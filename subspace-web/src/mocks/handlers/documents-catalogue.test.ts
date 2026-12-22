import { describe, expect, it } from "vitest";

import { setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";

import type { ProjectIssueDocumentSummary } from "@/integrations/documents/types.ts";

type Page = { items: ProjectIssueDocumentSummary[]; nextCursor: string | null };

describe("mock document catalogue", () => {
  it("searches issue document references in a readable project and applies the page limit", async () => {
    const first = await call<Page>(
      "/projects/PLAT/issue-documents?q=PLAT-12&limit=1",
    );

    expect(first).toMatchObject({
      status: 200,
      body: { items: [{ issueReference: "PLAT-12" }], nextCursor: "1" },
    });

    const next = await call<Page>(
      "/projects/PLAT/issue-documents?q=PLAT-12&limit=1&cursor=1",
    );

    expect(next.body.items).toHaveLength(1);
    expect(next.body.items[0]?.reference).not.toBe(
      first.body.items[0]?.reference,
    );
    expect(next.body.nextCursor).toBeNull();
    expect((await call("/projects/PLAT/issue-documents?limit=0")).status).toBe(
      400,
    );
  });

  it("rejects a project outside this person's access", async () => {
    setPersona("viewer");

    expect((await call("/projects/MOB/issue-documents")).status).toBe(404);
  });
});
