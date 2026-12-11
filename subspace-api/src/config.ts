import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Redacted } from "effect";
import { databaseSettings } from "./db/settings";
import { canonicalName } from "./usernames";
import { githubConfig } from "./github-app";
import { mcpAccess } from "./mcp-access";
import { slackDecisionRelayConfig } from "./slack-decision-relay";
import { organisations } from "./schema";
import { isUuid } from "./validation";
import { webOrigin } from "./web-origin";

const providerNames = organisations.provider.enumValues;
/**
 * How an organisation's people sign in: with an identity provider's tokens, or, for `pairing`,
 * only with the device keys they pair with single-use invites (see `pairing.ts`).
 */
export type Provider = (typeof providerNames)[number];
const isProvider = (name: string): name is Provider =>
  (providerNames as readonly string[]).includes(name);

export function authProviders(env: NodeJS.ProcessEnv): ReadonlySet<Provider> {
  const names = (env.AUTH_PROVIDERS ?? "workos").split(",").map((name) => name.trim());
  if (!names.every(isProvider)) {
    throw new Error("AUTH_PROVIDERS must contain workos, entra, dev or pairing");
  }
  const providers = new Set(names);
  if (providers.has("dev") && env.NODE_ENV === "production") {
    throw new Error("Dev auth is only available outside production");
  }
  if (providers.has("dev") && env.ENABLE_DEV_AUTH !== "true") {
    throw new Error("Dev auth requires ENABLE_DEV_AUTH=true");
  }
  return providers;
}

export function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** A WorkOS client ID as the dashboard shows it. The desktop's
 * `SUBSPACE_WORKOS_CLIENT_ID` and `workos_client_id` use the same rule. */
export const WORKOS_CLIENT_ID_PATTERN = /^client_[A-Za-z0-9]{1,121}$/;

function workosClientId(env: NodeJS.ProcessEnv) {
  const value = required(env, "WORKOS_CLIENT_ID");
  if (!WORKOS_CLIENT_ID_PATTERN.test(value)) {
    throw new Error("WORKOS_CLIENT_ID must be client_ followed by letters and digits");
  }
  return value;
}

function requiredUuid(env: NodeJS.ProcessEnv, name: string) {
  const value = required(env, name).toLowerCase();
  if (!isUuid(value)) throw new Error(`${name} must be a UUID`);
  return value;
}

