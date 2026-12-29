import { Link } from "@tanstack/react-router";
import { Fragment } from "react";

type SearchValue = string | number | boolean | readonly string[] | undefined;

export interface Crumb {
  readonly label: string;
  /** The path the crumb links to, such as "/projects/PLAT"; the last crumb never links. */
  readonly to?: string;
  readonly params?: Readonly<Record<string, string>>;
  /** Query parameters for the link. */
  readonly search?: Readonly<Record<string, SearchValue>>;
}

export interface BreadcrumbsProps {
  readonly items: readonly Crumb[];
}

/**
 * The trail above a detail page. Every crumb but the last is a link; the
 * last is the current page.
 *
 * ```tsx
 * <Breadcrumbs items={[{ label: "Projects", to: "/projects" }, { label: "PLAT-42" }]} />
 * ```
 */
export function Breadcrumbs({ items }: BreadcrumbsProps) {
  return (
    <nav
      aria-label="Breadcrumb"
      className="mb-3 text-[13px] text-muted-foreground"
    >
      <ol className="flex flex-wrap items-center gap-1.5">
        {items
          .map((item, position) => ({
            item,
            last: position === items.length - 1,
            key: `${String(position)}:${item.label}`,
          }))
          .map(({ item, last, key }) => (
            <Fragment key={key}>
              <li className="min-w-0 wrap-anywhere">
                {last || item.to === undefined ? (
                  <span aria-current={last ? "page" : undefined}>
                    {item.label}
                  </span>
                ) : (
                  <Link
                    to={item.to}
                    params={item.params ?? {}}
                    search={item.search ?? {}}
                    activeOptions={{ exact: true }}
                    className="rounded-sm hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                  >
                    {item.label}
                  </Link>
                )}
              </li>
              {last ? null : (
                <li aria-hidden="true" className="text-muted-foreground/70">
                  /
                </li>
              )}
            </Fragment>
          ))}
      </ol>
    </nav>
  );
}
