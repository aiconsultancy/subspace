/**
 * The other tabs of this browser, as the sign-in session sees them. Each
 * tab keeps its own session in memory (a paired browser's key, a token),
 * so a sign-out in one tab must reach the others: they end their session
 * too. A tab also checks again, when it is shown or focused, that the
 * browser still holds what it signs in with.
 */
import { writeStored } from "@/lib/storage.ts";

export interface SessionTabs {
  /** Tells the other tabs that the person signed out here. */
  readonly announceSignOut: () => void;
  /** Calls `listener` when another tab signed out; returns the stop function. */
  readonly onSignOut: (listener: () => void) => () => void;
  /** Calls `listener` when this tab is shown or focused again. */
  readonly onResume: (listener: () => void) => () => void;
}

/** A channel to the other tabs: a `BroadcastChannel` in the browser. */
export interface TabChannel {
  readonly send: (message: unknown) => void;
  /** Calls `listener` with each message; returns the stop function. */
  readonly listen: (listener: (data: unknown) => void) => () => void;
}

export interface BrowserSessionTabsOptions {
  /**
   * Opens the channel to the other tabs, or null where the browser has no
   * `BroadcastChannel`: then a `localStorage` key carries the news.
   */
  readonly openChannel?: (name: string) => TabChannel | null;
}

const channelName = "subspace.auth";
const signedOutKey = "subspace.auth.signedOut";
const signedOut = "signedOut";

function broadcastChannel(name: string): TabChannel | null {
  if (typeof BroadcastChannel !== "function") return null;

  const channel = new BroadcastChannel(name);
  // A channel's `postMessage` takes no target origin, unlike a window's.
  const send = channel.postMessage.bind(channel);

  return {
    send,
    listen: (listener) => {
      const handle = (event: MessageEvent) => {
        listener(event.data);
      };

      channel.addEventListener("message", handle);

      return () => {
        channel.removeEventListener("message", handle);
      };
    },
  };
}

function isSignOut(data: unknown) {
  return (
    typeof data === "object" &&
    data !== null &&
    "type" in data &&
    data.type === signedOut
  );
}

/** Sign-out news over the channel. */
function overChannel(channel: TabChannel) {
  return {
    announceSignOut: () => {
      channel.send({ type: signedOut });
    },
    onSignOut: (listener: () => void) =>
      channel.listen((data) => {
        if (isSignOut(data)) listener();
      }),
  };
}

/**
 * Sign-out news through `localStorage`: other tabs get a `storage` event
 * when the key changes, and a fresh value changes it every time.
 */
function overStorage() {
  return {
    announceSignOut: () => {
      writeStored("local", signedOutKey, crypto.randomUUID());
    },
    onSignOut: (listener: () => void) => {
      const handle = (event: StorageEvent) => {
        if (event.key === signedOutKey && event.newValue !== null) listener();
      };

      globalThis.addEventListener("storage", handle);

      return () => {
        globalThis.removeEventListener("storage", handle);
      };
    },
  };
}

/** This tab shown again, or its window focused. */
function onResume(listener: () => void) {
  const shown = () => {
    if (document.visibilityState === "visible") listener();
  };

  document.addEventListener("visibilitychange", shown);
  globalThis.addEventListener("focus", listener);

  return () => {
    document.removeEventListener("visibilitychange", shown);
    globalThis.removeEventListener("focus", listener);
  };
}

/** The browser's tabs: a `BroadcastChannel`, or `localStorage` without one. */
export function browserSessionTabs({
  openChannel = broadcastChannel,
}: BrowserSessionTabsOptions = {}): SessionTabs {
  const channel = openChannel(channelName);

  return {
    ...(channel ? overChannel(channel) : overStorage()),
    onResume,
  };
}
