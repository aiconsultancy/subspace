/**
 * Pull requests by their GitHub reference, `owner/name#number`. The
 * address is always built from a parsed reference, never taken from text.
 */

const owner = "[A-Za-z0-9][A-Za-z0-9-]*";
const name = "[A-Za-z0-9._-]+";
const reference = new RegExp(`^(${owner}/${name})#([1-9]\\d{0,9})$`, "u");

/** The pull request's page on GitHub, or null when the text is not one reference. */
export function pullRequestUrl(text: string) {
  const [, repository, number] = reference.exec(text) ?? [];

  return repository === undefined || number === undefined
    ? null
    : `https://github.com/${repository}/pull/${number}`;
}
