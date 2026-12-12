import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import {
  evidenceEntryWasRemoved,
  issueEvidenceQuery,
  updateIssueEvidence,
} from "./evidence-cache.ts";

import type { IssueEvidence } from "./types.ts";

describe("issue evidence cache", () => {
  it("keeps a removed entry marked until a complete read lists it again", async () => {
    const key = "PLAT-31";
    const route = `*/api/v1/issues/${key}/evidence`;
    const services = createTestServices();
    const { queryClient } = services;
    const entry = issueEvidenceEntry;
    let items: readonly IssueEvidence[] = [entry];
    let nextCursor: string | null = null;

    const list = http.get(route, () =>
      HttpResponse.json({ items, nextCursor }),
    );

    server.use(list);
    await signInAs(services);

    const read = () =>
      queryClient.query({ ...issueEvidenceQuery(services, key), staleTime: 0 });

    const wasRemoved = () =>
      evidenceEntryWasRemoved(queryClient, key, entry.id);

    await read();

    items = [];
    nextCursor = "next";
    await read();

    nextCursor = null;
    await read();
    expect(wasRemoved()).toBe(true);

    items = [entry];
    nextCursor = "next";
    await read();
    expect(wasRemoved()).toBe(true);

    updateIssueEvidence(services, key, () => [entry]);
    server.use(http.get(route, () => new HttpResponse(null, { status: 503 })));
    await expect(read()).rejects.toMatchObject({ kind: "unavailable" });
    expect(wasRemoved()).toBe(true);

    nextCursor = null;
    server.use(list);
    await read();
    expect(wasRemoved()).toBe(false);
  });
});
