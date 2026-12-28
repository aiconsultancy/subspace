import { describe, expect, it } from "vitest";

import { call } from "@/test/mock-requests.ts";
import { adminPages } from "./admin-pages.ts";

import type { Me } from "@/integrations/identity/types.ts";

describe("the administration pages", () => {
  // `AdminHeader` finds a page's tab by its title, so a repeated one would mark another page's tab.
  it("each have their own title", async () => {
    const { body: me } = await call<Me>("/me");
    const titles = adminPages(me).map(({ title }) => title);

    expect(titles).toStrictEqual([...new Set(titles)]);
  });
});
