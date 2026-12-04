/** Thrown by the admin routes' guard for anyone who is not an administrator. */
export class NoAccessError extends Error {
  public constructor() {
    super("Only administrators can open this page.");
    this.name = "NoAccessError";
  }
}
