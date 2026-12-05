import { Link, useLocation } from "@tanstack/react-router";
import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";
import { SubspaceMark } from "@/components/patterns/SubspaceMark.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { usePendingAccess } from "@/integrations/people/queries.ts";

import { RailFoot } from "./RailFoot.tsx";
import { RailItem } from "./RailItem.tsx";
import { activeRailItem, homePath } from "./rail-active.ts";

import type { Ref } from "react";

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
 * The left rail: brand, Work, Your initiatives, Admin (for administrators,
 * with the awaiting-access count), then live status, the dark mode switch
 * and sign out. On phones it is a drawer.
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
  const identity = useIdentity();
  const pending = usePendingAccess(identity);
  const location = useLocation();
  const active = activeRailItem(location.pathname, location.search);
  const collapsed = collapsedSetting && !phone;
  const admin = identity.me.isAdmin;

  const badge =
    pending.data && pending.data.count > 0 ? (
      <span className="ml-auto rounded-full bg-primary px-1.5 text-xs leading-5 font-semibold text-primary-foreground">
        {pending.data.more ? `${pending.data.count}+` : pending.data.count}
        <span className="sr-only"> awaiting access</span>
      </span>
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
      <div className="flex items-center gap-1 pb-3.5">
        <Link
          to={homePath}
          title={collapsed ? "Subspace" : undefined}
          onClick={onNavigate}
          activeOptions={{ exact: true, includeSearch: true }}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-2 py-1.5 text-strong no-underline hover:no-underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring",
            collapsed && "justify-center",
          )}
        >
          <SubspaceMark size={24} className="shrink-0" />
          <span
            className={cn(
              "truncate text-[15px] font-semibold",
              collapsed && "sr-only",
            )}
          >
            Subspace
          </span>
        </Link>
        {phone ? (
          <button
            ref={closeRef}
            type="button"
            aria-label="Close menu"
            onClick={onClose}
            className="inline-flex size-10 shrink-0 items-center justify-center rounded-md hover:bg-foreground/8 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          >
            <Icon name="close" size={20} />
          </button>
        ) : null}
      </div>

      <p id="rail-work" className={headingClass(collapsed)}>
        Work
      </p>
      <ul aria-labelledby="rail-work" className="flex flex-col gap-0.5">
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
          label="Issues"
          icon="issues"
          active={active === "issues"}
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
          to="/decisions"
          label="Decisions"
          icon="decisions"
          active={active === "decisions"}
        />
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

      {admin ? (
        <>
          <p id="rail-admin" className={headingClass(collapsed)}>
            Admin
          </p>
          <ul aria-labelledby="rail-admin" className="flex flex-col gap-0.5">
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
          </ul>
        </>
      ) : null}

      <RailFoot collapsed={collapsed} onSignOut={onSignOut} />
    </nav>
  );
}
