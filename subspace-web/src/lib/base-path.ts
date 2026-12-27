/**
 * The folder the app is served from. The API serves it at `/`; the demo
 * build can sit in a folder of another site, such as `/subspace/demo/`. The
 * router handles its own links, so these are only for addresses the app
 * builds or reads by hand. API addresses are not in the folder: they stay
 * at `/api/` on the origin.
 */

const base = import.meta.env.BASE_URL;

/** The address in the browser for a path in the app, such as `/issues/PLAT-1`. */
export function publicPath(path: string, folder = base) {
  return `${folder.slice(0, -1)}${path}`;
}

/** The path in the app for an address in the browser: the reverse. */
export function appPath(pathname: string, folder = base) {
  return `${pathname}/`.startsWith(folder)
    ? `/${pathname.slice(folder.length)}`
    : pathname;
}
