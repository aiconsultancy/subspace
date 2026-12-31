import { describe, expect, it } from "vitest";

import {
  accessRequiredType,
  apiErrorFor,
  isApiError,
  mayHaveSaved,
  toApiError,
} from "./errors.ts";
import {
  canRetry,
  problemHeading,
  problemMessage,
  showsReference,
  writeProblem,
} from "./messages.ts";

const savedNotReadType = "urn:subspace:problem:saved-not-read";

function problem(status: number, extra: Record<string, unknown> = {}) {
  return {
    type: "about:blank",
    title: "T",
    status,
    detail: "Because.",
    ...extra,
  };
}

describe("apiErrorFor", () => {
  it.each([
    [0, null, "network"],
    [401, problem(401), "unauthorised"],
    [403, problem(403, { type: accessRequiredType }), "accessRequired"],
    [403, problem(403), "forbidden"],
    [404, problem(404), "notFound"],
    [409, problem(409, { currentVersion: 7 }), "versionConflict"],
    [409, problem(409), "refused"],
    [400, problem(400), "invalid"],
    [422, problem(422), "invalid"],
    [410, problem(410), "gone"],
    [429, problem(429), "unavailable"],
    [503, problem(503), "unavailable"],
    [500, problem(500), "server"],
    [500, problem(500, { type: savedNotReadType }), "savedNotRead"],
    [502, "<html>", "server"],
    [418, null, "unknown"],
  ])("maps %i to %s", (status, body, kind) => {
    expect(apiErrorFor(status, body).kind).toBe(kind);
  });

  it("carries the version, field errors and correlation ID", () => {
    const conflict = apiErrorFor(
      409,
      problem(409, { currentVersion: 4, correlationId: "abc-1" }),
    );

    expect(conflict.currentVersion).toBe(4);
    expect(conflict.correlationId).toBe("abc-1");

    const invalid = apiErrorFor(
      400,
      problem(400, { errors: { title: ["Too long."], ignored: "x" } }),
      "header-id",
    );

    expect(invalid.fieldErrors).toStrictEqual({ title: ["Too long."] });
    expect(invalid.correlationId).toBe("header-id");
    expect(invalid.message).toBe("Because.");
  });
});

describe("toApiError", () => {
  it("treats a fetch TypeError as a network failure", () => {
    expect(toApiError(new TypeError("Failed to fetch")).kind).toBe("network");
    expect(toApiError(new Error("boom")).kind).toBe("unknown");
  });

  it("keeps an ApiError", () => {
    const error = apiErrorFor(404, null);

    expect(toApiError(error)).toBe(error);
    expect(isApiError(error, "notFound")).toBe(true);
    expect(isApiError(error, "forbidden")).toBe(false);
  });
});

describe("problem wording", () => {
  it.each([
    [
      404,
      problem(404),
      "Issue not found",
      "This issue isn’t available. It doesn’t exist, or you don’t have access to it.",
    ],
    [
      403,
      problem(403),
      "Not allowed",
      "You do not have permission to do that.",
    ],
    [
      0,
      null,
      "Cannot reach Subspace",
      "Subspace could not reach the server. Check your connection, then try again.",
    ],
    [
      401,
      problem(401),
      "Signed out",
      "Your sign-in has expired. Sign in again to continue.",
    ],
    [
      409,
      problem(409, { currentVersion: 2 }),
      "This issue did not load",
      "Someone else changed this while you were working. Reload it and try again.",
    ],
    [409, problem(409), "This issue did not load", "Because."],
    [
      503,
      problem(503),
      "This issue did not load",
      "Subspace is briefly unavailable. Try again in a moment.",
    ],
    [
      500,
      problem(500),
      "This issue did not load",
      "Something went wrong. Try again, and tell a Subspace administrator if it keeps happening.",
    ],
  ])("words a %i", (status, body, heading, message) => {
    const error = apiErrorFor(status, body);

    expect(problemHeading(error, "issue")).toBe(heading);
    expect(problemMessage(error, "issue")).toBe(message);
  });

  it("says that a change was saved when only its answer failed", () => {
    const error = apiErrorFor(
      500,
      problem(500, { type: savedNotReadType, detail: "PLAT-1 was saved." }),
    );

    expect(writeProblem(error, "issue")).toBe("PLAT-1 was saved.");
    expect(canRetry(error)).toBe(false);
    expect(mayHaveSaved(error)).toBe(true);
  });

  it("offers a retry and a reference only where they help", () => {
    const server = apiErrorFor(500, problem(500, { correlationId: "id-1" }));

    expect(canRetry(server)).toBe(true);
    expect(showsReference(server)).toBe(true);
    expect(canRetry(apiErrorFor(404, null))).toBe(false);
    expect(
      showsReference(apiErrorFor(404, problem(404, { correlationId: "x" }))),
    ).toBe(false);
  });
});
