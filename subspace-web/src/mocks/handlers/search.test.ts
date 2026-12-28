import { describe, expect, it } from "vitest";

import { setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";

import type { SearchResults } from "@/integrations/search/types.ts";

async function documentsFound(query = "") {
  const { body } = await call<SearchResults>(
    `/search?q=principles&types=documents${query}`,
  );

  return body.documents?.items.map(({ title }) => title);
}

describe("mock search", () => {
  it("finds an initiative's document for people in the initiative", async () => {
    await expect(documentsFound()).resolves.toStrictEqual([
      "Launch principles",
    ]);
    setPersona("one-project");
    await expect(documentsFound()).resolves.toStrictEqual([]);
  });

  it("leaves out an initiative's document when a project is asked for", async () => {
    await expect(documentsFound("&project=PLAT")).resolves.toStrictEqual([]);
  });
});
