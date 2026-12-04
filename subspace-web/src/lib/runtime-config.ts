/**
 * `GET /config.json`: the non-secret sign-in settings the API serves from
 * its own configuration. It is not in `openapi.json`, so its type is written
 * here, and the reader ignores keys it does not know.
 */
import { isRecord } from "@/lib/is-record.ts";

export interface WorkosProvider {
  readonly kind: "workos";
  readonly clientId: string;
  /** A custom AuthKit domain, or null for WorkOS's own. */
  readonly apiHostname: string | null;
}

export interface EntraProvider {
  readonly kind: "entra";
  readonly clientId: string;
  readonly tenantId: string;
  readonly scope: string;
}

export interface DevProvider {
  readonly kind: "dev";
}

/**
 * Workstation pairing: the browser keeps its own key. `/config.json` says
 * so with `pairing: true` rather than in `providers`; the reader adds it
 * last, so the session treats it like any other way to sign in.
 */
export interface PairingProvider {
  readonly kind: "pairing";
}

export type SignInProvider =
  | DevProvider
  | EntraProvider
  | PairingProvider
  | WorkosProvider;

export type ProviderKind = SignInProvider["kind"];

export interface RuntimeConfig {
  readonly version: 1;
  /** In the API's order; only the providers that are on, pairing last. */
  readonly providers: readonly SignInProvider[];
}

export type RuntimeConfigResult =
  | { readonly ok: true; readonly config: RuntimeConfig }
  | {
      readonly ok: false;
      readonly reason: string;
      /**
       * The API could not be reached, or answered for now that it cannot
       * (as during a restart): trying again may work. Otherwise the
       * configuration itself is wrong.
       */
      readonly transient: boolean;
    };

/** Statuses that say "not now" rather than "not set up". */
const transientStatuses: ReadonlySet<number> = new Set([
  408, 429, 500, 502, 503, 504,
]);

function setupError(reason: string): RuntimeConfigResult {
  return { ok: false, reason, transient: false };
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function readProvider(
  value: unknown,
  index: number,
  problems: string[],
): SignInProvider | undefined {
  if (!isRecord(value)) {
    problems.push(`provider ${index + 1} is not an object`);

    return;
  }

  const kind = value["kind"];

  if (kind === "dev") return { kind };

  if (kind === "workos") {
    const clientId = text(value["clientId"]);
    const hostname = value["apiHostname"];

    if (clientId === undefined) {
      problems.push("workos has no clientId");

      return;
    }

    return {
      kind,
      clientId,
      apiHostname:
        typeof hostname === "string" ? (text(hostname) ?? null) : null,
    };
  }

  if (kind === "entra") {
    const clientId = text(value["clientId"]);
    const tenantId = text(value["tenantId"]);
    const scope = text(value["scope"]);

    const missing = Object.entries({ clientId, tenantId, scope }).flatMap(
      ([name, field]) => (field === undefined ? [name] : []),
    );

    if (
      clientId === undefined ||
      tenantId === undefined ||
      scope === undefined
    ) {
      problems.push(`entra has no ${missing.join(", ")}`);

      return;
    }

    return { kind, clientId, tenantId, scope };
  }

  // A provider this app does not know yet; skip it.
  return;
}

/** Reads a parsed `/config.json` body. */
export function parseRuntimeConfig(body: unknown): RuntimeConfigResult {
  if (!isRecord(body))
    return setupError("The configuration is not a JSON object.");

  if (body["version"] !== 1)
    return setupError("The configuration is a version this app does not read.");

  const listed = body["providers"];

  if (!Array.isArray(listed))
    return setupError("The configuration lists no sign-in providers.");

  const problems: string[] = [];
  const pairing = body["pairing"] === true;

  const providers: SignInProvider[] = listed.flatMap(
    (value: unknown, index) => {
      const provider = readProvider(value, index, problems);

      return provider ? [provider] : [];
    },
  );

  if (problems.length > 0)
    return setupError(
      `The configuration is incomplete: ${problems.join("; ")}.`,
    );

  // A deployment may sign people in by pairing alone.
  if (pairing) providers.push({ kind: "pairing" });

  if (providers.length === 0)
    return setupError("The configuration lists no sign-in providers.");

  return { ok: true, config: { version: 1, providers } };
}

/** Fetches and reads `/config.json`; never cached. */
export async function loadRuntimeConfig(
  fetcher: typeof fetch = globalThis.fetch,
): Promise<RuntimeConfigResult> {
  let response: Response;

  try {
    response = await fetcher(
      new URL("/config.json", globalThis.location.origin),
      {
        cache: "no-store",
        headers: { Accept: "application/json" },
      },
    );
  } catch {
    return {
      ok: false,
      reason: "Subspace could not be reached.",
      transient: true,
    };
  }

  if (!response.ok)
    return {
      ok: false,
      reason: `The configuration could not be loaded (HTTP ${response.status}).`,
      transient: transientStatuses.has(response.status),
    };

  let body: unknown;

  try {
    body = await response.json();
  } catch {
    return setupError("The configuration is not valid JSON.");
  }

  return parseRuntimeConfig(body);
}
