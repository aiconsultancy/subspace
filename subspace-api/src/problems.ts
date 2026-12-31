import { Schema } from "effect";
import { HttpApiSchema } from "effect/http-api";
import { MediaRevision, Uuid } from "./validation";

const titles = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  410: "Gone",
  429: "Too Many Requests",
  500: "Internal Server Error",
  503: "Service Unavailable",
} as const;

type ProblemStatus = keyof typeof titles;

const problemSchema = <Status extends ProblemStatus, Fields extends Schema.Struct.Fields>(
  status: Status,
  fields: Fields,
) =>
  Schema.Struct({
    type: Schema.String,
    title: Schema.Literal(titles[status]),
    status: Schema.Literal(status),
    detail: Schema.String,
    instance: Schema.optional(Schema.String),
    correlationId: Schema.optional(Schema.String),
    errors: Schema.optional(Schema.Record(Schema.String, Schema.Array(Schema.String))),
    currentVersion: Schema.optional(Schema.Int),
    ...fields,
  })
    .annotate({ identifier: `Problem${status}` })
    .pipe(
      HttpApiSchema.status(status),
      HttpApiSchema.asJson({ contentType: "application/problem+json" }),
    );

export const BadRequest = problemSchema(400, {});
export const Unauthorised = problemSchema(401, {});
/** The bearer middleware's 401, whose contract adds the revoked-device problem type. */
export const BearerUnauthorised = problemSchema(401, {}).annotate({
  identifier: "BearerUnauthorised",
  description:
    "The bearer token is missing, invalid, expired, replayed, or for another audience or kind. A device token that verifies but whose credential was revoked is the exception: it receives this status with type urn:subspace:problem:device-revoked.",
});
export const Forbidden = problemSchema(403, {});
export const Missing = problemSchema(404, {});
export const Conflict = problemSchema(409, {
  memberId: Schema.optional(Uuid),
  currentRevision: Schema.optional(Schema.Int),
  currentMediaRevision: Schema.optionalKey(MediaRevision),
});
export const Gone = problemSchema(410, {});
export const TooManyRequests = problemSchema(429, {});
export const InternalError = problemSchema(500, {
  /** With `saved-not-read`: the issue that was saved. `currentVersion` is the version it got. */
  savedIssue: Schema.optional(Schema.String),
});
export const Unavailable = problemSchema(503, {});

export const endpointErrors = [
  BadRequest,
  Forbidden,
  Missing,
  Conflict,
  Gone,
  Unavailable,
  InternalError,
] as const;

function problemDetails<Status extends ProblemStatus>(status: Status, detail: string) {
  return { type: "about:blank", title: titles[status], status, detail, errors: {} };
}

/** Only a stale edit has a revision the client can use to recover. */
export function documentConflict(currentRevision?: number) {
  return currentRevision === undefined
    ? problemDetails(409, "Unarchive the document before editing.")
    : { ...problem(409, "The document revision is stale.", currentRevision), currentRevision };
}

export function problem<Status extends ProblemStatus>(
  status: Status,
  detail: string,
  currentVersion?: number,
) {
  return { ...problemDetails(status, detail), currentVersion };
}

export const staleMediaRevision = (currentMediaRevision: number) => ({
  ...problemDetails(409, "The evidence screenshots changed. Reload the evidence and retry."),
  currentMediaRevision,
});

/** A change made against an older version of a resource (409), naming the current one. */
export const staleVersion = (resource: string, version: number) =>
  problem(
    409,
    `The ${resource} changed. Reload it and retry. Current version is ${version}.`,
    version,
  );

/**
 * Stable problem types a client may branch on, in a problem's `type`. Every other problem is
 * `about:blank`, and its title and status are all it promises.
 */