function integerSetting(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
) {
  const value = Number(env[name] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * The providers whose first valid token registers an unknown person as a member. It is off
 * unless listed, so an upgrade never widens who has access. Only `entra` is accepted: WorkOS
 * needs an organisation allow-list first, and development sign-in registers its own members.
 * An empty value or `none` is off.
 */
export function autoRegister(
  env: NodeJS.ProcessEnv,
  providers: ReadonlySet<string>,
): ReadonlySet<Provider> {
  const names = (env.AUTO_REGISTER ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0 || (names.length === 1 && names[0] === "none")) return new Set();
  for (const name of names) {
    if (name === "workos") {
      throw new Error(
        "AUTO_REGISTER does not accept workos yet: WorkOS registration needs an organisation allow-list",
      );
    }
    if (name !== "entra") throw new Error("AUTO_REGISTER must be entra, none or empty");
    if (!providers.has(name)) {
      throw new Error("AUTO_REGISTER must name a provider in AUTH_PROVIDERS");
    }
  }
  return new Set(names as Provider[]);
}

/** Whether first sign-in registration may register an Entra guest. Off unless `true`. */
function entraRegisterGuests(env: NodeJS.ProcessEnv) {
  const value = env.ENTRA_REGISTER_GUESTS?.trim() || "false";
  if (value !== "true" && value !== "false") {
    throw new Error("ENTRA_REGISTER_GUESTS must be true or false");
  }
  return value === "true";
}

/** The Entra app role that makes a person an administrator, checked on every request. */
function entraAdminRole(env: NodeJS.ProcessEnv, providers: ReadonlySet<string>) {
  const value = env.ENTRA_ADMIN_ROLE?.trim();
  if (!value) return null;
  if (!providers.has("entra")) throw new Error("ENTRA_ADMIN_ROLE needs entra in AUTH_PROVIDERS");
  if (value.length > 256 || /\s/u.test(value)) {
    throw new Error("ENTRA_ADMIN_ROLE must be one app role value without whitespace");
  }
  return value;
}

/**
 * Names no person or agent may be given as a username, beside the built-in IRC service names:
 * operator names and the IRC server's existing accounts. RESERVED_USERNAMES is a comma-separated
 * list, and RESERVED_USERNAMES_FILE a file of names separated by commas, spaces or new lines, in
 * which a line starting with # is a comment. Both may be set. Names compare in ASCII lower case.
 */
export function reservedUsernames(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const file = env.RESERVED_USERNAMES_FILE?.trim();
  let listed = "";
  if (file) {
    try {
      listed = readFileSync(file, "utf8");
    } catch {
      throw new Error("RESERVED_USERNAMES_FILE must name a readable file");
    }
  }
  const names = [
    ...(env.RESERVED_USERNAMES ?? "").split(","),
    ...listed
      .split(/\r?\n/u)
      .filter((line) => !line.trim().startsWith("#"))
      .flatMap((line) => line.split(/[\s,]+/u)),
  ]
    .map((name) => canonicalName(name.trim()))
    .filter(Boolean);
  for (const name of names) {
    if (!/^[\x21-\x7e]{1,64}$/u.test(name)) {
      throw new Error(
        "RESERVED_USERNAMES and RESERVED_USERNAMES_FILE must hold names of up to 64 printable ASCII characters",
      );
    }
  }
  return new Set(names);
}

/**
 * A secret from the environment or from a file named in `<name>_FILE`, trimmed, of at least
 * `minimumBytes` bytes. Null when neither is set; an error for both, a missing or empty file, or
 * a short secret.
 */
function secretSetting(env: NodeJS.ProcessEnv, name: string, minimumBytes: number) {
  const value = env[name]?.trim();
  const file = env[`${name}_FILE`]?.trim();
  if (value && file) throw new Error(`Set ${name} or ${name}_FILE, not both`);
  let secret = value;
  if (file) {
    try {
      secret = readFileSync(file, "utf8").trim();
    } catch {
      throw new Error(`${name}_FILE must name a readable file`);
    }
    if (!secret) throw new Error(`${name}_FILE must not be empty`);
  }
  if (!secret) return null;
  if (Buffer.byteLength(secret, "utf8") < minimumBytes) {
    throw new Error(`${name} must be at least ${minimumBytes} bytes`);
  }
  return secret;
}

function managedHeadscale(env: NodeJS.ProcessEnv, pairing: boolean) {
  const raw = env.HEADSCALE_COORDINATOR_URL?.trim();
  const secret = secretSetting(env, "HEADSCALE_API_KEY", 24);
  const user = env.HEADSCALE_WORKSTATION_USER?.trim();
  const operatorUser = env.HEADSCALE_OPERATOR_USER?.trim();
  const organisationId = env.HEADSCALE_ORGANISATION_ID?.trim();
  if (!raw && !secret && !user && !operatorUser && !organisationId) return null;
  const url = raw && URL.canParse(raw) ? new URL(raw) : null;
  if (
    !pairing ||
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !secret ||
    !user ||
    !organisationId ||
    !isUuid(organisationId)
  ) {
    throw new Error(
      "Managed Headscale needs pairing, the HTTPS coordinator origin, an API key, a workstation user and an organisation UUID.",
    );
  }
  return {
    url: url.origin,
    key: Redacted.make(secret),
    user,
    operatorUser: operatorUser || undefined,
    organisationId: organisationId.toLowerCase(),
  };
}

/** An IRC server's host in canonical form: ASCII lower case, without IPv6 brackets. */
export const canonicalHost = (host: string) =>
  canonicalName(host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host);

const hostShape = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?|[0-9a-fA-F:.]*:[0-9a-fA-F:.]*)$/u;

/**
 * IRC_AUTH_SERVERS: the hosts, each optionally with a port, at which this deployment's IRC server
 * is reached, comma-separated, such as `irc.example.com:6697,[2001:db8::1]`. A credential is
 * issued only for one of them and is bound to its host.
 */
export function ircServers(value: string) {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const bracketed = /^\[([^\]]+)\](?::([0-9]+))?$/u.exec(entry);
      const plain = /^([^:]+)(?::([0-9]+))?$/u.exec(entry);
      const [host, port] = bracketed
        ? [bracketed[1]!, bracketed[2]]
        : plain
          ? [plain[1]!, plain[2]]
          : [entry, undefined];
      const number = port === undefined ? null : Number(port);
      if (
        !hostShape.test(host) ||
        host.length > 253 ||
        (number !== null && (!Number.isInteger(number) || number < 1 || number > 65535))
      ) {
        throw new Error(
          "IRC_AUTH_SERVERS must be comma-separated hosts, each optionally with :port, such as irc.example.com:6697",
        );
      }
      return { host: canonicalHost(host), port: number };
    });
}

