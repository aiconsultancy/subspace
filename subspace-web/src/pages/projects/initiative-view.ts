/** Wording for the initiative page: roles, where they come from, project counts. */
import type { InitiativeAccess } from "@/integrations/identity/types.ts";

const roleNames = {
  viewer: "Viewer",
  contributor: "Contributor",
  owner: "Owner",
} as const;

/** "Viewer", "Contributor" or "Owner"; null when the access has no role. */
export function roleName(access: InitiativeAccess | null | undefined) {
  return access?.role ? roleNames[access.role] : null;
}

/**
 * Where the person's role on an initiative comes from: "set here", "from
 * Platform launch", "as its owner", "as owner of Platform launch". Null
 * when there is no role or the source is one the page does not explain.
 */
export function roleSource(
  access: InitiativeAccess | null | undefined,
  initiativeId: string,
  nameOf: (id: string) => string | undefined,
) {
  if (!access?.role) return null;

  const from = access.fromInitiativeId;
  const elsewhere = from !== null && from !== initiativeId;
  const named = elsewhere ? nameOf(from) : undefined;

  switch (access.source) {
    case "direct": {
      return "set here";
    }

    case "inherited": {
      return named === undefined
        ? "from an initiative above this one"
        : `from ${named}`;
    }

    case "owner": {
      if (!elsewhere) return "as its owner";

      return named === undefined
        ? "as owner of an initiative above this one"
        : `as owner of ${named}`;
    }

    case "fleet":
    case "organisation":
    case "organisationAdmin": {
      return null;
    }
  }
}

/** "no projects yet", "1 project", "3 projects". */
export function projectCount(count: number) {
  if (count === 0) return "no projects yet";

  return count === 1 ? "1 project" : `${count} projects`;
}

/** "A", "A and B", "A, B and C". */
export function listNames(names: readonly string[]) {
  if (names.length <= 1) return names.join("");

  return `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

/** The projects list's description: by initiative membership, or the whole organisation. */
export function listDescription(scoped: boolean) {
  return scoped
    ? "Projects in the initiatives you belong to."
    : "Projects across the organisation.";
}
