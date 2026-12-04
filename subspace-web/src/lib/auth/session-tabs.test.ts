import { describe, expect, it, vi } from "vitest";

import { browserSessionTabs } from "./session-tabs.ts";

import type { TabChannel } from "./session-tabs.ts";

/** Channels between tabs, delivering to every tab but the sender, as `BroadcastChannel` does. */
function channels() {
  const listeners = new Map<TabChannel, Set<(data: unknown) => void>>();

  return (): TabChannel => {
    const own = new Set<(data: unknown) => void>();

    const channel: TabChannel = {
      send: (message) => {
        for (const [other, set] of listeners)
          if (other !== channel) for (const listener of set) listener(message);
      },
      listen: (listener) => {
        own.add(listener);

        return () => {
          own.delete(listener);
        };
      },
    };

    listeners.set(channel, own);

    return channel;
  };
}

describe("the browser's tabs", () => {
  it("tells the other tabs about a sign-out over a channel", () => {
    const open = channels();
    const here = browserSessionTabs({ openChannel: open });
    const there = browserSessionTabs({ openChannel: open });
    const hereHears = vi.fn<() => void>();
    const thereHears = vi.fn<() => void>();

    here.onSignOut(hereHears);

    const stop = there.onSignOut(thereHears);

    here.announceSignOut();

    expect(thereHears).toHaveBeenCalledTimes(1);
    expect(hereHears).not.toHaveBeenCalled();

    stop();
    here.announceSignOut();

    expect(thereHears).toHaveBeenCalledTimes(1);
  });

  it("uses a storage key where the browser has no channel", () => {
    const tabs = browserSessionTabs({ openChannel: () => null });
    const hears = vi.fn<() => void>();

    tabs.onSignOut(hears);
    tabs.announceSignOut();

    const key = "subspace.auth.signedOut";
    const value = globalThis.localStorage.getItem(key);

    expect(value).not.toBeNull();

    // Other tabs get the storage event; this one does not.
    expect(hears).not.toHaveBeenCalled();
    globalThis.dispatchEvent(
      new StorageEvent("storage", { key, newValue: value }),
    );
    globalThis.dispatchEvent(
      new StorageEvent("storage", { key: "subspace.theme", newValue: "dark" }),
    );

    expect(hears).toHaveBeenCalledTimes(1);
  });

  it("says when the tab is shown or focused again", () => {
    const tabs = browserSessionTabs({ openChannel: () => null });
    const resumed = vi.fn<() => void>();
    const stop = tabs.onResume(resumed);

    globalThis.dispatchEvent(new FocusEvent("focus"));
    document.dispatchEvent(new Event("visibilitychange"));

    expect(resumed).toHaveBeenCalledTimes(2);

    stop();
    globalThis.dispatchEvent(new FocusEvent("focus"));

    expect(resumed).toHaveBeenCalledTimes(2);
  });
});
