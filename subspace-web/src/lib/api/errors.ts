/**
 * Typed API errors. The API answers failures with `application/problem+json`
 * (RFC 9457); `toApiError` turns any failure into one `ApiError` whose `kind`
 * says what happened, so pages branch on the kind, never on status codes.
 */
import { isRecord } from "@/lib/is-record.ts";

export type ApiErrorKind =
  /** No answer: offline, DNS, a dropped connection (status 0). */
  | "network"
  /** 401: the sign-in expired or was not accepted. */
  | "unauthorised"
  /** 403 with the initiative-access-required type: waiting for access. */
  | "accessRequired"
  /** Any other 403. */
  | "forbidden"
  /** 404: missing, or not readable by this person. */
  | "notFound"
  | "issueNotFound"
  | "evidenceNotFound"
  | "evidenceImageNotFound"
  | "evidenceRemoved"
  | "uploadInProgress"
  /** 409 with `currentVersion`: someone else saved first. */
  | "versionConflict"
  /** Any other 409: the API refused the change; its message says why. */
  | "refused"
  /** 400 or 422: the request was invalid; `fieldErrors` says where. */
  | "invalid"
  /** 410. */
  | "gone"
  /** 503 or 429: try again shortly. */
  | "unavailable"
  /** A 500 after the save: its message says what was saved, and to open it. */
  | "savedNotRead"
  /** Any other 5xx. */
  | "server"
  | "unknown";

/** The problem type the API uses for "waiting for initiative access". */
export const accessRequiredType =
  "urn:subspace:problem:initiative-access-required";

export interface Problem {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly correlationId: string | null;
  readonly errors: Readonly<Record<string, readonly string[]>>;
  readonly currentVersion: number | null;
  /** The issue that was saved, for `savedNotRead`. */
  readonly savedIssue?: string | null;
}

interface ApiErrorInit {
  readonly kind: ApiErrorKind;
  readonly status: number;
  readonly problem: Problem | null;
  readonly correlationId: string | null;
}

export class ApiError extends Error {
  public readonly kind: ApiErrorKind;
  /** The HTTP status, or 0 when there was no answer. */
  public readonly status: number;
  /** The problem document, when the API sent one. */
  public readonly problem: Problem | null;
  /** From the problem or the `X-Correlation-Id` header; quote it to an administrator. */
  public readonly correlationId: string | null;

  public constructor(init: ApiErrorInit) {
    super(init.problem?.detail ?? `The request failed (${init.kind}).`);
    this.name = "ApiError";
    this.kind = init.kind;
    this.status = init.status;
    this.problem = init.problem;
    this.correlationId = init.correlationId;
  }

  /** Field errors for `invalid`, keyed by field name; empty otherwise. */
  public get fieldErrors() {
    return this.problem?.errors ?? {};
  }

  /** The record's version now for `versionConflict`, or the saved one for `savedNotRead`. */
  public get currentVersion() {
    return this.problem?.currentVersion ?? null;
  }
}

/** Narrows to an API error, optionally of one kind. */
export function isApiError(
  value: unknown,
  kind?: ApiErrorKind,
): value is ApiError {
  return (
    value instanceof ApiError && (kind === undefined || value.kind === kind)
  );
}

function readErrors(value: unknown) {
  if (!isRecord(value)) return {};

  return Object.fromEntries(
    Object.entries(value).flatMap(([field, messages]) =>
      Array.isArray(messages)
        ? [
            [
              field,
              messages.filter(
                (message): message is string => typeof message === "string",
              ),
            ],
          ]
        : [],
    ),
  );
}

/** Reads a problem document; null when the body is not one. */
export function readProblem(body: unknown, status: number): Problem | null {
  if (!isRecord(body)) return null;

  const { type, title, detail, correlationId, currentVersion, savedIssue } =
    body;

  if (typeof detail !== "string" && typeof title !== "string") return null;

  return {
    type: typeof type === "string" ? type : "about:blank",
    title: typeof title === "string" ? title : "",
    status: typeof body["status"] === "number" ? body["status"] : status,
    detail: typeof detail === "string" ? detail : "",
    correlationId: typeof correlationId === "string" ? correlationId : null,
    errors: readErrors(body["errors"]),
    currentVersion:
      typeof currentVersion === "number" && Number.isInteger(currentVersion)
        ? currentVersion
        : null,
    savedIssue: typeof savedIssue === "string" ? savedIssue : null,
  };
}

function kindOf(status: number, problem: Problem | null): ApiErrorKind {
  if (status === 0) return "network";

  if (status === 401) return "unauthorised";

  if (status === 403)
    return problem?.type === accessRequiredType
      ? "accessRequired"
      : "forbidden";

  if (status === 404) {
    switch (problem?.type) {
      case "urn:subspace:problem:issue-not-found": {
        return "issueNotFound";
      }

      case "urn:subspace:problem:evidence-not-found": {
        return "evidenceNotFound";
      }

      case "urn:subspace:problem:evidence-image-not-found": {
        return "evidenceImageNotFound";
      }

      default: {
        return "notFound";
      }
    }
  }

  if (
    status === 409 &&
    problem?.type === "urn:subspace:problem:upload-in-progress"
  )
    return "uploadInProgress";

  if (status === 409)
    return problem?.currentVersion === null || problem === null
      ? "refused"
      : "versionConflict";

  if (status === 400 || status === 422) return "invalid";

  if (status === 410)
    return problem?.type === "urn:subspace:problem:evidence-removed"
      ? "evidenceRemoved"
      : "gone";

  if (status === 429 || status === 503) return "unavailable";

  if (problem?.type === "urn:subspace:problem:saved-not-read")
    return "savedNotRead";

  if (status >= 500) return "server";

  return "unknown";
}

/** The error for an HTTP answer and its parsed body (if any). */
export function apiErrorFor(
  status: number,
  body: unknown,
  correlationHeader: string | null = null,
) {
  const problem = readProblem(body, status);

  return new ApiError({
    kind: kindOf(status, problem),
    status,
    problem,
    correlationId: problem?.correlationId ?? correlationHeader,
  });
}

/** Any thrown value as an `ApiError`; unknown failures become `unknown`. */
export function toApiError(error: unknown) {
  if (error instanceof ApiError) return error;

  if (error instanceof TypeError)
    return new ApiError({
      kind: "network",
      status: 0,
      problem: null,
      correlationId: null,
    });

  return new ApiError({
    kind: "unknown",
    status: 0,
    problem: null,
    correlationId: null,
  });
}

/** The change may have been saved all the same: only its answer was lost. */
export function mayHaveSaved({ kind }: ApiError) {
  return [
    "network",
    "unavailable",
    "savedNotRead",
    "server",
    "unknown",
  ].includes(kind);
}

/**
 * A detail query's record, or undefined once its latest read was refused
 * (403) or found nothing (404). Access to the record has gone, so an older
 * copy in the cache must not stay on screen; other failed refreshes keep
 * the last good data.
 */
export function unlessGone<T>(data: T | undefined, error: unknown) {
  return isApiError(error, "notFound") || isApiError(error, "forbidden")
    ? undefined
    : data;
}
