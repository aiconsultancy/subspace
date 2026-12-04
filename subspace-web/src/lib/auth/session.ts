import { PairingRefusedError } from "@/lib/pairing/refusals.ts";
import { readStored, writeStored } from "@/lib/storage.ts";

import {
  AuthenticationRequiredError,
  SignInCancelledError,
} from "./adapter.ts";
import { safeReturnUrl } from "./return-url.ts";

import type {
  ProviderKind,
  RuntimeConfigResult,
  SignInProvider,
} from "@/lib/runtime-config.ts";
import type { PairingRefusal } from "@/lib/pairing/refusals.ts";
import type { AuthAccount, AuthAdapter, SignInDetails } from "./adapter.ts";
import type { SessionTabs } from "./session-tabs.ts";

// The app's composition root builds the session and its tabs from here.
export { browserSessionTabs } from "./session-tabs.ts";

export type AuthStatus =
  /** Reading the configuration and restoring a session. */
  | "initialising"
  | "signedOut"
  /** Waiting for a provider (or the development token). */
  | "signingIn"
  | "signedIn"
  /**
   * The configuration could not be loaded for now (no answer, or the API
   * restarting). The session tries again by itself, with back-off.
   */
  | "unreachable"
  /** The configuration is missing or broken; nobody can sign in. */
  | "error";

/**
 * Why the person is back on the sign-in page. `unpaired`: the API refused
 * this browser's paired key, which was then forgotten. `pairingChanged`:
 * the API stopped pairing, or expects keys for a new address; the key is
 * kept. `signedOutElsewhere`: another tab of this browser signed out, or
 * the browser no longer holds what this tab signed in with.
 * `accountChanged`: the provider renewed the session as someone else, who
 * signed in in another tab.
 */
export type AuthNotice =
  | "accountChanged"
  | "cancelled"
  | "expired"
  | "failed"
  | "pairingChanged"
  | "signedOutElsewhere"
  | "unpaired";

export interface AuthState {
  readonly status: AuthStatus;
  /** The providers the configuration lists, in its order. */
  readonly providers: readonly SignInProvider[];
  /** The provider of the current or last session. */
  readonly provider: ProviderKind | null;
  readonly account: AuthAccount | null;
  readonly notice: AuthNotice | null;
  /** Why pairing this browser did not work, for the pairing page. */
  readonly refusal: PairingRefusal | null;
  /** Why the configuration could not be used, for the sign-in page. */
  readonly configError: string | null;
}

export interface AuthSessionOptions {
  readonly loadConfig: () => Promise<RuntimeConfigResult>;
  readonly createAdapter: (provider: SignInProvider) => Promise<AuthAdapter>;
  /** The wait before the configuration is loaded again after `attempt` failures. */
  readonly retryDelayMs?: (attempt: number) => number;
  /**
   * The other tabs of this browser: a sign-out here ends their sessions,
   * and theirs ends this one. Without it the session keeps to this tab.
   */
  readonly tabs?: SessionTabs;
}

const retryFirstMs = 1000;
const retryMaxMs = 30_000;

/** 1 s, 2 s, 4 s… up to 30 s. */
function configRetryDelay(attempt: number) {
  return Math.min(retryMaxMs, retryFirstMs * 2 ** attempt);
}

const providerKey = "subspace.auth.provider";
const returnKey = "subspace.auth.returnUrl";

type Listener = () => void;

function notify(listeners: ReadonlySet<Listener>) {
  for (const listener of listeners) listener();
}

/**
 * Forgets what a tab keeps for its session after another tab signed out;
 * storage that has gone away holds nothing to restore.
 */
async function forgetLocally(adapter: AuthAdapter) {
  try {
    await adapter.forgetLocally();
  } catch {
    // Nothing is left to restore.
  }
}

/** The notice, or the pairing refusal, for a sign-in that failed. */
function failure(error: unknown) {
  if (error instanceof PairingRefusedError)
    return { notice: null, refusal: error.reason };

  return {
    notice: error instanceof SignInCancelledError ? "cancelled" : "failed",
    refusal: null,
  } as const;
}

/**
 * The sign-in session for the whole app: which provider, who, and a token
 * for each API call. Framework-free; React reads it through
 * `useSyncExternalStore(session.subscribe, session.getState)`.
 */
export class AuthSession {
  private state: AuthState = {
    status: "initialising",
    providers: [],
    provider: null,
    account: null,
    notice: null,
    refusal: null,
    configError: null,
  };