/**
 * IRC sign-in through the API: the secret that signs short-lived IRC credentials, the IRC servers
 * they may be issued for, and the hook Ergo's auth-script calls, with its bearer token and the one
 * organisation its server serves. Setting only some of them is refused rather than left inert.
 */
function ircSignIn(env: NodeJS.ProcessEnv, providers: ReadonlySet<string>) {
  const credentialSecret = secretSetting(env, "IRC_CREDENTIAL_SECRET", 32);
  const hookToken = secretSetting(env, "IRC_AUTH_HOOK_TOKEN", 32);
  const organisation = env.IRC_AUTH_ORGANISATION?.trim();
  const servers = ircServers(env.IRC_AUTH_SERVERS ?? "");
  if (Boolean(hookToken) !== Boolean(organisation)) {
    throw new Error("Set IRC_AUTH_HOOK_TOKEN and IRC_AUTH_ORGANISATION together");
  }
  if (hookToken && !credentialSecret) {
    throw new Error("The IRC auth hook needs IRC_CREDENTIAL_SECRET");
  }
  if (credentialSecret && servers.length === 0) {
    throw new Error("IRC_CREDENTIAL_SECRET needs IRC_AUTH_SERVERS, the hosts of this IRC server");
  }
  if (!credentialSecret && servers.length > 0) {
    throw new Error("IRC_AUTH_SERVERS needs IRC_CREDENTIAL_SECRET");
  }
  if (hookToken && hookToken === credentialSecret) {
    throw new Error("IRC_AUTH_HOOK_TOKEN and IRC_CREDENTIAL_SECRET must be different secrets");
  }
  const secret = credentialSecret === null ? null : Redacted.make(credentialSecret);
  const headquarters = ircServers(env.IRC_HQ_SERVER ?? "");
  const nominated = headquarters[0];
  const headquartersServer = nominated && { host: nominated.host, port: nominated.port ?? 6697 };
  if (
    headquartersServer &&
    (headquarters.length !== 1 ||
      !hookToken ||
      !servers.some(
        ({ host, port }) =>
          host === headquartersServer.host && (port === null || port === headquartersServer.port),
      ))
  ) {
    throw new Error(
      "IRC_HQ_SERVER must name one managed IRC server in IRC_AUTH_SERVERS with the auth hook enabled",
    );
  }
  if (!hookToken || !organisation)
    return { credentialSecret: secret, servers, headquartersServer: null, hook: null };
  if (!/^[\x21-\x7e]+$/u.test(hookToken)) {
    throw new Error("IRC_AUTH_HOOK_TOKEN must be printable ASCII without spaces");
  }
  const separator = organisation.indexOf(":");
  const provider = organisation.slice(0, separator);
  let externalOrganisation = organisation.slice(separator + 1);
  if (separator < 1 || !externalOrganisation || !isProvider(provider)) {
    throw new Error("IRC_AUTH_ORGANISATION must be <provider>:<organisation>, such as dev:local");
  }
  if (!providers.has(provider)) {
    throw new Error("IRC_AUTH_ORGANISATION must name a provider in AUTH_PROVIDERS");
  }
  if (provider === "entra") {
    externalOrganisation = externalOrganisation.toLowerCase();
    if (!isUuid(externalOrganisation)) {
      throw new Error("IRC_AUTH_ORGANISATION must name an Entra tenant by its UUID");
    }
  }
  return {
    credentialSecret: secret,
    servers,
    headquartersServer: headquartersServer ?? null,
    hook: {
      token: Redacted.make(hookToken),
      provider: provider as Provider,
      externalOrganisation,
    },
  };
}

