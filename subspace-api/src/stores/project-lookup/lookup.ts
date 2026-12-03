import type { projects, users } from "../../schema";
import { isUuid } from "../../validation";

/** The project a reference names, with its lead, as every backend returns them. */
export type ProjectLookup = {
  readonly project: typeof projects.$inferSelect;
  readonly lead: typeof users.$inferSelect;
};

/** A project reference names it by ID in any UUID letter case, or otherwise by its upper-case key. */
export type ProjectReference =
  | { readonly kind: "id"; readonly id: string }
  | { readonly kind: "key"; readonly key: string };

export function projectReference(reference: string): ProjectReference {
  return isUuid(reference)
    ? { kind: "id", id: reference.toLowerCase() }
    : { kind: "key", key: reference.toUpperCase() };
}
