import { describe, expect, it } from "vitest";

import { updatesByProject } from "@/mocks/fixtures/project-updates.ts";
import { call } from "@/test/mock-requests.ts";

import type { ProjectUpdate } from "@/integrations/project-updates/types.ts";

const [latest] = updatesByProject["WEB"] ?? [];

async function latestUpdate(query: string) {
  const { body } = await call<{ items: readonly ProjectUpdate[] }>(
    `/projects/WEB/updates?limit=1${query}`,
  );

  return body.items[0];
}

describe("the project updates mock", () => {
  it.each(["", "&includeContent=true"])(
    "sends an update with its text for the query %j",
    async (query) => {
      await expect(latestUpdate(query)).resolves.toStrictEqual(latest);
    },
  );

  it("leaves the text out when the request says so", async () => {
    await expect(latestUpdate("&includeContent=false")).resolves.toStrictEqual({
      ...latest,
      body: null,
      contentIncluded: false,
    });
  });
});
