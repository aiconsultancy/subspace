import type { RefKind } from "@/lib/refs/ref-pattern.ts";

/** Query keys for resolved issue, decision and document keys. */
export const refKeys = {
  all: ["refs"] as const,
  kind: (kind: RefKind) => ["refs", kind] as const,
  ref: (kind: RefKind, key: string) => ["refs", kind, key] as const,
};
