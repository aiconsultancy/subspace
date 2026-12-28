import type { ReactNode } from "react";

/* Outline glyphs on a 24px grid, drawn with a 2px round stroke. */
const glyphs = {
  inbox: <path d="M3 13l3-7h12l3 7v5H3v-5h6l1 2h4l1-2h6" />,
  channels: (
    <path d="M4 5h16v11H9l-5 4zM9.5 8l-1 5M14.5 8l-1 5M7.5 9.5h9M7 11.5h9" />
  ),
  captain: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7l4 9-4-2-4 2z" />
    </>
  ),
  myIssues: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9 12l2 2 4-4" />
    </>
  ),
  issues: <path d="M4 6h16M4 12h16M4 18h10" />,
  trackers: <path d="M3 5h18M6 5v13h4m-4-7h4m4 0h7m-7 7h7" />,
  projects: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18" />
    </>
  ),
  documents: <path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6M9 16h6" />,
  projectEvidence: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M8.5 12.5l2.5 2.5 4.5-5" />
    </>
  ),
  decisions: <path d="M12 3v18M5 8l7-5 7 5" />,
  initiative: (
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="4" />
    </>
  ),
  people: (
    <>
      <circle cx="9" cy="8" r="3" />
      <path d="M3 20c0-3 3-5 6-5s6 2 6 5M16 11a3 3 0 100-6M21 20c0-2-1.5-4-4-4.5" />
    </>
  ),
  access: <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z" />,
  moon: <path d="M20 14A8 8 0 019 4a8 8 0 1011 10z" />,
  signOut: <path d="M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10" />,
  devices: (
    <>
      <rect x="3" y="5" width="13" height="10" rx="1.5" />
      <path d="M7 19h5M9.5 15v4" />
      <rect x="17" y="9" width="4" height="10" rx="1" />
    </>
  ),
  live: (
    <>
      <circle cx="12" cy="12" r="2" />
      <path d="M8 8a6 6 0 000 8M16 8a6 6 0 010 8M5 5a10 10 0 000 14M19 5a10 10 0 010 14" />
    </>
  ),
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  compass: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M15.5 8.5l-2 5-5 2 2-5z" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V8a4 4 0 018 0v3" />
    </>
  ),
  alert: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v5.5M12 16.5v.01" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5.5M12 7.5v.01" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4.5 4.5" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  chevronDown: <path d="M6 9l6 6 6-6" />,
  chevronLeft: <path d="M15 6l-6 6 6 6" />,
  chevronRight: <path d="M9 6l6 6-6 6" />,
  arrowRight: <path d="M5 12h14M13 6l6 6-6 6" />,
  mention: (
    <path d="M8 12a4 4 0 108 0 4 4 0 10-8 0M16 8v5a3 3 0 006 0v-1a10 10 0 10-4 8" />
  ),
  reply: <path d="M9 7L4 12l5 5M4 12h11a5 5 0 015 5v2" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  refresh: (
    <path d="M20 11a8 8 0 00-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0014.5 4.5L20 16M20 20v-4h-4" />
  ),
  external: (
    <path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5" />
  ),
  download: <path d="M12 4v11M7 10l5 5 5-5M5 20h14" />,
  zoomIn: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4.5 4.5M11 8v6M8 11h6" />
    </>
  ),
  zoomOut: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4.5 4.5M8 11h6" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof glyphs;

export interface IconProps {
  readonly name: IconName;
  /** Pixel size; 16 in rows and the rail, 20 in headers, 32 in empty states. */
  readonly size?: number;
  readonly className?: string;
  /** An accessible name; without one the icon is decorative. */
  readonly label?: string;
}

/**
 * The app's outline icons. Decorative unless given a `label`.
 *
 * ```tsx
 * <Icon name="projects" />
 * <Icon name="lock" size={32} className="text-muted-foreground" />
 * ```
 */
export function Icon({ name, size = 16, className, label }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden={label === undefined ? true : undefined}
      role={label === undefined ? undefined : "img"}
      aria-label={label}
    >
      {label === undefined ? null : <title>{label}</title>}
      {glyphs[name]}
    </svg>
  );
}
