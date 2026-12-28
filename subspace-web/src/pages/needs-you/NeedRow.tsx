import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { DateText } from "@/components/patterns/DateText.tsx";
import { Icon } from "@/components/patterns/Icon.tsx";

import { needKinds } from "./needs.ts";

import type { LinkProps } from "@tanstack/react-router";
import type { openOnClick } from "@/pages/inbox/notification-link.ts";
import type { Need } from "./needs.ts";

/** One row: its kind, what it is about and when. It opens the place to deal with it. */
export function NeedRow({
  need,
  clicks,
  busy = false,
  problem = null,
}: {
  readonly need: Need;
  /** For a row that does more than follow its link. */
  readonly clicks?: ReturnType<typeof openOnClick> | undefined;
  /** While it opens. */
  readonly busy?: boolean;
  /** Why it did not open. */
  readonly problem?: string | null;
}) {
  const { about, at, detail, kind, title } = need;
  const { icon, label } = needKinds[kind];

  // The type of `need.link` has checked these against each other.
  const { to, params = {}, search = {}, hash = "" }: LinkProps = need.link;

  return (
    <li
      aria-busy={busy}
      className={cn(
        "border-t border-line first:border-t-0",
        busy && "opacity-50",
      )}
    >
      <Link
        to={to}
        params={params}
        search={search}
        hash={hash}
        preload={false}
        onClick={clicks?.handleClick}
        onAuxClick={clicks?.handleAuxClick}
        className="flex gap-3 px-4 py-3.5 text-foreground hover:bg-foreground/4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring md:px-5"
      >
        <Icon name={icon} className="mt-0.5 shrink-0 text-primary" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="font-semibold wrap-anywhere text-primary">
            {about === undefined ? label : `${label} · ${about}`}
          </p>
          <p className="font-semibold wrap-anywhere text-strong">{title}</p>
          <p className="text-[13px] wrap-anywhere text-muted-foreground">
            {detail}
          </p>
        </div>
        <p className="shrink-0 text-xs text-muted-foreground">
          <DateText value={at} format="age" />
        </p>
      </Link>
      {problem === null ? null : (
        <p role="alert" className="px-4 pb-3.5 text-sm text-danger md:px-5">
          {problem}
        </p>
      )}
    </li>
  );
}
