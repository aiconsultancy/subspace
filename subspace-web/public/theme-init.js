// Applies the person's stored theme before the first paint. It runs as an
// external file because the content security policy forbids inline scripts.
// Dark is the default whatever the system prefers; only an explicit choice
// of "light" switches it. Keep it in step with src/lib/theme.ts. The
// colours are the themes' --background values in src/styles/theme.css;
// scripts/theme-colours.test.ts checks that they match.
(function applyStoredTheme() {
  var theme = "dark";

  try {
    if (window.localStorage.getItem("subspace.theme") === "light") {
      theme = "light";
    }
  } catch {
    // Storage can be blocked; keep the default.
  }

  var root = document.documentElement;
  root.classList.toggle("dark", theme === "dark");
  root.classList.toggle("light", theme === "light");
  root.style.colorScheme = theme;

  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta)
    meta.setAttribute("content", theme === "dark" ? "#131312" : "#ffffff");
})();
