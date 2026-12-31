import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import { invalidateDesignProposals } from "./design-cache.ts";
import { issueKeys } from "./keys.ts";

describe("invalidateDesignProposals", () => {
  it("starts a first read again at once for each change, without waiting for others", () => {
    const client = new QueryClient();

    const queryFn = vi
      .fn<() => Promise<string>>()
      .mockReturnValue(Promise.withResolvers<string>().promise);

    const observer = new QueryObserver(client, {
      queryKey: issueKeys.designProposals("issue-1"),
      queryFn,
    });

    const leave = observer.subscribe(() => {});

    invalidateDesignProposals(client, "issue-1");
    invalidateDesignProposals(client, "issue-1");

    expect(queryFn).toHaveBeenCalledTimes(3);
    expect(client.isFetching()).toBe(1);
    leave();
  });
});
