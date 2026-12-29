import { describe, expect, it } from "vitest";

import { call } from "@/test/mock-requests.ts";

describe("Issue designs and images", () => {
  it.each(["images", "documents"])(
    "pages %s within the issue and enforces the page size",
    async (area) => {
      const route = `/issues/PLAT-12/${area}?includeArchived=true&limit=`;

      const { body } = await call<{
        items: unknown[];
        nextCursor: string | null;
      }>(`${route}1`);

      expect(body.items).toHaveLength(1);
      expect(body.nextCursor).not.toBeNull();
      expect((await call(`${route}201`)).status).toBe(400);
      expect((await call(`/issues/PLAT-999/${area}`)).status).toBe(404);
    },
  );
});
