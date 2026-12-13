import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";
import { SubspaceMark } from "@/components/patterns/SubspaceMark.tsx";

import { homePath } from "./rail-active.ts";

import type { Ref } from "react";

interface RailBrandProps {
  readonly collapsed: boolean;
  readonly phone: boolean;
  readonly closeRef: Ref<HTMLButtonElement>;
  readonly onNavigate: () => void;
  readonly onClose: () => void;
}

/** The menu's home link and the close button for its phone drawer. */
export function RailBrand({
  collapsed,
  phone,
  closeRef,
  onNavigate,
  onClose,
}: RailBrandProps) {
  return (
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
  );
}