  private adapter: AuthAdapter | null = null;
  private readonly listeners = new Set<Listener>();
  private readonly endListeners = new Set<Listener>();
  private readonly expiryListeners = new Set<Listener>();
  private initialising: Promise<void> | null = null;
  private checking: Promise<void> | null = null;
  private resuming = false;
  /**
   * Another tab signed out while this one had no session to end: a start-up
   * under way, or still to come, must not restore one.
   */
  private signedOutElsewhere = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  private readonly options: AuthSessionOptions;

  public constructor(options: AuthSessionOptions) {
    this.options = options;
    options.tabs?.onSignOut(() => {
      this.endHere();
    });
    options.tabs?.onResume(() => {
      void this.checkStillSignedIn();
    });
  }

  public readonly subscribe = (listener: Listener) => {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  };

  public readonly getState = () => this.state;

  /**
   * Called whenever a session ends: signed out, expired or refused. The
   * app forgets everything it holds for the person here.
   */
  public onEnded(listener: Listener) {
    this.endListeners.add(listener);

    return () => {
      this.endListeners.delete(listener);
    };
  }

  /** Called when a session ends without the person asking (a 401). */
  public onExpired(listener: Listener) {
    this.expiryListeners.add(listener);

    return () => {
      this.expiryListeners.delete(listener);
    };
  }

  /** Reads the configuration and restores any session. Runs once. */
  public async initialise() {
    this.initialising ??= this.restore();

    return this.initialising;
  }

  /**
   * Loads the configuration again now, when it could not be reached. The
   * session also does this by itself, with back-off.
   */
  public async retry() {
    if (this.state.status !== "unreachable") return;

    if (this.retryTimer !== null) clearTimeout(this.retryTimer);

    this.retryTimer = null;
    this.update({ status: "initialising" });
    this.initialising = this.restore();
    await this.initialising;
  }

  public isSignedIn() {
    return this.state.status === "signedIn";
  }

  /**
   * Starts sign-in with one of the configured providers, remembering where
   * to go afterwards (an app path; anything else becomes `/`).
   */
  public async signIn(
    kind: ProviderKind,
    returnUrl: string,
    details?: SignInDetails,
  ) {
    const provider = this.state.providers.find((item) => item.kind === kind);

    if (!provider) throw new Error(`Sign-in with ${kind} is not configured.`);

    writeStored("session", returnKey, safeReturnUrl(returnUrl));
    writeStored("local", providerKey, kind);
    this.signedOutElsewhere = false;
    this.update({
      status: "signingIn",
      provider: kind,
      notice: null,
      refusal: null,
    });

    try {
      const adapter = await this.adapterFor(provider);
      const account = await adapter.signIn(details);

      if (account) this.update({ status: "signedIn", account });
    } catch (error) {
      this.update({ status: "signedOut", account: null, ...failure(error) });
    }
  }

  /**
   * Ends the session, here and in the other tabs of this browser. The app
   * then shows the sign-in page.
   */
  public async signOut() {
    const { adapter } = this;

    this.adapter = null;
    writeStored("local", providerKey, null);
    this.update({ status: "signedOut", account: null, notice: null });
    notify(this.endListeners);
    this.options.tabs?.announceSignOut();

    await adapter?.signOut();
  }

  /**
   * A bearer token. When the adapter demands sign-in, the session ends
   * with the adapter's notice; the API has refused nothing, so the adapter
   * is not told of a 401.
   */
  public async getAccessToken() {
    const { adapter } = this;

    if (!adapter || this.state.status !== "signedIn")
      throw new AuthenticationRequiredError();

    try {
      return await adapter.getAccessToken();
    } catch (error) {
      if (
        error instanceof AuthenticationRequiredError &&
        this.adapter === adapter
      )
        this.expire(error.notice);

      throw error;
    }
  }

  /**
   * The API refused a token (401). The adapter forgets it and may check
   * again; then the session ends with the adapter's notice and the app
   * goes to the sign-in page, unless the adapter found that the session
   * still works. Calls while a check runs, or once signed out, do nothing.
   */
  public noteUnauthorised() {
    const { adapter } = this;

    if (!adapter || this.state.status !== "signedIn" || this.checking) return;

    const verdict = adapter.onUnauthorised();

    if (verdict === null || typeof verdict === "string") {
      this.settleUnauthorised(adapter, verdict);

      return;
    }

    this.checking = this.awaitVerdict(adapter, verdict);
  }

  private async awaitVerdict(
    adapter: AuthAdapter,
    verdict: Promise<AuthNotice | null>,
  ) {
    let notice: AuthNotice | null;

    try {
      notice = await verdict;
    } catch {
      notice = "expired";
    } finally {
      this.checking = null;
    }

    this.settleUnauthorised(adapter, notice);
  }

