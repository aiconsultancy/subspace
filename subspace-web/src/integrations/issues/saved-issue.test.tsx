import { act, renderHook, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { dropRefreshes } from "@/integrations/live/refresh.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { useArchiveIssue, useEditIssue } from "./mutations.ts";
import { issueQuery, useIssue } from "./queries.ts";

import type { ReactNode } from "react";

const path = "*/api/v1/issues/PLAT-31";

/** An open issue, every title it has shown, and the ends of its later reads, which the test calls. */
async function openIssue() {
  const services = createTestServices();
  const { api, queryClient } = services;

  onTestFinished(() => {
    dropRefreshes(queryClient);
  });
  await signInAs(services);
  const query = issueQuery(api, "PLAT-31");
  const issue = await queryClient.query(query);
  const reads: (() => void)[] = [];
  const titles = [issue.title];
  let stored = issue;

  /** Saves the issue; somebody else changes it before the answer arrives. */
  const save = () => {
    const mine = { ...issue, title: "Mine", version: issue.version + 1 };

    stored = { ...mine, title: "Theirs", version: mine.version + 1 };

    return HttpResponse.json(mine);
  };

  server.use(
    http.get(path, async () => {
      const answer = HttpResponse.json(stored);
      const held = Promise.withResolvers<undefined>();

      reads.push(() => {
        held.resolve(undefined);
      });
      await held.promise;

      return answer;
    }),
    http.patch(path, save),
    http.post(`${path}/archive`, save),
  );

  const { result } = renderHook(
    () => {
      const { title } = useIssue("PLAT-31").data ?? issue;

      if (title !== titles.at(-1)) titles.push(title);

      return {
        edit: useEditIssue("PLAT-31"),
        archive: useArchiveIssue("PLAT-31"),
      };
    },
    {
      wrapper: ({ children }: { readonly children: ReactNode }) => (
        <AppProviders services={services}>{children}</AppProviders>
      ),
    },
  );

  return {
    issue,
    titles,
    reads,
    writes: result,
    /** Begins a read, which has the issue as it is now. */
    read: async () => {
      void queryClient.refetchQueries({ queryKey: query.queryKey });
      await waitFor(() => {
        expect(reads).toHaveLength(1);
      });
    },
  };
}

describe("an issue that is saved while an older read of it is under way", () => {
  it.each(["edit", "archive"] as const)(
    "goes from what the %s saved to a later change, and never back",
    async (kind) => {
      const { issue, titles, reads, writes, read } = await openIssue();

      const { edit, archive } = writes.current;

      const save = {
        edit: async () =>
          edit.mutateAsync({ title: "Mine", version: issue.version }),
        archive: async () => archive.mutateAsync(issue.version),
      };

      await act(async () => {
        await read();
        await save[kind]();
      });
      await waitFor(() => {
        expect(titles).toStrictEqual([issue.title, "Mine"]);
      });

      // The older read ends first, and the one that the save asked for after it.
      reads[0]?.();
      await waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      reads[1]?.();
      await waitFor(() => {
        expect(titles.length).toBeGreaterThan(2);
      });
      expect(titles).toStrictEqual([issue.title, "Mine", "Theirs"]);
    },
  );
});