/**
 * AGENT_TOKEN_AUDIENCE: the API's public origin, as clients reach it through any proxy, which
 * every agent token names in `aud`: the scheme, host and optional port, with no path or trailing
 * slash, in the form a URL's origin takes (lower-case host, no default port). Null when unset, and
 * agent tokens are then refused.
 */
export const agentTokenAudience = (env: NodeJS.ProcessEnv) =>
  publicOrigin(env, "AGENT_TOKEN_AUDIENCE");

function rearAdmiralDocumentWrites(env: NodeJS.ProcessEnv, agentAudience: string | null) {
  const value = env.REAR_ADMIRAL_DOCUMENT_WRITES?.trim() || "true";
  if (value !== "true" && value !== "false") {
    throw new Error("REAR_ADMIRAL_DOCUMENT_WRITES must be true or false");
  }
  return value === "true" && agentAudience !== null;
}

/**
 * DEVICE_TOKEN_AUDIENCE: the origin every device token names in `aud`, in the same form, when
 * people's workstations reach the API by another name than the officers, such as a private DNS
 * name. AGENT_TOKEN_AUDIENCE when unset. Pairing (AUTH_PROVIDERS has `pairing`) needs one of the
 * two, and it must be https unless its host is loopback: see `pairingAudience`. It is configured,
 * never taken from a request's Host header.
 */
export const deviceTokenAudience = (env: NodeJS.ProcessEnv) =>
  publicOrigin(env, "DEVICE_TOKEN_AUDIENCE") ?? agentTokenAudience(env);

function publicOrigin(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name]?.trim();
  if (!value) return null;
  let origin: string | undefined;
  try {
    const url = new URL(value);
    origin = url.protocol === "https:" || url.protocol === "http:" ? url.origin : undefined;
  } catch {
    origin = undefined;
  }
  if (origin !== value) {
    throw new Error(
      `${name} must be the API's public origin, such as https://api.example.com: scheme, lower-case host and optional port, with no path or trailing slash`,
    );
  }
  return value;
}

const loopback = ["127.0.0.1", "::1", "localhost"];

/** Whether an origin's host is this machine: `localhost`, 127.0.0.0/8 or `[::1]`. */
const isLoopbackOrigin = (origin: string) => {
  const { hostname } = new URL(origin);
  return (
    hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/u.test(hostname)
  );
};

/**
 * The validated device token audience when pairing is on, or null when it is off. Workstations
 * send invites to it and sign tokens for it, so it must be https: pinning the audience does not
 * protect an invite sent in plain text. Plain http is allowed only on a loopback host, for
 * development. TLS may end at a trusted proxy, as long as workstations reach it through https.
 */
