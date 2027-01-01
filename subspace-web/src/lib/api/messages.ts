import type { ApiError } from "./errors.ts";

/**
 * Wording for a failed load or save. `what` names the thing in lower case:
 * "issue", "project", "decision", "page", "file", "account".
 */
export function problemHeading(error: ApiError, what: string) {
  switch (error.kind) {
    case "issueNotFound": {
      return "Issue not found";
    }

    case "evidenceNotFound": {
      return "Evidence not found";
    }

    case "evidenceImageNotFound": {
      return "Screenshot not found";
    }

    case "notFound": {
      return `${what.charAt(0).toLocaleUpperCase("en-GB")}${what.slice(1)} not found`;
    }

    case "forbidden":
    case "accessRequired": {
      return "Not allowed";
    }

    case "network": {
      return "Cannot reach Subspace";
    }

    case "unauthorised": {
      return "Signed out";
    }

    default: {
      return `This ${what} did not load`;
    }
  }
}

export function problemMessage(error: ApiError, what: string) {
  switch (error.kind) {
    case "network": {
      return "Subspace could not reach the server. Check your connection, then try again.";
    }

    case "unauthorised": {
      return "Your sign-in has expired. Sign in again to continue.";
    }

    case "accessRequired": {
      return "An administrator needs to grant you access first.";
    }

    case "forbidden": {
      return "You do not have permission to do that.";
    }

    case "notFound": {
      return `This ${what} isn’t available. It doesn’t exist, or you don’t have access to it.`;
    }

    case "issueNotFound": {
      return "This issue is no longer available.";
    }

    case "evidenceNotFound": {
      return "This evidence entry is no longer available.";
    }

    case "evidenceImageNotFound": {
      return "This screenshot is no longer available.";
    }

    case "evidenceRemoved": {
      return error.problem?.detail ?? "This evidence has been removed.";
    }

    case "uploadInProgress": {
      return "The screenshot is still uploading. Try again.";
    }

    case "versionConflict": {
      return "Someone else changed this while you were working. Reload it and try again.";
    }

    case "savedNotRead": {
      return error.message;
    }

    case "refused":
    case "invalid": {
      return error.problem?.detail === undefined || error.problem.detail === ""
        ? "Subspace refused the change."
        : error.problem.detail;
    }

    case "unavailable": {
      return "Subspace is briefly unavailable. Try again in a moment.";
    }

    case "gone":
    case "server":
    case "unknown": {
      return "Something went wrong. Try again, and tell a Subspace administrator if it keeps happening.";
    }
  }
}

/** Errors worth a "Try again" button. */
export function canRetry(error: ApiError) {
  return [
    "network",
    "unavailable",
    "server",
    "unknown",
    "versionConflict",
  ].includes(error.kind);
}

/** Errors that show a "Reference: <id>" note. */
export function showsReference(error: ApiError) {
  return (
    error.correlationId !== null &&
    ["server", "unknown", "unavailable"].includes(error.kind)
  );
}

/**
 * The sentence for a failed write. The API's own words come first: a
 * 422's field messages, else its `detail` for a refusal, a 422 or a 403.
 * Everything else, and a problem without words, takes `problemMessage`.
 * The person never sees a developer string such as "The request failed".
 */
export function writeProblem(error: ApiError, what: string) {
  const fields = Object.values(error.fieldErrors).flat();

  if (error.kind === "invalid" && fields.length > 0) return fields.join(" ");

  const detail = error.problem?.detail ?? "";

  if (detail !== "" && ["refused", "invalid", "forbidden"].includes(error.kind))
    return detail;

  return problemMessage(error, what);
}

/**
 * A 422's field messages, sorted for a form: `fields` holds the messages
 * of each API field the form shows (keyed by the form's name for it, in
 * `fieldMap`), joined; `others` lists the rest for a summary.
 *
 * ```ts
 * const { fields, others } = splitFieldErrors(error, { title: "title" });
 * ```
 */
export function splitFieldErrors<Field extends string>(
  error: ApiError,
  fieldMap: Readonly<Partial<Record<string, Field>>>,
) {
  const fields: Partial<Record<Field, string>> = {};
  const others: string[] = [];

  for (const [name, messages] of Object.entries(error.fieldErrors)) {
    const field = Object.hasOwn(fieldMap, name) ? fieldMap[name] : undefined;

    if (field === undefined) others.push(...messages);
    else fields[field] = [fields[field], ...messages].filter(Boolean).join(" ");
  }

  return { fields, others };
}
