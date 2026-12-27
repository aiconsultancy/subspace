import { Link, useLocation } from "@tanstack/react-router";
import { useEffect } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { textLinkClass } from "@/components/patterns/classes.ts";
import { roleNames } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

import type { Project } from "@/integrations/projects/types.ts";

const sources: Record<NonNullable<Project["access"]>["source"], string> = {
  direct: "Direct project grant",
  inherited: "Inherited from an initiative",
  organisation: "Organisation access",
  organisationAdmin: "Organisation administrator",
  fleet: "Fleet access",
};

interface Props {
  readonly editable: boolean;
  readonly project: Project;
  readonly sections: readonly { id: string; label: string }[];
}

export function SettingsNavigation({ editable, project, sections }: Props) {
  const { me } = useIdentity();
  const { access } = project;
  const hash = useLocation({ select: (location) => location.hash });

  // The target may mount after the router tries to scroll on a direct visit.
  const target =
    hash === "access" && access
      ? "access"
      : sections.find(({ id }) => id === hash)?.id;

  useScrollToSection(target);

  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex flex-wrap gap-x-4 gap-y-2 empty:hidden">
        {access ? (
          <p
            id="access"
            className="scroll-mt-20 text-muted-foreground max-lg:scroll-mt-36"
          >
            <span className="font-medium text-strong">Your access</span>
            {" · "}
            {access.role ? `${roleNames[access.role]} · ` : null}
            {sources[access.source]}
          </p>
        ) : null}
        {me.isAdmin && project.initiativeId ? (
          <Link
            to="/admin/access"
            search={{ initiative: project.initiativeId }}
            className={textLinkClass}
          >
            Initiative access
          </Link>
        ) : null}
        {me.isAdmin &&
        access?.canManageMembers &&
        me.features.includes("projectMembershipRoles") ? (
          <Link
            to="/admin/people"
            search={{ project: project.id }}
            className={textLinkClass}
          >
            Project access
          </Link>
        ) : null}
      </div>
      <nav
        aria-label="Project settings sections"
        className="flex flex-wrap gap-x-4 gap-y-2"
      >
        {sections.map(({ id, label }) => (
          <Link
            key={id}
            to="/projects/$projectKey/settings"
            params={{ projectKey: project.key }}
            hash={id}
            className="font-medium underline underline-offset-4"
          >
            {label}
          </Link>
        ))}
      </nav>
      {!editable && !project.archived ? (
        <Callout tone="info">
          You can read these settings. Only the project lead with edit access or
          an administrator can change them.
        </Callout>
      ) : null}
    </div>
  );
}

function useScrollToSection(target: string | undefined) {
  useEffect(() => {
    if (!target) return;
    const element = document.querySelector(`#${target}`);

    if (!element || !("scrollIntoView" in element)) return;

    const align = () => {
      element.scrollIntoView();
    };

    align();

    // Workflow rows and approval controls load separately. Follow the
    // panel as the page grows, until the reader takes over.
    if (!element.parentElement || !("ResizeObserver" in globalThis)) return;
    const observer = new ResizeObserver(align);
    observer.observe(element.parentElement);
    const controller = new AbortController();

    function stop() {
      observer.disconnect();
      controller.abort();
    }

    for (const event of ["pointerdown", "keydown", "wheel"])
      globalThis.addEventListener(event, stop, { signal: controller.signal });

    return stop;
  }, [target]);
}
