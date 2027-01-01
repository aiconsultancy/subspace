import { act, renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { failNext } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { createPageServices } from "@/test/services.ts";

import { useProjectPeople } from "./queries.ts";

import type { ReactNode } from "react";
import type { Services } from "@/app/services.ts";

/** The people of the projects, as a page that can choose others shows them. */
async function showPeople(projectKeys: readonly string[]) {
  const services = await createPageServices();

  const { result, rerender } = renderHook(
    (keys: readonly string[]) => useProjectPeople(keys, true).users,
    {
      initialProps: projectKeys,
      wrapper: ({ children }: { readonly children: ReactNode }) => (
        <AppProviders services={services}>{children}</AppProviders>
      ),
    },
  );

  const settled = async () => {
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
  };

  await settled();

  return { services, result, choose: rerender, settled };
}

/** As the shell does when access changes, before the projects are known again. */
function changeAccess({ accessResets, queryClient }: Services) {
  act(() => {
    accessResets.run();
    void queryClient.invalidateQueries();
  });
}

/** Holds every people list back until the returned function is called. */
function holdPeople() {
  const { promise, resolve } = Promise.withResolvers<void>();

  onTestFinished(() => {
    resolve();
  });
  server.use(
    http.get("*/api/v1/users", async () => {
      await promise;
    }),
  );

  return resolve;
}

/** Cuts off the batch that names the project. Returns the projects whose own list is read. */
function cutOffBatchOf(key: string) {
  const own: string[] = [];

  server.use(
    http.get("*/api/v1/users", ({ request }) => {
      const { searchParams } = new URL(request.url);
      const cutOff = searchParams.getAll("projectKeys").includes(key);
      own.push(...searchParams.getAll("project"));

      return HttpResponse.json({
        items: [],
        nextCursor: cutOff ? "more" : null,
      });
    }),
  );

  return own;
}

describe("the people of the chosen projects", () => {
  it("asks project by project only for the batch that the page cap cuts off", async () => {
    const keys = Array.from({ length: 102 }, (_, index) => `P${1000 + index}`);
    const own = cutOffBatchOf("P1100");
    await showPeople(keys);

    expect(own).toStrictEqual(["P1100", "P1101"]);
  });

  it("stay until the list of other projects answers", async () => {
    const { result, choose, settled } = await showPeople(["PLAT", "MOB"]);
    const before = result.current;
    const release = holdPeople();
    choose(["LEG"]);

    expect(before.length).toBeGreaterThan(1);
    expect(result.current).toStrictEqual(before);

    release();
    await settled();
    expect(result.current.length).toBeLessThan(before.length);
  });

  it("stay when the list of other projects fails", async () => {
    const { result, choose, settled } = await showPeople(["PLAT", "MOB"]);
    const before = result.current;
    failNext({ status: 422, path: "/api/v1/users", method: "GET" });
    choose(["LEG"]);
    await settled();

    expect(before.length).toBeGreaterThan(1);
    expect(result.current).toStrictEqual(before);
  });

  it("go at once when access changes", async () => {
    const { services, result, choose } = await showPeople(["PLAT", "MOB"]);
    expect(result.current).not.toStrictEqual([]);
    holdPeople();
    changeAccess(services);

    expect(result.current).toStrictEqual([]);
    choose(["LEG"]);
    expect(result.current).toStrictEqual([]);
  });

  it("stay away when the read after an access change fails", async () => {
    const { services, result, choose, settled } = await showPeople([
      "PLAT",
      "MOB",
    ]);

    expect(result.current).not.toStrictEqual([]);
    failNext({ status: 422, path: "/api/v1/users", method: "GET" });
    changeAccess(services);
    await settled();

    expect(result.current).toStrictEqual([]);
    holdPeople();
    choose(["LEG"]);
    expect(result.current).toStrictEqual([]);
  });
});
