/**
 * MSAL's redirect bridge on `/auth/callback`.
 *
 * MSAL 5 renews tokens silently in a hidden frame (and signs in through a
 * popup) that Microsoft sends back to the redirect URI. MSAL no longer
 * reads that frame's address: it waits, over a `BroadcastChannel`, for the
 * page there to call `broadcastResponseToMainFrame()` from
 * `@azure/msal-browser/redirect-bridge`. So when `/auth/callback` opens in
 * a frame or a popup with an authorisation answer, the page hands the
 * answer to the app that opened it and does nothing else: the app is not
 * started. A top-level visit (every redirect sign-in, WorkOS's included)
 * starts the app as usual. No other redirect URI has to be registered.
 */

/** The parts of `window` the check reads, so tests can describe one. */
export interface BridgeWindow {
  readonly location: {
    readonly pathname: string;
    readonly search: string;
    readonly hash: string;
  };
  /** The embedding page, or the window itself at the top level. */
  readonly parent: unknown;
  /** The page that opened this popup, or null. */
  readonly opener: unknown;
}

const callbackPath = "/auth/callback";

function hasAuthResponse(text: string) {
  const params = new URLSearchParams(text.replace(/^[#?]/u, ""));

  return params.has("state") && (params.has("code") || params.has("error"));
}

/**
 * True when this page is MSAL's hidden renewal frame or its sign-in popup,
 * back from Microsoft on `/auth/callback` with an answer for the app.
 */
export function isMsalBridgePage(view: BridgeWindow) {
  const framed = view.parent !== view;
  const popup = view.opener !== null && view.opener !== undefined;
  const { pathname, search, hash } = view.location;

  return (
    (framed || popup) &&
    pathname === callbackPath &&
    (hasAuthResponse(hash) || hasAuthResponse(search))
  );
}

/** Loads MSAL's bridge and hands the answer in this page's address over. */
async function broadcast() {
  const { broadcastResponseToMainFrame } =
    await import("@azure/msal-browser/redirect-bridge");

  try {
    await broadcastResponseToMainFrame();
  } catch {
    // A broken answer: the app's wait for it times out and asks for sign-in.
  }
}

/**
 * Hands an authorisation answer to the app that opened this frame or popup,
 * and says whether it does: when it does, the app must not start here.
 * MSAL's bridge is loaded only then. Synchronous on purpose: a top-level
 * await in the entry module would make the bundler move the modules it
 * shares with the lazy routes out of the entry chunk.
 */
export function relayAuthResponse(view: BridgeWindow) {
  if (!isMsalBridgePage(view)) return false;

  void broadcast();

  return true;
}
