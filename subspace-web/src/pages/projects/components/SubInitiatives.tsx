import {
  panelClass,
  panelHeadingClass,
} from "@/components/patterns/classes.ts";
import { Link } from "@tanstack/react-router";

import { Icon } from "@/components/patterns/Icon.tsx";

import { projectCount, roleName } from "@/pages/projects/initiative-view.ts";

import type { Initiative } from "@/integrations/initiatives/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface SubInitiativesProps {
  readonly parent: Initiative;
  /** Every readable initiative. */
  readonly initiatives: readonly Initiative[];
  /** Every readable project, to count each child's own. */
  readonly projects: readonly Project[];
  /** Show the person's role on each (not for administrators). */
  readonly showRoles: boolean;
}

const collator = new Intl.Collator("en-GB", { sensitivity: "base" });

/** The readable initiatives directly under one, by name; hidden when there are none. */
export function SubInitiatives({
  parent,
  initiatives,
  projects,
  showRoles,
}: SubInitiativesProps) {
  const children = initiatives
    .filter((initiative) => initiative.parentId === parent.id)
    .toSorted((a, b) => collator.compare(a.name, b.name));

  if (children.length === 0) return null;

  return (
    <section
      aria-labelledby="sub-initiatives-heading"
      className={`${panelClass} mt-4`}
    >
      <h2 id="sub-initiatives-heading" className={`${panelHeadingClass} mb-3`}>
        Sub-initiatives
      </h2>
      <ul>
        {children.map((child) => {
          const count = projects.filter(
            (project) => project.initiativeId === child.id && !project.archived,
          ).length;

          const role = showRoles ? roleName(child.access) : null;

          return (
            <li key={child.id} className="border-t border-line">
              <Link
                to="/projects"
                search={{ initiative: child.id }}
                className="group flex items-center gap-2 rounded-sm py-2.5 text-[13px] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
              >
                <Icon
                  name="initiative"
                  className="shrink-0 text-muted-foreground"
                />
                <span className="group-hover:underline">
                  <b className="font-semibold text-strong">{child.name}</b>
                  {` · ${projectCount(count)}`}
                  {role === null ? null : ` · ${role}`}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
