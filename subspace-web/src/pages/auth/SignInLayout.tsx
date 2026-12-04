import { SubspaceMark } from "@/components/patterns/SubspaceMark.tsx";

import { DotField } from "./DotField.tsx";

import type { ReactNode } from "react";

export interface SignInLayoutProps {
  readonly children: ReactNode;
}

/**
 * The frame of the sign-in and pairing pages: the Subspace panel beside
 * (or above, on narrow screens) a column for the page's own content.
 */
export function SignInLayout({ children }: SignInLayoutProps) {
  return (
    <div className="grid min-h-svh grid-cols-1 bg-background text-foreground min-[821px]:grid-cols-[1.1fr_1fr]">
      <section
        aria-labelledby="sign-in-brand"
        className="relative flex min-h-70 flex-col justify-between overflow-hidden border-b border-line bg-sidebar px-5 py-8 min-[821px]:border-r min-[821px]:border-b-0 min-[821px]:px-[max(5vw,24px)] min-[821px]:py-12"
      >
        <SubspaceMark size={36} className="text-strong" />
        <DotField />
        <div className="relative">
          <h1
            id="sign-in-brand"
            className="text-[clamp(34px,4.5vw,52px)] leading-tight font-semibold tracking-tight text-strong"
          >
            Subspace
          </h1>
          <p className="mt-2 max-w-[40ch] text-base text-foreground">
            Issues, trackers and decisions for your teams, in your browser.
          </p>
        </div>
      </section>
      <main className="flex items-center justify-center px-4 py-8 min-[821px]:px-[max(5vw,16px)]">
        <div className="flex w-full max-w-105 flex-col gap-4">{children}</div>
      </main>
    </div>
  );
}
