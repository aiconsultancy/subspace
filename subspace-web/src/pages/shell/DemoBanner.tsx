import { textLinkClass } from "@/components/patterns/classes.ts";

import { aboveTopBar } from "./above-top-bar.ts";

const links = [
  { label: "About Subspace", href: "https://aicd.io/subspace" },
  { label: "GitHub", href: "https://github.com/aiconsultancy/subspace" },
] as const;

/** The strip above the top bar in the public demo: what it is, and where to go next. */
export function DemoBanner() {
  return (
    <aside
      aria-label="About this demo"
      style={aboveTopBar("0.375rem")}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-0.5 border-b border-line bg-sidebar px-4 py-1.5 text-[13px] text-sidebar-foreground sm:px-6"
    >
      <p>
        <strong className="font-semibold text-strong">Live demo</strong> with
        sample data. Read-only.
      </p>
      <p className="flex gap-4">
        {links.map(({ label, href }) => (
          <a key={href} href={href} className={textLinkClass}>
            {label}
          </a>
        ))}
      </p>
    </aside>
  );
}
