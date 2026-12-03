// Preloaded only by host command tests, so a root-only command can run in a child process that is
// not root. The command's own check is unchanged; the tests cover it separately without this file.
Object.defineProperty(process, "getuid", { value: () => 0 });
