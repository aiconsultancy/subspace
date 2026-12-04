/**
 * The tabs of one browser, in memory, for tests: a sign-out announced in
 * one tab reaches the others, and a test shows a tab again with `resume`.
 */
import type { SessionTabs } from "@/lib/auth/session-tabs.ts";

type Listener = () => void;

export interface TestTab {
  readonly tabs: SessionTabs;
  /** The tab is shown or focused again. */
  readonly resume: () => void;
}

interface Member {
  readonly signOuts: Set<Listener>;
}

function subscribe(listeners: Set<Listener>, listener: Listener) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

export function tabGroup() {
  const members = new Set<Member>();

  function open(): TestTab {
    const member: Member = { signOuts: new Set() };
    const resumes = new Set<Listener>();

    members.add(member);

    return {
      tabs: {
        announceSignOut: () => {
          for (const other of members)
            if (other !== member)
              for (const listener of other.signOuts) listener();
        },
        onSignOut: (listener) => subscribe(member.signOuts, listener),
        onResume: (listener) => subscribe(resumes, listener),
      },
      resume: () => {
        for (const listener of resumes) listener();
      },
    };
  }

  return { open };
}

/** A tab with no other tabs: what most tests need. */
export function soleTab() {
  return tabGroup().open().tabs;
}
