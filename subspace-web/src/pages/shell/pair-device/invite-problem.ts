import { isApiError } from "@/lib/api/errors.ts";

/** Why an invite was not issued, for the person. */
export function inviteProblem(error: unknown) {
  if (!isApiError(error)) return "The invite was not created. Try again.";

  switch (error.kind) {
    case "forbidden": {
      return "Your account cannot pair devices.";
    }

    case "notFound": {
      return "This Subspace does not pair devices.";
    }

    case "refused": {
      return "Subspace refused to create an invite for your account. Ask a Subspace administrator.";
    }

    case "network":
    case "unavailable": {
      return "Subspace could not be reached. Check your connection, then try again.";
    }

    default: {
      return "The invite was not created. Try again, and tell a Subspace administrator if it keeps failing.";
    }
  }
}