  private settleUnauthorised(adapter: AuthAdapter, notice: AuthNotice | null) {
    if (notice === null || this.adapter !== adapter) return;

    this.expire(notice);
  }

  /**
   * Another tab signed out, or this browser no longer holds what the
   * session signs in with. The adapter goes, after forgetting what this tab
   * keeps for the session (in memory and in storage, so a reload cannot
   * bring it back), and the session ends here as if it had expired. The
   * provider is not asked: the other tab already did. A start-up under way
   * ends signed out once it settles; a sign-in the person started in this
   * tab is left to finish.
   */
  private endHere() {
    const { status } = this.state;

    if (status === "signingIn") return;

    const { adapter } = this;

    this.adapter = null;

    if (adapter) void forgetLocally(adapter);

    if (status === "signedIn") this.expire("signedOutElsewhere");
    else this.signedOutElsewhere = true;
  }

  /**
   * Asks the adapter whether the browser still holds this session; one
   * check at a time.
   */
  private async checkStillSignedIn() {
    const { adapter } = this;

    if (
      !adapter?.stillSignedIn ||
      this.state.status !== "signedIn" ||
      this.resuming
    )
      return;

    this.resuming = true;

    let current = true;

    try {
      current = await adapter.stillSignedIn();
    } catch {
      // Storage could not be read just now; the API will tell.
    } finally {
      this.resuming = false;
    }

    if (!current && this.adapter === adapter) this.endHere();
  }

  /** The session ended without the person asking. Repeated calls do nothing. */
  private expire(notice: AuthNotice) {
    if (this.state.status !== "signedIn") return;

    this.update({ status: "signedOut", account: null, notice });
    notify(this.endListeners);
    notify(this.expiryListeners);
  }

  private async restore() {
    const result = await this.options.loadConfig();

    if (!result.ok && result.transient) {
      this.update({ status: "unreachable", configError: result.reason });

      const delay = (this.options.retryDelayMs ?? configRetryDelay)(
        this.retries,
      );

      this.retries += 1;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        void this.retry();
      }, delay);

      return;
    }

    if (!result.ok) {
      this.update({ status: "error", configError: result.reason });

      return;
    }

    this.retries = 0;
    this.update({ configError: null });

    const { providers } = result.config;
    const stored = readStored("local", providerKey);
    const provider = providers.find((item) => item.kind === stored);

    this.update({ providers, provider: provider?.kind ?? null });

    if (!provider) {
      this.signedOutElsewhere = false;
      this.update({ status: "signedOut" });

      return;
    }

    try {
      const adapter = await this.adapterFor(provider);
      const account = await adapter.initialise();

      if (account && this.signedOutElsewhere) {
        // Another tab signed out while this one was restoring.
        if (this.adapter === adapter) this.adapter = null;

        await forgetLocally(adapter);
        this.update({
          status: "signedOut",
          account: null,
          notice: "signedOutElsewhere",
        });
      } else
        this.update(
          account
            ? { status: "signedIn", account }
            : { status: "signedOut", account: null },
        );
    } catch (error) {
      this.update({ status: "signedOut", account: null, ...failure(error) });
    } finally {
      this.signedOutElsewhere = false;
    }
  }

  private async adapterFor(provider: SignInProvider) {
    if (this.adapter?.kind === provider.kind) return this.adapter;

    const adapter = await this.options.createAdapter(provider);

    this.adapter = adapter;

    return adapter;
  }

  private update(change: Partial<AuthState>) {
    this.state = { ...this.state, ...change };

    for (const listener of this.listeners) listener();
  }
}

/** The stored destination after sign-in, once; `/` when there is none. */
export function takeReturnUrl() {
  const value = readStored("session", returnKey);

  writeStored("session", returnKey, null);

  return safeReturnUrl(value ?? "/");
}

/** Builds the adapter for a provider, importing its library on demand. */
export async function createAdapter(
  provider: SignInProvider,
): Promise<AuthAdapter> {
  switch (provider.kind) {
    case "dev": {
      const { createDevAdapter } = await import("./dev-adapter.ts");

      return createDevAdapter();
    }

    case "workos": {
      const { createWorkosAdapter } = await import("./workos-adapter.ts");

      return createWorkosAdapter(provider);
    }

    case "entra": {
      const { createEntraAdapter } = await import("./entra-adapter.ts");

      return createEntraAdapter(provider);
    }

    case "pairing": {
      const { createPairingAdapter } = await import("./pairing-adapter.ts");

      return createPairingAdapter();
    }
  }
}
