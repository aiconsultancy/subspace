/** The API accepts a trimmed, non-empty line up to 2,000 characters. */
export function todoTextError(text: string): string | null {
  const value = text.trim();

  if (value === "") return "Enter the to-do text.";

  if (value.length > 2000) return "Use 2,000 characters or fewer.";

  if (
    Array.from(value).some(
      (character) => character < " " || character === "\u007F",
    )
  )
    return "Put the to-do text on a single line.";

  return null;
}
