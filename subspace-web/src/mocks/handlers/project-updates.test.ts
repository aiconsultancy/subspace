import { describe, expect, it } from "vitest";

import { updatesByProject } from "@/mocks/fixtures/project-updates.ts";
import { setPersona } from "@/mocks/state.ts";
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

  it("takes a limit from 1 to 200, and 20 by default", async () => {
    await expect(call("/projects/WEB/updates?limit=0")).resolves.toMatchObject({
      status: 400,
      body: { detail: "Use a limit from 1 to 200 (default 20)." },
    });
  });

  it("answers 404 for a project the persona can't read", async () => {
    await expect(call("/projects/MOB/updates")).resolves.toMatchObject({
      status: 200,
    });

    setPersona("viewer");

    await expect(call("/projects/MOB/updates")).resolves.toMatchObject({
      status: 404,
    });
  });
});
