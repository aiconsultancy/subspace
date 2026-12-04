/**
 * The colour theme. Dark (Twilight Two) is the default whatever the system
 * prefers; light (Subspace Channel Light) is an explicit choice, kept in
 * `localStorage` under `subspace.theme`. `public/theme-init.js` applies the
 * stored choice before the first paint; this module switches it later.
 */
import { readStored, writeStored } from "@/lib/storage.ts";

export type ThemeName = "dark" | "light";

export const themeStorageKey = "subspace.theme";

/** The stored choice; dark when nothing (or something unknown) is stored. */
export function readStoredTheme(): ThemeName {
  return readStored("local", themeStorageKey) === "light" ? "light" : "dark";
}

/** Puts a theme on `<html>` and updates the browser's theme colour. */
export function applyTheme(theme: ThemeName) {
  const root = document.documentElement;

  root.classList.toggle("dark", theme === "dark");
  root.classList.toggle("light", theme === "light");
  root.style.colorScheme = theme;

  const background = getComputedStyle(root)
    .getPropertyValue("--background")
    .trim();

  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", background);
}

type Listener = () => void;

const listeners = new Set<Listener>();

function currentTheme(): ThemeName {
  return document.documentElement.classList.contains("light")
    ? "light"
    : "dark";
}

/** Store for `useSyncExternalStore`: the theme on `<html>` now. */
export const themeStore = {
  subscribe: (listener: Listener) => {
    listeners.add(listener);

    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: currentTheme,
};

/** Applies and stores a theme. Storage errors are ignored. */
export function setTheme(theme: ThemeName) {
  applyTheme(theme);
  // Private modes can refuse storage; the theme still applies.
  writeStored("local", themeStorageKey, theme);

  for (const listener of listeners) listener();
}
