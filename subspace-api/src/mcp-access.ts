import { Context, Effect, Layer, type Types } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { createRemoteJWKSet, customFetch, decodeJwt, jwtVerify, type JWTPayload } from "jose";
import { externalClockTolerance, type RemoteFetch, type VerifiedIdentity } from "./auth";
import type { Config } from "./config";

/**
 * Hosted MCP clients, such as claude.ai, Claude mobile and ChatGPT, which reach `/mcp` from their
 * own servers through a published route (see `docs/mcp-public-access.md` at the repository root).
 * Everything here is off unless configured, and only the main listener applies it: the agent
 * listener keeps refusing every Origin and serves no OAuth metadata.
 */
export interface McpAccess {
  /** MCP_ALLOWED_ORIGINS: exact HTTPS origins admitted to `/mcp` beside clients that send none. */
  readonly allowedOrigins: ReadonlySet<string>;
  /** OAuth discovery and token acceptance, when MCP_RESOURCE_URL and MCP_AUTHORIZATION_SERVERS are both set. */
  readonly oauth: McpOAuth | null;
}

export interface McpOAuth {
  /** MCP_RESOURCE_URL: the public HTTPS URL of `/mcp`, in canonical form. */
  readonly resource: string;
  /** MCP_AUTHORIZATION_SERVERS: the WorkOS AuthKit issuers, the first being the one Claude uses. */
  readonly authorizationServers: readonly string[];
  /** The RFC 9728 metadata URL for the resource: its origin, the well-known path, then `/mcp`. */
  readonly metadataUrl: string;
}

export const mcpAccessOff: McpAccess = { allowedOrigins: new Set(), oauth: null };

const mcpPath = "/mcp";
const metadataPath = "/.well-known/oauth-protected-resource";

const parse = (value: string) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** An exact HTTPS origin: scheme and lower-case host with an optional port, nothing else. */
const isHttpsOrigin = (value: string) => {
  const url = parse(value);
  return url?.protocol === "https:" && url.origin === value && !value.includes("*");
};

/** An HTTPS issuer URL in canonical form: no trailing slash, credentials, query or fragment. */
const isIssuer = (value: string) => {
  const url = parse(value);
  return (
    url?.protocol === "https:" &&
    `${url.origin}${url.pathname.replace(/\/$/u, "")}` === value &&
    !value.includes("*")
  );
};

function allowedOrigins(env: NodeJS.ProcessEnv) {
  const origins = list(env.MCP_ALLOWED_ORIGINS);
  if (!origins.every(isHttpsOrigin)) {
    throw new Error(
      "MCP_ALLOWED_ORIGINS must list exact HTTPS origins separated by commas, such as https://claude.ai: scheme and lower-case host with an optional port, without a path, trailing slash or wildcard",
    );
  }
  return new Set(origins);
}

function resourceUrl(env: NodeJS.ProcessEnv) {
  const value = env.MCP_RESOURCE_URL?.trim();
  if (!value) return null;
  const url = parse(value);
  if (url?.protocol !== "https:" || `${url.origin}${mcpPath}` !== value || value.includes("*")) {
    throw new Error(
      "MCP_RESOURCE_URL must be the public HTTPS URL of /mcp, such as https://mcp.example.com/mcp: lower-case host and optional port, with no trailing slash, query or fragment",
    );
  }
  return value;
}

function authorizationServers(env: NodeJS.ProcessEnv) {
  const issuers = list(env.MCP_AUTHORIZATION_SERVERS);
  if (!issuers.every(isIssuer)) {
    throw new Error(
      "MCP_AUTHORIZATION_SERVERS must list HTTPS issuer URLs separated by commas, such as https://auth.example.com, without a trailing slash, query or fragment",
    );
  }
  return [...new Set(issuers)];
}

/**
 * The hosted MCP client settings from the environment, refusing invalid values at start. OAuth is
 * on only when both MCP_RESOURCE_URL and MCP_AUTHORIZATION_SERVERS are set, and then needs WorkOS
 * sign-in, because the API verifies hosted clients' tokens as WorkOS AuthKit access tokens.
 */
export function mcpAccess(env: NodeJS.ProcessEnv, options: Pick<Config, "workos">): McpAccess {
  const origins = allowedOrigins(env);
  const resource = resourceUrl(env);
  const issuers = authorizationServers(env);
  if (!resource || issuers.length === 0) return { allowedOrigins: origins, oauth: null };
  if (!options.workos) {
    throw new Error(
      "MCP_RESOURCE_URL and MCP_AUTHORIZATION_SERVERS need WorkOS sign-in, workos in AUTH_PROVIDERS with WORKOS_SIGN_IN_ENABLED not false: the API verifies hosted clients' tokens as WorkOS AuthKit access tokens",
    );
  }
  return {
    allowedOrigins: origins,
    oauth: {
      resource,
      authorizationServers: issuers,
      metadataUrl: `${new URL(resource).origin}${metadataPath}${mcpPath}`,
    },
  };
}

/**
 * The origins `/mcp` admits beside requests without one. The main listener provides
 * MCP_ALLOWED_ORIGINS; anywhere else it is empty, so every Origin is refused.
 */
