import { Breadcrumbs } from "@/components/patterns/Breadcrumbs.tsx";

import type { Initiative } from "@/integrations/initiatives/types.ts";

export interface InitiativeCrumbsProps {
  readonly initiative: Initiative;
  /** A readable initiative's name by ID; ancestors the person cannot read are left out. */
  readonly nameOf: (id: string) => string | undefined;
}

/** A sub-initiative's trail: each readable ancestor, then the initiative. Nothing at the top level. */
export function InitiativeCrumbs({
  initiative,
  nameOf,
}: InitiativeCrumbsProps) {
  const ancestors = initiative.path.filter(
    (item) => nameOf(item.id) !== undefined,
  );

  return (
    <Breadcrumbs
      items={[
        { label: "Initiatives", to: "/initiatives" },
        ...ancestors.map((item) => ({
          label: item.name,
          to: "/projects",
          search: { initiative: item.id },
        })),
        { label: initiative.name },
      ]}
    />
  );
}