export function pairingAudience(env: NodeJS.ProcessEnv, providers: ReadonlySet<Provider>) {
  const audience = deviceTokenAudience(env);
  if (!providers.has("pairing")) return null;
  if (!audience) throw new Error("Pairing needs DEVICE_TOKEN_AUDIENCE or AGENT_TOKEN_AUDIENCE");
  if (!audience.startsWith("https://") && !isLoopbackOrigin(audience)) {
    const name = env.DEVICE_TOKEN_AUDIENCE?.trim()
      ? "DEVICE_TOKEN_AUDIENCE"
      : "AGENT_TOKEN_AUDIENCE, the device token audience while DEVICE_TOKEN_AUDIENCE is unset,";
    throw new Error(
      `Pairing needs https: ${name} must be an https origin unless its host is loopback`,
    );
  }
  return audience;
}

/**
 * The optional agent-only listener. A request on it names its registered agent in a header and
 * needs no token, so it trusts its network as development sign-in does: loopback, or local-only
 * container port publishing, and never in production.
 */
function agentListener(
  env: NodeJS.ProcessEnv,
  providers: ReadonlySet<string>,
  mainHostname: string,
  mainPort: number,
) {
  const raw = env.AGENT_PORT?.trim();
  if (!raw) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("AGENT_PORT must be a valid TCP port");
  }
  if (port === mainPort) throw new Error("AGENT_PORT must differ from PORT");
  if (env.NODE_ENV === "production") {
    throw new Error("The agent listener is only available outside production");
  }
  const hostname = env.AGENT_HOST?.trim() || mainHostname;
  if (!loopback.includes(hostname) && env.DEV_CONTAINER_LOCAL_ONLY !== "true") {
    throw new Error(
      "The agent listener needs a loopback address or local-only container port publishing",
    );
  }
  const organisation = env.AGENT_ORGANISATION?.trim() || (providers.has("dev") ? "dev:local" : "");
  const separator = organisation.indexOf(":");
  const provider = organisation.slice(0, separator);
  const externalId = organisation.slice(separator + 1);
  if (separator < 1 || !externalId || !isProvider(provider)) {
    throw new Error("AGENT_ORGANISATION must be <provider>:<organisation>, such as dev:local");
  }
  if (!providers.has(provider)) {
    throw new Error("AGENT_ORGANISATION must name a provider in AUTH_PROVIDERS");
  }
  return { hostname, port, provider: provider as Provider, externalOrganisation: externalId };
}

/**
 * WEB_DIR: the built web app (`subspace-web/dist`), served at `/` when set. It must be a directory
 * holding `index.html`, checked here so a wrong path stops the API at start rather than serving
 * 404s. Null when unset.
 */
export function webDirectory(env: NodeJS.ProcessEnv) {
  const value = env.WEB_DIR?.trim();
  if (!value) return null;
  const directory = resolve(value);
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`WEB_DIR must name the built web app's directory: ${value}`);
  }
  if (!statSync(join(directory, "index.html"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`WEB_DIR must hold the built web app's index.html: ${value}`);
  }
  return directory;
}

/**
 * MCP Apps: MCP_APPS_WEB_URL, the web app's HTTPS origin that views and summaries link to, with no
 * path or trailing slash, or null when unset; MCP_APPS_BUNDLE, the built view, relative to the
 * working directory, or `dist/mcp-apps/subspace-views.html`; and MCP_SESSION_SECRET, at least 32
 * bytes, which signs the MCP session IDs that carry a host's MCP Apps support, or null for a key
 * made at start. Any other web value is refused.
 */
export function mcpApps(env: NodeJS.ProcessEnv) {
  const web = env.MCP_APPS_WEB_URL?.trim() || null;
  const origin = web && webOrigin(web);
  if (web && !origin) {
    throw new Error(
      "MCP_APPS_WEB_URL must be the web app's HTTPS origin, such as https://subspace.example.com: lower-case host and optional port, with no path or trailing slash",
    );
  }
  const bundle = env.MCP_APPS_BUNDLE?.trim();
  const sessionSecret = secretSetting(env, "MCP_SESSION_SECRET", 32);
  return {
    webOrigin: origin,
    bundlePath: bundle
      ? resolve(bundle)
      : join(import.meta.dir, "../dist/mcp-apps/subspace-views.html"),
    sessionSecret: sessionSecret === null ? null : Redacted.make(sessionSecret),
  };
}

