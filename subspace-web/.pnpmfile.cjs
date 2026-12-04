// openapi-typescript prints its output with the classic TypeScript compiler
// API, which TypeScript 7 no longer has. Its TypeScript peer would resolve to
// this project's TypeScript 7, so it gets TypeScript 5 as its own
// dependency instead. The project itself type-checks with TypeScript 7.
module.exports = {
  hooks: {
    readPackage(manifest) {
      if (manifest.name === "openapi-typescript") {
        delete manifest.peerDependencies?.typescript;
        manifest.dependencies = {
          ...manifest.dependencies,
          typescript: "5.9.3",
        };
      }
      return manifest;
    },
  },
};
