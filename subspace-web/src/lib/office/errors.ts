/**
 * Why an Office preview stopped. The viewer turns these into its cards:
 * `PreviewLoadError` into "the preview didn't load" with Try again,
 * `OfficePreviewError` into the too-big or unreadable file card.
 */

/** A limit an Office file went past. */
export type OfficeLimit =
  | "compression-ratio"
  | "entries"
  | "expanded"
  | "size"
  | "word-xml";

/** The previewer's code did not load (offline, or a new deployment). Worth trying again. */
export class PreviewLoadError extends Error {
  public constructor(cause: unknown) {
    super("The previewer did not load.", { cause });
    this.name = "PreviewLoadError";
  }
}

/**
 * The file cannot be previewed: `too-big` past a limit (with the limit), or
 * `unreadable` when it is damaged or not what it claims to be.
 */
export class OfficePreviewError extends Error {
  public readonly reason: "too-big" | "unreadable";
  public readonly limit: OfficeLimit | null;

  public constructor(
    reason: "too-big" | "unreadable",
    detail: string,
    limit: OfficeLimit | null = null,
  ) {
    super(detail);
    this.name = "OfficePreviewError";
    this.reason = reason;
    this.limit = limit;
  }
}

/** An error for a file past one of the preview limits. */
export function tooBig(limit: OfficeLimit): OfficePreviewError {
  return new OfficePreviewError(
    "too-big",
    `The file is past the preview's ${limit} limit.`,
    limit,
  );
}

/** An error for a damaged file. */
export function unreadable(detail: string): OfficePreviewError {
  return new OfficePreviewError("unreadable", detail);
}

/**
 * The card a failed preview should show: `too-big` or `unreadable`, or
 * `null` for a load failure, which gets Try again instead. Anything
 * unexpected counts as unreadable.
 */
export function previewFailure(
  error: unknown,
): "too-big" | "unreadable" | null {
  if (error instanceof PreviewLoadError) return null;

  if (error instanceof OfficePreviewError) return error.reason;

  return "unreadable";
}