const dnsName =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/u;

/**
 * The web app's sign-in settings that the API does not need itself, published in `/config.json`:
 * WEB_WORKOS_API_HOSTNAME, a custom AuthKit domain the browser talks to instead of
 * api.workos.com, and WEB_ENTRA_SCOPE, the scope the browser asks Entra for instead of
 * `api://<ENTRA_AUDIENCE>/<ENTRA_SCOPE>`.
 */
function webSignIn(env: NodeJS.ProcessEnv, providers: ReadonlySet<string>) {
  const hostname = env.WEB_WORKOS_API_HOSTNAME?.trim().toLowerCase() || null;
  if (hostname !== null) {
    if (!providers.has("workos")) {
      throw new Error("WEB_WORKOS_API_HOSTNAME needs workos in AUTH_PROVIDERS");
    }
    if (!dnsName.test(hostname)) {
      throw new Error(
        "WEB_WORKOS_API_HOSTNAME must be a host name without scheme, port or path, such as auth.example.com",
      );
    }
  }
  const scope = env.WEB_ENTRA_SCOPE?.trim() || null;
  if (scope !== null) {
    if (!providers.has("entra")) throw new Error("WEB_ENTRA_SCOPE needs entra in AUTH_PROVIDERS");
    if (scope.length > 512 || !/^[\x21-\x7e]+$/u.test(scope)) {
      throw new Error("WEB_ENTRA_SCOPE must be one scope of printable ASCII without spaces");
    }
  }
  return { workosApiHostname: hostname, entraScope: scope };
}

