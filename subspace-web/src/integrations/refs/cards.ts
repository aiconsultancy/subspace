import { cachedIdentity } from "@/integrations/identity/queries.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { ReferenceCard } from "./types.ts";

/** The most references one call of `POST /resolve` takes. */
export const cardCallLimit = 50;

interface Call {
  readonly references: Set<string>;
  readonly cards: Promise<ReadonlyMap<string, ReferenceCard>>;
}

/** The call each client is still filling. */
const filling = new WeakMap<ApiClient, Call>();

/**
 * Whether the signed-in API resolves issues, decisions and documents to
 * cards. An earlier API resolves only pull requests, so read each of the
 * others through its own endpoint there.
 */
export function servesReferenceCards(queryClient: QueryClient) {
  return (
    cachedIdentity(queryClient)?.me.features.includes("referenceCards") === true
  );
}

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

  return new Map(items.map((item) => [item.reference, item]));
}

/** The card for one reference. References asked for together share one call. */
async function readCard(api: ApiClient, reference: string) {
  let call = filling.get(api);

  if (call === undefined || call.references.size === cardCallLimit) {
    const references = new Set<string>();

    call = { references, cards: send(api, references) };
    filling.set(api, call);
  }

  call.references.add(reference);

  const cards = await call.cards;

  return cards.get(reference);
}

/*
 * Each reader gives null for a record that does not exist for the person, and
 * undefined when the answer has no card of that kind. That is how an earlier API
 * answers, and in an upgrade it can still do so after a newer replica's `/me`
 * promised cards. The caller then reads the record in full.
 */

/** An issue by its key. */
export async function readIssueCard(api: ApiClient, key: string) {
  const card = await readCard(api, key);

  return card?.kind === "issue" ? card.issue : undefined;
}

/** A decision by its identifier or UUID. */
export async function readDecisionCard(api: ApiClient, reference: string) {
  const card = await readCard(api, reference);

  return card?.kind === "decision" ? card.decision : undefined;
}

/** A document by its reference. */
export async function readDocumentCard(api: ApiClient, reference: string) {
  const card = await readCard(api, reference);

  return card?.kind === "document" ? card.document : undefined;
}

/** A pull request by its `owner/name#number`, or null when Subspace does not know it. */
export async function readPullRequest(api: ApiClient, reference: string) {
  const card = await readCard(api, reference);

  return card?.kind === "pullRequest" ? card.pullRequest : null;
}