export const problemTypes = {
  /** The request's body or fields are malformed (400). */
  invalidRequest: "urn:subspace:problem:invalid-request",
  /** An active member waiting for initiative access tried to open a work collection (403). */
  initiativeAccessRequired: "urn:subspace:problem:initiative-access-required",
  issueNotFound: "urn:subspace:problem:issue-not-found",
  evidenceNotFound: "urn:subspace:problem:evidence-not-found",
  evidenceImageNotFound: "urn:subspace:problem:evidence-image-not-found",
  evidenceRemoved: "urn:subspace:problem:evidence-removed",
  uploadInProgress: "urn:subspace:problem:upload-in-progress",
  /** A caller's idempotency key that already added evidence to a different issue (409). */
  idempotencyKeyReused: "urn:subspace:problem:idempotency-key-reused",
  /** The project cannot accept new decisions while archived (409). */
  decisionProjectArchived: "urn:subspace:problem:decision-project-archived",
  /** Neither the service assignee nor its enrolling administrator can answer (409). */
  decisionServiceAssigneeUnavailable: "urn:subspace:problem:decision-service-assignee-unavailable",
  legacyDecisionMissing: "https://httpstatuses.com/404",

  /** A pairing invite that is unknown, malformed, expired, revoked or already used (401). */
  pairingInviteUnusable: "urn:subspace:problem:pairing-invite-unusable",
  /** A device token that verifies but whose credential has been revoked (401). */
  deviceRevoked: "urn:subspace:problem:device-revoked",
  /** An issue write committed, but reading the reply failed (500). */
  savedNotRead: "urn:subspace:problem:saved-not-read",
  /** A certificate that is already registered, or was revoked (409). */
  credentialConflict: "urn:subspace:problem:credential-conflict",
  /** This API does not pair devices: AUTH_PROVIDERS lacks pairing (404). */
  pairingUnavailable: "urn:subspace:problem:pairing-unavailable",
  /**
   * A provider token given to link an account that is not a fresh, valid WorkOS or Entra access
   * token for this API (400).
   */
  identityTokenUnusable: "urn:subspace:problem:identity-token-unusable",
  /** A provider account that is linked to, or registered as, another member (409). */
  identityConflict: "urn:subspace:problem:identity-conflict",
  /**
   * An administrator's invite for a person who already signs in, with a provider account or a
   * paired device, and pairs another device themselves (409).
   */
  memberSignsIn: "urn:subspace:problem:member-signs-in",
  /** A retried new-member invite request that already committed (409). */
  memberInviteExists: "urn:subspace:problem:member-invite-exists",
  /** The ordered result changed since the cursor was issued (409). */
  staleCursor: "urn:subspace:problem:stale-cursor",
} as const;

/** Only the two typed proposal conflicts publish a header alongside the problem document. */
export function sharedProblem(method: string, path: string, status: number, type: string) {
  if (
    method === "POST" &&
    path === "/api/v1/decisions" &&
    status === 409 &&
    (type === problemTypes.decisionProjectArchived ||
      type === problemTypes.decisionServiceAssigneeUnavailable)
  )
    return { type, publish: true };
  const preserve =
    (status === 404 && path.startsWith("/api/v1/decisions/")) ||
    type === problemTypes.initiativeAccessRequired;
  return { type: preserve ? type : `https://httpstatuses.com/${status}`, publish: false };
}

type ProblemType = (typeof problemTypes)[keyof typeof problemTypes];
const knownTypes: ReadonlySet<string> = new Set(Object.values(problemTypes));

/** A problem with one of the stable types, which a client may branch on. */
export function typedProblem<Status extends ProblemStatus>(
  status: Status,
  type: ProblemType,
  detail: string,
) {
  return { ...problem(status, detail), type };
}

/*
 * The typed refusals of the signed-in pairing and linking routes. Their other problems, including
 * the shared 400 for a malformed body, are `about:blank`; each route's description names its typed
 * ones.
 */

/** The refusal of a pairing route when AUTH_PROVIDERS lacks pairing (404). */
export const pairingUnavailable = () =>
  typedProblem(404, problemTypes.pairingUnavailable, "This API does not pair devices.");

/** A device token that verified, whose credential was revoked (401). */
export const deviceRevoked = () =>
  typedProblem(
    401,
    problemTypes.deviceRevoked,
    "This device was revoked. Pair it again to continue.",
  );

/** An administrator's invite for a person who already signs in (409). */
export const memberSignsIn = () =>
  typedProblem(
    409,
    problemTypes.memberSignsIn,
    "This person already signs in, with a provider account or a paired device. They pair another device themselves, from /me/pairing/invites.",
  );

/** A provider token that cannot link an account (400). */
export const identityTokenUnusable = (detail: string) =>
  typedProblem(400, problemTypes.identityTokenUnusable, detail);

/** A provider account, or provider organisation, that is another member's or organisation's (409). */
export const identityConflict = (detail: string) =>
  typedProblem(409, problemTypes.identityConflict, detail);

/** Whether a failure is a problem this API answers with, rather than an unexpected error. */
export const isProblem = (error: unknown): error is { type: string; status: number } =>
  typeof error === "object" &&
  error !== null &&
  "type" in error &&
  typeof error.type === "string" &&
  (error.type === "about:blank" || knownTypes.has(error.type));

export function validationProblem(field: string, message: string) {
  return {
    ...problem(400, "One or more validation errors occurred. Correct the listed fields."),
    errors: { [field]: [message] },
  };
}