export function config(env: NodeJS.ProcessEnv = process.env) {
  const providers = authProviders(env);
  const workosSignIn = env.WORKOS_SIGN_IN_ENABLED ?? "true";
  if (workosSignIn !== "true" && workosSignIn !== "false") {
    throw new Error("WORKOS_SIGN_IN_ENABLED must be true or false");
  }
  if (workosSignIn === "false" && (!providers.has("workos") || !providers.has("pairing"))) {
    throw new Error("Disabling WorkOS sign-in needs workos and pairing in AUTH_PROVIDERS");
  }
  const port = Number(env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("PORT must be a valid TCP port");
  }
  const hostname = env.HOST ?? "127.0.0.1";
  if (
    providers.has("dev") &&
    !loopback.includes(hostname) &&
    env.DEV_CONTAINER_LOCAL_ONLY !== "true"
  ) {
    throw new Error(
      "Dev sign-in needs a loopback listener or local-only container port publishing",
    );
  }
  const deviceAudience = pairingAudience(env, providers);
  const browserOrigin = publicOrigin(env, "WEB_PUBLIC_ORIGIN") ?? deviceAudience;
  if (browserOrigin && !browserOrigin.startsWith("https://") && !isLoopbackOrigin(browserOrigin)) {
    throw new Error("WEB_PUBLIC_ORIGIN must use https unless its host is loopback");
  }
  const directory = webDirectory(env);
  const agent = agentListener(env, providers, hostname, port);
  const adminRole = entraAdminRole(env, providers);
  const managementSecret = secretSetting(env, "FLEET_MANAGEMENT_SESSION_SECRET", 32);
  const managementFleets = (env.FLEET_MANAGEMENT_FLEETS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
  const officerCodeFleets = (env.FLEET_OFFICER_CODE_FLEETS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
  const operatorFleets = [...managementFleets, ...officerCodeFleets];
  if (
    operatorFleets.some((id) => !isUuid(id)) ||
    Boolean(managementSecret) !== operatorFleets.length > 0 ||
    (managementSecret && !providers.has("pairing"))
  ) {
    throw new Error("Fleet management needs pairing, a session secret and a list of fleet UUIDs.");
  }
  const ircPort = Number(env.DEV_IRC_PORT ?? "6667");
  if (!Number.isInteger(ircPort) || ircPort < 1 || ircPort > 65535) {
    throw new Error("DEV_IRC_PORT must be a valid TCP port");
  }

  const officerAudience = agentTokenAudience(env);
  const workosEnabled = providers.has("workos") && workosSignIn === "true";
  return {
    database: databaseSettings(env),
    updates: {
      perUser: integerSetting(env, "SSE_MAX_STREAMS_PER_USER", 16, 1, 1000),
      total: integerSetting(env, "SSE_MAX_STREAMS", 256, 1, 10_000),
    },
    github: githubConfig(env),
    slackDecisionRelay: slackDecisionRelayConfig(
      env.SLACK_DECISION_RELAY,
      adminRole ? "lowerOfBoth" : "provisioned",
    ),
    hostname,
    port,
    agent,
    /** The web app: its built files, served at `/` when set, and its own sign-in settings. */
    web: {
      directory,
      pairingUrl: directory && deviceAudience && browserOrigin ? `${browserOrigin}/pair` : null,
      ...webSignIn(env, providers),
    },
    /**
     * The MCP Apps view's web link, built bundle and session secret; the main listener reads the
     * bundle at start.
     */
    mcpApps: mcpApps(env),
    /** The providers in AUTH_PROVIDERS: the organisations this deployment serves sign in with them. */
    providers,
    agentTokenAudience: officerAudience,
    rearAdmiralDocumentWrites: rearAdmiralDocumentWrites(env, officerAudience),
    /** The device token audience while AUTH_PROVIDERS has pairing, which turns pairing on. */
    deviceTokenAudience: deviceAudience,
    autoRegister: autoRegister(env, providers),
    reservedUsernames: reservedUsernames(env),
    irc: ircSignIn(env, providers),
    headscale: managedHeadscale(env, providers.has("pairing")),
    fleetManagement: managementSecret
      ? {
          secret: Redacted.make(managementSecret),
          fleets: new Set(managementFleets),
          officerCodeFleets: new Set(officerCodeFleets),
          openCodeRosters: openCodePairingRosters(
            env.FLEET_OPENCODE_PAIRING_ROSTERS,
            officerCodeFleets,
          ),
          entraAdminRole: adminRole,
        }
      : null,
    dev: providers.has("dev")
      ? {
          keyPath: env.DEV_KEY_PATH ?? ".data/dev-signing-key",
          channels: env.DEV_CHANNELS ?? "#subspace",
          ircHost: env.DEV_IRC_HOST ?? "127.0.0.1",
          ircPort,
        }
      : null,
    workos: workosEnabled
      ? {
          clientId: workosClientId(env),
          issuer: env.WORKOS_ISSUER?.trim() || "https://api.workos.com/",
          audience: env.WORKOS_AUDIENCE?.trim() || undefined,
          jwksUrl: env.WORKOS_JWKS_URL?.trim() || undefined,
        }
      : null,
    entra: providers.has("entra")
      ? {
          tenantId: requiredUuid(env, "ENTRA_TENANT_ID"),
          clientId: requiredUuid(env, "ENTRA_CLIENT_ID"),
          audience: requiredUuid(env, "ENTRA_AUDIENCE"),
          scope: env.ENTRA_SCOPE ?? "API.Access",
          adminRole,
          registerGuests: entraRegisterGuests(env),
        }
      : null,
    /** Hosted MCP clients' origins and OAuth for `/mcp`, on the main listener only; off when unset. */
    mcpAccess: mcpAccess(env, workosEnabled),
  };
}

export type Config = ReturnType<typeof config>;
import { openCodePairingRosters } from "./opencode-pairing-roster";
