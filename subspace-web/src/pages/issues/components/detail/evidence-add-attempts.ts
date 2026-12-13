import type { Services } from "@/app/services.ts";
import type { AddAttempt } from "@/integrations/issues/evidence-retry.ts";
import type { StagedFile } from "@/pages/issues/components/files/use-pending-issue-files.ts";

/** An Add whose outcome is not known yet: its retry key, fields and staged screenshots. */
export interface UnresolvedAdd {
  readonly attempt: AddAttempt;
  readonly staged: readonly StagedFile[];
}

const stores = new WeakMap<Services, Map<string, UnresolvedAdd>>();

/**
 * Unresolved Adds by issue UUID, outside any editor, so leaving the issue mid-save and
 * opening its editor again retries the same key instead of creating a second entry.
 * They hold the person's draft, so every session or access change forgets them.
 */
function storeFor(services: Services) {
  const existing = stores.get(services);

  if (existing !== undefined) return existing;

  const store = new Map<string, UnresolvedAdd>();

  stores.set(services, store);
  services.accessResets.register(() => {
    store.clear();
  });

  return store;
}

export function unresolvedAdd(services: Services, issueId: string) {
  return storeFor(services).get(issueId);
}

export function holdUnresolvedAdd(
  services: Services,
  issueId: string,
  add: UnresolvedAdd,
) {
  storeFor(services).set(issueId, add);
}

/**
 * Settles the attempt with this key. Returns false when another editor already settled it,
 * so only one of them sends the staged screenshots.
 */
export function settleUnresolvedAdd(
  services: Services,
  issueId: string,
  idempotencyKey: string | undefined,
) {
  const store = storeFor(services);

  if (store.get(issueId)?.attempt.idempotencyKey !== idempotencyKey)
    return false;

  store.delete(issueId);

  return true;
}
