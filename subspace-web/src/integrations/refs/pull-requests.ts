import type { ApiClient } from "@/lib/api/client.ts";
import type { PullRequestCard } from "./types.ts";

/** The most references one call of `POST /resolve` takes. */
const callLimit = 50;

interface Call {
  readonly references: Set<string>;
  readonly cards: Promise<ReadonlyMap<string, PullRequestCard | null>>;
}

/** The call each client is still filling. */
const filling = new WeakMap<ApiClient, Call>();

async function send(api: ApiClient, references: ReadonlySet<string>) {
  // The tiles of one render ask in the same task, so their call waits for its end.
  const { promise, resolve } = Promise.withResolvers<undefined>();

  setTimeout(resolve, 0);
  await promise;

  if (filling.get(api)?.references === references) filling.delete(api);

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

/**
 * One pull request by its `owner/name#number`, or null when Subspace does
 * not know it. References asked for together share one call.
 */
export async function readPullRequest(api: ApiClient, reference: string) {
  let call = filling.get(api);

  if (call === undefined || call.references.size === callLimit) {
    const references = new Set<string>();

    call = { references, cards: send(api, references) };
    filling.set(api, call);
  }

  call.references.add(reference);

  const cards = await call.cards;

  return cards.get(reference) ?? null;
}
