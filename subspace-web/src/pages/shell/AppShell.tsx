import { Link, Outlet } from "@tanstack/react-router";

const workLinks = [
  { to: "/issues/mine", label: "My issues" },
  { to: "/issues", label: "Issues" },
  { to: "/projects", label: "Projects" },
  { to: "/decisions", label: "Decisions" },
] as const;

const adminLinks = [
  { to: "/admin/people", label: "People" },
  { to: "/admin/access", label: "Initiatives and access" },
] as const;

const linkClass =
  "block rounded-md px-2 py-1 text-sidebar-foreground hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring data-[status=active]:bg-sidebar-accent data-[status=active]:text-sidebar-accent-foreground";

/**
 * The signed-in layout: left rail, then the page. A first pass that later
 * work replaces with the full rail, top bar and live status.
 */
export function AppShell() {
  return (
    <div className="flex min-h-dvh bg-background text-foreground">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:m-2 focus:rounded-md focus:bg-popover focus:p-2"
      >
        Skip to content
      </a>
      <nav
        aria-label="Main"
        className="flex w-(--nav-w) shrink-0 flex-col gap-4 border-r border-sidebar-border bg-sidebar p-3"
      >
        <p className="px-2 font-semibold">Subspace</p>
        <ul aria-label="Work" className="flex flex-col gap-0.5">
          {workLinks.map((link) => (
            <li key={link.to}>
              <Link
                to={link.to}
                activeOptions={{ exact: true }}
                className={linkClass}
              >
                {link.label}
              </Link>
            </li>
          ))}
        </ul>
        <ul aria-label="Admin" className="flex flex-col gap-0.5">
          {adminLinks.map((link) => (
            <li key={link.to}>
              <Link to={link.to} className={linkClass}>
                {link.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" className="mx-auto w-full max-w-(--page-wide) p-6">
        <Outlet />
      </main>
    </div>
  );
}
