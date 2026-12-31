import type { RefKind } from "@/lib/refs/ref-pattern.ts";

/** Query keys for resolved keys. */
export const refKeys = {
  all: ["refs"] as const,
  decisions: ["refs", "decision"] as const,
  pullRequests: ["refs", "pullRequest"] as const,
  ref: (kind: RefKind, key: string) => ["refs", kind, key] as const,
};
