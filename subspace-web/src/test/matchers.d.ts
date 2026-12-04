import "vitest";

declare module "vitest" {
  interface Assertion<R, T> {
    /** The axe results hold no violations (from jest-axe). */
    toHaveNoViolations(): R;
  }
}
