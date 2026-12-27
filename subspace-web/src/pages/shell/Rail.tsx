import { useLocation } from "@tanstack/react-router";
import { cn } from "cn";
import { Suspense, lazy } from "react";

import { useProjectEvidenceSupport } from "@/integrations/project-evidence/support.ts";

import { RailBadge } from "./RailBadge.tsx";
import { RailBrand } from "./RailBrand.tsx";
import { RailFoot } from "./RailFoot.tsx";
import { RailItem } from "./RailItem.tsx";
import { activeRailItem, homePath } from "./rail-active.ts";
import { useRailAccess } from "./use-rail-access.ts";

import type { Ref } from "react";

const InboxRailItem = lazy(async () => {
  const { InboxRailItem: Item } = await import("./InboxRailItem.tsx");

  return { default: Item };
});

const ChannelsRailItem = lazy(async () => {
  const { ChannelsRailItem: Item } = await import("./ChannelsRailItem.tsx");

  return { default: Item };
});

export interface RailProps {
  /** Desktop: icons only. Ignored on phones. */
  readonly collapsed: boolean;
  /** Phone layout: the rail is an off-canvas drawer. */
  readonly phone: boolean;
  /** Phone layout: the drawer is open. */
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onNavigate: () => void;
  readonly onSignOut: () => void;
  readonly closeRef: Ref<HTMLButtonElement>;
}

function headingClass(collapsed: boolean) {
  return collapsed
    ? "mx-2 my-3 h-px overflow-hidden bg-line text-transparent"
    : "mx-2 mt-3.5 mb-1 text-xs font-semibold tracking-[.04em] text-muted-foreground uppercase";
}

/**
 * The left rail: brand, Work, Your initiatives, available administration
 * links, then live status, the dark mode switch and sign out. On phones
 * it is a drawer.
 */
export function Rail({
  collapsed: collapsedSetting,
  phone,
  open,
  onClose,
  onNavigate,
  onSignOut,
  closeRef,
}: RailProps) {
  const { identity, admin, fleetAccess, pending } = useRailAccess();
  const projectEvidence = useProjectEvidenceSupport();
  const location = useLocation();
  const active = activeRailItem(location.pathname, location.search);
  const collapsed = collapsedSetting && !phone;
  const project = location.search["project"];

  const projectScope =
    (active === "issues" || active === "trackers") &&
    typeof project === "string"
      ? { project }
      : undefined;

  const badge =
    pending && pending.count > 0 ? (
      <RailBadge label="awaiting access">
        {pending.more ? `${pending.count}+` : pending.count}
      </RailBadge>
    ) : undefined;

  return (
    <nav
      id="app-rail"
      aria-label="Main menu"
      inert={phone && !open}
      className={cn(
        "flex flex-col gap-0.5 overflow-y-auto border-r border-line bg-sidebar px-2 py-2.5 text-sidebar-foreground",
        phone
          ? "fixed inset-y-0 left-0 z-40 w-[min(300px,86vw)] pt-[max(10px,env(safe-area-inset-top))] shadow-2xl transition-transform duration-250"
          : "sticky top-0 h-dvh transition-[width] duration-250",
        phone && !open && "invisible -translate-x-full shadow-none",
        !phone && (collapsed ? "w-14" : "w-60"),
      )}
    >
      <RailBrand
        collapsed={collapsed}
        phone={phone}
        closeRef={closeRef}
        onNavigate={onNavigate}
        onClose={onClose}
      />

      <p id="rail-work" className={headingClass(collapsed)}>
        Work
      </p>
      <ul aria-labelledby="rail-work" className="flex flex-col gap-0.5">
        <Suspense fallback={null}>
          <InboxRailItem
            collapsed={collapsed}
            active={active === "inbox"}
            onNavigate={onNavigate}
          />
          <ChannelsRailItem
            collapsed={collapsed}
            active={active === "channels"}
            onNavigate={onNavigate}
          />
        </Suspense>
        <RailItem
          collapsed={collapsed}
          onNavigate={onNavigate}
          to={homePath}
          label="My issues"
          icon="myIssues"
          active={active === "myIssues"}
        />
        <RailItem
          collapsed={collapsed}
          onNavigate={onNavigate}
          to="/issues"
          search={projectScope}
          label="Issues"
          icon="issues"
          active={active === "issues"}
        />
        <RailItem
          collapsed={collapsed}
          onNavigate={onNavigate}
          to="/trackers"
          search={projectScope}
          label="Trackers"
          icon="trackers"
          active={active === "trackers"}
        />
        <RailItem
          collapsed={collapsed}
          onNavigate={onNavigate}
          to="/decisions"
          label="Decisions"
          icon="decisions"
          active={active === "decisions"}
        />
        <RailItem
          collapsed={collapsed}
          onNavigate={onNavigate}
          to="/projects"
          label="Projects"
          icon="projects"
          active={active === "projects"}
        />
        <RailItem
          collapsed={collapsed}
          onNavigate={onNavigate}
          to="/documents"
          label="Documents"
          icon="documents"
          active={active === "documents"}
        />
        {projectEvidence ? (
          <RailItem
            collapsed={collapsed}
            onNavigate={onNavigate}
            to="/project-evidence"
            label="Project evidence"
            icon="projectEvidence"
            active={active === "projectEvidence"}
          />
        ) : null}
      </ul>

      {identity.initiatives.length > 0 ? (
        <>
          <p id="rail-initiatives" className={headingClass(collapsed)}>
            Your initiatives
          </p>
          <ul
            aria-labelledby="rail-initiatives"
            className="flex flex-col gap-0.5"
          >
            {identity.initiatives.map((initiative) => (
              <RailItem
                collapsed={collapsed}
                onNavigate={onNavigate}
                key={initiative.id}
                to="/projects"
                search={{ initiative: initiative.id }}
                label={initiative.name}
                icon="initiative"
                active={active === `initiative:${initiative.id}`}
              />
            ))}
          </ul>
        </>
      ) : null}

      {admin || fleetAccess ? (
        <>
          <p id="rail-admin" className={headingClass(collapsed)}>
            Admin
          </p>
          <ul aria-labelledby="rail-admin" className="flex flex-col gap-0.5">
            {admin ? (
              <>
                <RailItem
                  collapsed={collapsed}
                  onNavigate={onNavigate}
                  to="/admin/people"
                  label="People"
                  icon="people"
                  active={active === "people"}
                  badge={badge}
                />
                <RailItem
                  collapsed={collapsed}
                  onNavigate={onNavigate}
                  to="/admin/access"
                  label="Initiatives and access"
                  icon="access"
                  active={active === "access"}
                />
                <RailItem
                  collapsed={collapsed}
                  onNavigate={onNavigate}
                  to="/admin/fleet-activity"
                  label="Fleet activity"
                  icon="live"
                  active={active === "fleetActivity"}
                />
              </>
            ) : null}
            {fleetAccess ? (
              <RailItem
                collapsed={collapsed}
                onNavigate={onNavigate}
                to="/admin/fleet-access"
                label="Fleet access"
                icon="access"
                active={active === "fleetAccess"}
              />
            ) : null}
          </ul>
        </>
      ) : null}

      <RailFoot collapsed={collapsed} onSignOut={onSignOut} />
    </nav>
  );
}
