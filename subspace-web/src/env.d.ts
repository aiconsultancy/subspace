/** What `import.meta.env` holds, with the values `vite.config.ts` sets. */
export type BuildEnv = ImportMetaEnv;

declare global {
  /**
   * What kind of build this is. Read these where they are used, as
   * `import.meta.env.DEMO`, and never through a shared constant: the bundler
   * then drops the mock code from the production build.
   */
  interface ImportMetaEnv {
    /** The build answers from the mock API: mock mode and the demo. */
    readonly MOCK_API: boolean;
    /** The public, read-only demo (`pnpm build:demo`). */
    readonly DEMO: boolean;
  }
}
