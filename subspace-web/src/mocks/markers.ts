/**
 * Strings that exist only in mock code. The production build must contain
 * neither; `scripts/conventions/check-dist.ts` scans `dist/` for them, and
 * `check` also builds in mock mode to prove a mock build does contain them.
 */
export const mockBuildMarker = "subspace-web-mock-api";

/** Every fixture e-mail address uses this reserved domain. */
export const fixtureEmailDomain = "example.test";
