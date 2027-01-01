/**
 * The reads of single records, made under the person's access. When that
 * access changes they are reset, not only refreshed: a page opened after
 * the change shows none of them until the API has answered again, so a
 * record the person can no longer read never renders from the cache. An
 * ordinary refresh still keeps the last good data.
 */
import { channelKeys } from "@/integrations/channels/keys.ts";
import { decisionReads } from "@/integrations/decisions/read-keys.ts";
import { documentReads } from "@/integrations/documents/read-keys.ts";
import { crewReads } from "@/integrations/fleets/read-keys.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { issueReads } from "@/integrations/issues/read-keys.ts";
import { peopleKeys } from "@/integrations/people/keys.ts";
import { projectReads } from "@/integrations/projects/read-keys.ts";
import { refKeys } from "@/integrations/refs/keys.ts";
import { clearMermaidCache } from "@/lib/markdown/mermaid-reset.ts";

const recordReads = [
  initiativeKeys.all,
  // Resolved key tiles, with the records they name.
  refKeys.all,
  issueReads,
  channelKeys.all,
  crewReads,
  decisionReads,
  documentReads,
  // Who reaches a project or an initiative.
  peopleKeys.lists,
  // A project's own reads, its documents among them.
  projectReads.perProject,
  projectReads.documentTypes,
] as const;

/** The part of the query client that forgets reads. */
interface ReadCache {
  readonly resetQueries: (filters: {
    readonly queryKey: readonly unknown[];
  }) => Promise<void>;
}

/** Forgets every record read under the access that just changed. */
export function forgetRecordReads(queryClient: ReadCache) {
  for (const queryKey of recordReads)
    void queryClient.resetQueries({ queryKey });

  clearMermaidCache();
}

/** Keep the last 100 catalogue steps, and the pages whose child pages show, across visits to the document reader. */
export function createCatalogueTrail() {
  const pages = new Map<string, string | null>();
  const open = new Set<string>();
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) listener();
  }

  return {
    /** Undefined means unknown, null means first page, a string is an opaque cursor. */
    previous: (key: string) => pages.get(key),
    remember(key: string, previous: string | null) {
      pages.delete(key);
      pages.set(key, previous);

      if (pages.size > 100) {
        const oldest = pages.keys().next();

        if (!oldest.done) pages.delete(oldest.value);
      }

      notify();
    },
    /** Whether a document's child pages show in the tree. */
    isOpen: (documentId: string) => open.has(documentId),
    setOpen(documentId: string, next: boolean) {
      if (next) open.add(documentId);
      else open.delete(documentId);

      notify();
    },
    clear: () => {
      pages.clear();
      open.clear();
      notify();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
}
