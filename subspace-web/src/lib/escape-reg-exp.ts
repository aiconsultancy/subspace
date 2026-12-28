/** Text as a regular expression that matches just that text, also with the `u` flag. */
export function escapeRegExp(text: string) {
  return text.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);
}
