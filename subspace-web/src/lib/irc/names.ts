/** Names compare without ASCII case, as the fleet's IRC server compares them. */
export function foldName(name: string) {
  return name.replaceAll(/[A-Z]+/gu, (upper) => upper.toLowerCase());
}
