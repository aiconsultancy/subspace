import { SubspaceMark } from "@/components/patterns/SubspaceMark.tsx";

import type { ReactNode } from "react";

export interface StandalonePageProps {
  readonly children: ReactNode;
}

/**
 * The frame of the pages outside the shell (waiting for access, problem):
 * the brand line over a centred column.
 */
export function StandalonePage({ children }: StandalonePageProps) {
  return (
    <main
      id="main"
      tabIndex={-1}
      className="mx-auto flex min-h-dvh w-full max-w-180 flex-col px-4 py-12 outline-none sm:px-[max(5vw,16px)]"
    >
      <p className="mb-8 flex items-center gap-2.5 text-heading font-semibold text-strong">
        <SubspaceMark size={32} />
        Subspace
      </p>
      {children}
    </main>
  );
}
