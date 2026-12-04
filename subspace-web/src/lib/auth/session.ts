import { PairingRefusedError } from "@/lib/pairing/refusals.ts";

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

export type AuthStatus =
  /** Reading the configuration and restoring a session. */
  | "initialising"
  | "signedOut"
  /** Waiting for a provider (or the development token). */
  | "signingIn"
  | "signedIn"
  /** The configuration is missing or broken; nobody can sign in. */
  | "error";

/**
 * Why the person is back on the sign-in page. `unpaired`: the API refused
 * this browser's paired key, which was then forgotten. `pairingChanged`:
 * the API stopped pairing, or expects keys for a new address; the key is
 * kept.
 */
export type AuthNotice =
  | "cancelled"
  | "expired"
  | "failed"
  | "pairingChanged"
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
}

const providerKey = "subspace.auth.provider";
const returnKey = "subspace.auth.returnUrl";

function read(storage: () => Storage, key: string) {
  try {
    return storage().getItem(key);
  } catch {
    return null;
  }
}

function write(storage: () => Storage, key: string, value: string | null) {
  try {
    if (value === null) storage().removeItem(key);
    else storage().setItem(key, value);
  } catch {
    // Storage can be blocked; sign-in still works within the page.
  }
}

const local = () => globalThis.localStorage;
const session = () => globalThis.sessionStorage;

type Listener = () => void;

function notify(listeners: ReadonlySet<Listener>) {
  for (const listener of listeners) listener();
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
  private readonly options: AuthSessionOptions;

  public constructor(options: AuthSessionOptions) {
    this.options = options;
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

  /** Resolves once `initialise` has finished. */
  public async ready() {
    return this.initialise();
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

    write(session, returnKey, safeReturnUrl(returnUrl));
    write(local, providerKey, kind);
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

  /** Ends the session. The app then shows the sign-in page. */
  public async signOut() {
    const { adapter } = this;

    this.adapter = null;
    write(local, providerKey, null);
    this.update({ status: "signedOut", account: null, notice: null });
    notify(this.endListeners);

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

  /** The session ended without the person asking. Repeated calls do nothing. */
  private expire(notice: AuthNotice) {
    if (this.state.status !== "signedIn") return;

    this.update({ status: "signedOut", account: null, notice });
    notify(this.endListeners);
    notify(this.expiryListeners);
  }

  private async restore() {
    const result = await this.options.loadConfig();

    if (!result.ok) {
      this.update({ status: "error", configError: result.reason });

      return;
    }

    const { providers } = result.config;
    const stored = read(local, providerKey);
    const provider = providers.find((item) => item.kind === stored);

    this.update({ providers, provider: provider?.kind ?? null });

    if (!provider) {
      this.update({ status: "signedOut" });

      return;
    }

    try {
      const adapter = await this.adapterFor(provider);
      const account = await adapter.initialise();

      this.update(
        account
          ? { status: "signedIn", account }
          : { status: "signedOut", account: null },
      );
    } catch (error) {
      this.update({ status: "signedOut", account: null, ...failure(error) });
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
  const value = read(session, returnKey);

  write(session, returnKey, null);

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
