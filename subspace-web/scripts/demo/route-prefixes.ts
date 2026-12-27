/** The file in the demo build that lists them, as a JSON array. */
export const routePrefixesFile = "route-prefixes.json";

/**
 * The first segment of every page address, read from the route tree the
 * router plugin generates: `/issues/$issueKey` gives `issues`. A host turns
 * them into rewrites to the demo's `index.html`.
 */
export function routePrefixes(routeTree: string) {
  const paths = /interface FileRoutesByFullPath \{(?<body>[^}]*)\}/u.exec(
    routeTree,
  )?.groups?.["body"];

  const prefixes = new Set(
    [...(paths ?? "").matchAll(/"\/(?<prefix>[a-z][^/"]*)/gu)].flatMap(
      (match) => match.groups?.["prefix"] ?? [],
    ),
  );

  if (prefixes.size === 0)
    throw new Error("The generated route tree lists no page addresses.");

  return [...prefixes].toSorted();
}
