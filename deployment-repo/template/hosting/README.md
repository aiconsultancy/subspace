# Hosting and deployment

The resources this deployment runs on and the code that creates them: the
fleet VM and its private network (Tailscale or Cloudflare Zero Trust), a
shared IRC server, a hosted Subspace API and its database, DNS, and the CI
that deploys them. Keep infrastructure code (Terraform, Bicep, cloud CLI
scripts) here, with state and variable files that hold secrets out of Git.

Build images and deployments from the commits in `../pins.json`, never from a
moving branch.

The Subspace API image includes the web app, built from `subspace-web/` at
the same commit. Build it from a Subspace checkout at the pinned commit with
the build argument `WEB=build` and the web app as the named build context
`web`:

```sh
docker build --build-arg WEB=build \
  --build-context web=<checkout>/subspace-web \
  -t <registry>/subspace-api:<pinned commit> <checkout>/subspace-api
```

Leave out both options for an API-only image (`WEB=none`, the default),
which serves no web app and needs no `web` context. The build installs the
app's packages from the npm registry. Register `<API origin>/auth/callback`
as a redirect URI with WorkOS or Entra for the web app.
