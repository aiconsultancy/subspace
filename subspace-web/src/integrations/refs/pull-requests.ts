import type { ApiClient } from "@/lib/api/client.ts";
import type { PullRequestCard } from "./types.ts";

/** The most references one call of `POST /resolve` takes. */
const callLimit = 50;

interface Call {
  readonly references: Set<string>;
  readonly cards: Promise<ReadonlyMap<string, PullRequestCard | null>>;
}

function createReader(api: ApiClient) {
  let next: Call | null = null;

  async function send(references: ReadonlySet<string>) {
    // The tiles of one render ask in the same task, so their call waits for its end.
    const { promise, resolve } = Promise.withResolvers<undefined>();

    setTimeout(resolve, 0);
    await promise;

    if (next?.references === references) next = null;

    const { items } = await api.unwrap(
      api.client.POST("/api/v1/resolve", {
        body: { references: [...references] },
      }),
    );

    return new Map(
      items.map((item) => [
        item.reference,
        item.kind === "pullRequest" ? item.pullRequest : null,
      ]),
    );
  }

  async function read(reference: string) {
    if (next === null || next.references.size === callLimit) {
      const references = new Set<string>();

      next = { references, cards: send(references) };
    }

    next.references.add(reference);

    const cards = await next.cards;

    return cards.get(reference) ?? null;
  }

  return read;
}

const readers = new WeakMap<ApiClient, ReturnType<typeof createReader>>();

/**
 * One pull request by its `owner/name#number`, or null when Subspace does
 * not know it. References asked for together share one call.
 */
export async function readPullRequest(api: ApiClient, reference: string) {
  const reader = readers.get(api) ?? createReader(api);

  readers.set(api, reader);

  return reader(reference);
}
