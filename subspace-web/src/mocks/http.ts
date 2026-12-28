/**
 * Helpers every mock handler uses: latency, the session check, injected
 * failures, problem documents and paging, so all areas behave alike.
 */
import { HttpResponse, delay } from "msw";

import { isRecord } from "@/lib/is-record.ts";

import { refusesDeviceToken } from "./pairing-state.ts";
import { mockState, takeFailure } from "./state.ts";

import type { HttpResponseResolver, PathParams } from "msw";

const problemType = "about:blank";
let correlation = 0;

function nextCorrelationId() {
  correlation += 1;

  return `mock-${String(correlation).padStart(6, "0")}`;
}

interface ProblemExtras {
  readonly type?: string;
  readonly title?: string;
  readonly errors?: Readonly<Record<string, readonly string[]>>;
  readonly currentVersion?: number;
}

const titles: Readonly<Record<number, string>> = {
  400: "Bad request",
  401: "Unauthorised",
  403: "Forbidden",
  404: "Not found",
  409: "Conflict",
  422: "Unprocessable content",
  500: "Internal server error",
  503: "Service unavailable",
};

/** An `application/problem+json` answer, as the API sends them. */
export function problem(
  status: number,
  detail: string,
  extras: ProblemExtras = {},
) {
  const correlationId = nextCorrelationId();

  const body: Record<string, unknown> = {
    type: extras.type ?? problemType,
    title: extras.title ?? titles[status] ?? "Error",
    status,
    detail,
    correlationId,
  };

  if (extras.errors !== undefined) body["errors"] = extras.errors;

  if (extras.currentVersion !== undefined)
    body["currentVersion"] = extras.currentVersion;

  return HttpResponse.json(body, {
    status,
    headers: {
      "Content-Type": "application/problem+json",
      "X-Correlation-Id": correlationId,
    },
  });
}

function injectedFailure(request: Request) {
  const failure = takeFailure(request.method, new URL(request.url).pathname);

  if (!failure) return null;

  switch (failure.status) {
    case 0: {
      return HttpResponse.error();
    }

    case 403: {
      return problem(403, "You do not have permission to do that.");
    }

    case 409: {
      return problem(409, "Someone else changed this record.", {
        currentVersion: 2,
      });
    }

    case 422: {
      return problem(422, "Some fields need attention.", {
        errors: { title: ["Enter a title."] },
      });
    }

    case 500: {
      return problem(500, "The mock API failed on purpose.");
    }

    case 503: {
      return problem(503, "Subspace is briefly unavailable.");
    }
  }
}

/**
 * Wraps a resolver with the mock's rules: the configured latency, an
 * injected failure if one matches, and a 401 without a bearer token. Set
 * `anonymous` for routes that need no session.
 */
export function mockRoute<Params extends PathParams>(
  resolver: HttpResponseResolver<Params>,
  options: { readonly anonymous?: boolean } = {},
): HttpResponseResolver<Params> {
  return async (info) => {
    const { latencyMs } = mockState();

    if (latencyMs > 0) await delay(latencyMs);

    const failure = injectedFailure(info.request);

    if (failure) return failure;

    const authorisation = info.request.headers.get("Authorization") ?? "";

    if (options.anonymous !== true && !authorisation.startsWith("Bearer "))
      return problem(401, "Sign in to continue.");

    // A device token of a revoked or unknown device, as the API refuses it.
    if (
      options.anonymous !== true &&
      refusesDeviceToken(authorisation.slice("Bearer ".length))
    )
      return problem(401, "The bearer access token is invalid or expired.");

    return resolver(info);
  };
}

const uuid =
  /^(?:[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}|0{8}-(?:0{4}-){3}0{12}|f{8}-(?:f{4}-){3}f{12})$/iu;

/**
 * Whether the API's schema takes a value for a record's ID: a UUID with a
 * version and variant, or the one of all zeros or all "f".
 */
export function isUuid(value: string) {
  return uuid.test(value);
}

/** The JSON object that a request carries; an empty one for anything else. */
export async function readObject(request: Request) {
  const body: unknown = await request.json().catch(() => null);

  return isRecord(body) ? body : {};
}

interface Made {
  readonly id: string;
  readonly createdAt: string;
}

/** Sorts records as the API lists them: oldest first, and by ID at the same time. */
export function inOrderMade(left: Made, right: Made) {
  return (
    left.createdAt.localeCompare(right.createdAt) ||
    left.id.localeCompare(right.id)
  );
}

export interface PageLimits {
  readonly defaultLimit?: number;
  readonly maxLimit?: number;
}

/** One page as the API sends it. */
export interface MockPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

/**
 * One page of `items` for `?limit=&cursor=`, with the API's bounds (1 to
 * 200, default 50), or the API's 400 problem for a limit out of range. The
 * cursor is an opaque offset.
 */
export function paginate<T>(
  items: readonly T[],
  url: URL,
  { defaultLimit = 50, maxLimit = 200 }: PageLimits = {},
): MockPage<T> | Response {
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? defaultLimit : Number(rawLimit);

  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit)
    return problem(
      400,
      `Use a limit from 1 to ${maxLimit} (default ${defaultLimit}).`,
      { errors: { limit: ["Out of range."] } },
    );

  const offset = Number(url.searchParams.get("cursor") ?? "0");
  const start = Number.isInteger(offset) && offset > 0 ? offset : 0;
  const end = start + limit;

  return {
    items: items.slice(start, end),
    nextCursor: end < items.length ? String(end) : null,
  };
}

/** The answer for a plain list: one page of `items`, or the limit problem. */
export function pageResponse(
  items: readonly unknown[],
  url: URL,
  limits: PageLimits = {},
) {
  const page = paginate(items, url, limits);

  return page instanceof Response ? page : HttpResponse.json(page);
}