export const McpAllowedOrigins = Context.Reference<ReadonlySet<string>>(
  "subspace/McpAllowedOrigins",
  { defaultValue: () => new Set() },
);

/** Whether a request is for the MCP endpoint, whatever its query. */
export const isMcpRequest = (request: HttpServerRequest.HttpServerRequest) =>
  request.url.split("?", 1)[0] === mcpPath;

/** A required string claim of at most 256 characters. */
function claim(payload: JWTPayload, key: string) {
  const value = payload[key];
  if (typeof value !== "string" || !value || value.length > 256) {
    throw new Error("Missing or invalid token claim");
  }
  return value;
}

export type McpTokenVerifier = (token: string) => Promise<VerifiedIdentity | null>;

/**
 * Verifies an access token that WorkOS AuthKit issued to a hosted MCP client, or returns null
 * while OAuth is off. Such a token is not a session token for the API's own WorkOS client: its
 * issuer is the AuthKit domain, its keys are that domain's, its `client_id` names the MCP client
 * and it may carry no `sid`, so the API's WorkOS verifier refuses it. This one accepts it only
 * for exactly MCP_RESOURCE_URL (`aud`), from exactly one of MCP_AUTHORIZATION_SERVERS (`iss`),
 * signed with RS256 by that issuer's keys, for a person in an organisation (`sub`, `org_id`),
 * and never an AI agent's or an exchanged token. The bearer middleware uses it on `/mcp` only;
 * the person must still be an active member, as with any other sign-in.
 */
export function mcpTokenVerifier(
  access: McpAccess,
  fetchRemote: RemoteFetch = fetch,
): McpTokenVerifier | null {
  if (!access.oauth) return null;
  const { resource } = access.oauth;
  const verifiers = new Map(
    access.oauth.authorizationServers.map((issuer) => {
      const keys = createRemoteJWKSet(new URL(`${issuer}/oauth2/jwks`), {
        [customFetch]: fetchRemote,
      });
      const verify = async (token: string): Promise<VerifiedIdentity> => {
        const { payload } = await jwtVerify(token, keys, {
          issuer,
          audience: resource,
          algorithms: ["RS256"],
          clockTolerance: externalClockTolerance,
          requiredClaims: ["exp", "sub", "org_id"],
        });
        // WorkOS signs AI agents' tokens with the same issuer, and an exchanged token (`act`)
        // acts for another application: neither is a person's own sign-in through a client.
        if (payload.sub_profile === "ai_agent" || payload.act !== undefined) {
          throw new Error("Unexpected AuthKit token kind");
        }
        return {
          provider: "workos",
          expiresAt: payload.exp!,
          ...(typeof payload.iat === "number" ? { issuedAt: payload.iat } : {}),
          subject: claim(payload, "sub"),
          externalOrganisation: claim(payload, "org_id"),
        };
      };
      return [issuer, verify] as const;
    }),
  );
  return async (token) => {
    if (!token || token.length > 16_384) return null;
    try {
      // The unverified issuer only selects a verifier, which checks the signature and claims.
      const issuer = decodeJwt(token).iss;
      const verify = issuer ? verifiers.get(issuer) : undefined;
      return verify ? await verify(token) : null;
    } catch {
      return null;
    }
  };
}

const metadataHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

/**
 * `GET /.well-known/oauth-protected-resource` and its RFC 9728 form for `/mcp`, unauthenticated,
 * on the main listener only: the protected resource metadata while OAuth is on, otherwise 404,
 * so the web app never answers for them either.
 */
export function mcpMetadataRoutes(access: McpAccess) {
  const response = access.oauth
    ? HttpServerResponse.jsonUnsafe(
        {
          resource: access.oauth.resource,
          authorization_servers: access.oauth.authorizationServers,
          bearer_methods_supported: ["header"],
          resource_name: "Subspace",
        },
        { headers: metadataHeaders },
      )
    : HttpServerResponse.text("Not Found", { status: 404, headers: metadataHeaders });
  return Layer.mergeAll(
    HttpRouter.add("GET", metadataPath, Effect.succeed(response)),
    HttpRouter.add("GET", `${metadataPath}${mcpPath}`, Effect.succeed(response)),
  );
}

/**
 * Adds the RFC 9728 challenge to every 401 from `/mcp` while OAuth is on, so a hosted client can
 * find the authorisation server: `invalid_token` when a bearer token was presented (RFC 6750).
 * Other paths' 401s, and every 401 while OAuth is off, are unchanged.
 */
export function mcpChallenge(access: McpAccess) {
  if (!access.oauth) return Layer.empty;
  const pointer = `resource_metadata="${access.oauth.metadataUrl}"`;
  return HttpRouter.middleware<Types.unhandled, HttpServerRequest.HttpServerRequest, true>(
    (next) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const response = yield* next;
        if (response.status !== 401 || !isMcpRequest(request)) return response;
        const presented = /^Bearer\s+\S/iu.test(request.headers.authorization ?? "");
        return HttpServerResponse.setHeader(
          response,
          "WWW-Authenticate",
          presented ? `Bearer error="invalid_token", ${pointer}` : `Bearer ${pointer}`,
        );
      }),
    { global: true },
  );
}
