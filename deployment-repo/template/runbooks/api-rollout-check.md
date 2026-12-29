# Check a Kubernetes API rollout

Run the evidence steps unattended in the deployment workflow after Kubernetes
reports the API rollout ready, and again immediately before any future
service-identity activation. Use the same workflow concurrency and target as
the deploy, so observations cannot be used across another rollout. This
template does not contain a deploy workflow; add the steps in the hosting
repository's workflow, not the agent-kit job. No manual operator command is
part of the procedure.

## Inputs and workflow

- Pass the context, namespace, Deployment, Service, API container and commit
  annotation key from trusted workflow configuration. Pass the reviewed full
  commit and immutable `sha256:` image digest from the deploy outputs, not
  back from the objects being verified. The API container and pod
  template must already use that digest and annotation. This check supports
  a dedicated Service, direct single-stack pod addresses and `Recreate`.
  Unsupported shapes fail rather than matching by name alone.
- For a TLS sidecar, pass its exact name and separately pinned digest from
  trusted deployment configuration with `--proxy` and `--proxy-digest`. For a
  second Service targeting the same pods, pass its name with `--hook-service`.
  Verify the returned `proxy`, `proxyDigest` and `hookService.name` against
  these inputs. Both Services must route to the same complete set of ready
  pods. No additional containers or Services are inferred from the cluster.
- Give the workflow identity `get` on the Deployment and `list` on the
  namespace's ReplicaSets, Pods, Services, Endpoints and EndpointSlices. It
  needs read visibility over the namespace, not permissions to change it.
- Set the API pool's PostgreSQL `application_name` to `subspace-api/<full
  deployed commit>` in its workflow-managed database URL. The separate
  observer connection needs read-only access to the target database and
  visibility via `pg_read_all_stats`. Set `DATABASE_URL` from the secret store
  for the observer command only. Never pass the URL
  as a command argument or artifact. Pass the API's actual database
  role separately. An application name by itself does not identify a process.

Run the two commands sequentially in the workflow, using the deployed source
checkout for the second command. Use private artifact storage. Do not retain
an old successful report when a new check fails. Run
`python3 -B scripts/test-check-api-rollout.py` explicitly in CI. Use a fresh
private working directory per run. Keep both checks on the same runner and
pass only the file produced in that run. Compare the digest and target
coordinates with the trusted deployment outputs before relying on either
report. The database command checks the revision and freshness, and relies
on the workflow for this binding. A different target can run the same revision.

```sh
set -eu
umask 077
# Start in the deployment checkout. The workflow supplies an absolute pinned
# checkout path and injects OBSERVER_DATABASE_URL from the secret store.
DEPLOYMENT_CHECKOUT="$PWD"
REPORT_DIR=$(mktemp -d)
cd "$REPORT_DIR"
ROLLOUT_ARTIFACT_PATH="$PWD/api-rollout.json"
set --
if [ -n "${PROXY_NAME:-}${PROXY_DIGEST:-}" ]; then
  set -- --proxy "${PROXY_NAME:?}" --proxy-digest "${PROXY_DIGEST:?}"
fi
if [ -n "${HOOK_SERVICE:-}" ]; then
  set -- "$@" --hook-service "$HOOK_SERVICE"
fi
python3 "$DEPLOYMENT_CHECKOUT/scripts/check-api-rollout.py" "$@" \
  --context "$KUBE_CONTEXT" --namespace "$API_NAMESPACE" \
  --deployment "$API_DEPLOYMENT" --service "$API_SERVICE" --container "$API_CONTAINER" \
  --revision-annotation "$API_REVISION_ANNOTATION" --revision "$DEPLOYED_COMMIT" --digest "$DEPLOYED_DIGEST" \
  > "$ROLLOUT_ARTIFACT_PATH"
(cd "$PINNED_SUBSPACE_CHECKOUT/subspace-api" && \
  DATABASE_URL="$OBSERVER_DATABASE_URL" bun scripts/database-clients.ts --evidence "$ROLLOUT_ARTIFACT_PATH" \
    --revision "$DEPLOYED_COMMIT" --api-role "$API_DATABASE_ROLE") > database-clients.json
jq -e --arg rev "$DEPLOYED_COMMIT" --arg digest "$DEPLOYED_DIGEST" \
  --arg ctx "$KUBE_CONTEXT" --arg ns "$API_NAMESPACE" --arg dep "$API_DEPLOYMENT" \
  --arg proxy "${PROXY_NAME:-}" --arg pin "${PROXY_DIGEST:-}" --arg hook "${HOOK_SERVICE:-}" \
  --arg svc "$API_SERVICE" --slurpfile db database-clients.json '
  .revision == $rev and .digest == $digest and .context == $ctx
  and (.proxy // "") == $proxy and (.proxyDigest // "") == $pin
  and (.hookService.name // "") == $hook
  and .namespace == $ns and .deployment == $dep and .service == $svc
  and ($db | length) == 1 and $db[0].verified == true
  and $db[0].revision == $rev and $db[0].digest == $digest
  and $db[0].rolloutObservedAt == .observedAt
  and $db[0].target == {context,namespace,deployment,deploymentUid,replicaSetUid}
' "$ROLLOUT_ARTIFACT_PATH" >/dev/null
```

While activation is off, gate the post-deploy check behind a default-off
workflow flag, or run it as a non-blocking evidence step that records and
reports failure. Do not make an off-only deployment depend on these
prerequisites. Before activation, a failed, missing or stale report is always
a hard stop; do not reuse the non-blocking step for that decision.

## Evidence and limits

The rollout record names the Deployment and current ReplicaSet identities,
context, namespace, Service, pinned revision and digest, pods and their addresses, and
when they were observed. It checks twice for the same stable result, including
the runtime digest and backend targets. The PostgreSQL report samples client
sessions of the same database while the rollout record is fresh. It records
the declared revision label (or that it was unrecognised), source address,
backend start and attribution result. A loopback, Unix socket, unknown
address, wrong role or revision, or invisible backend start fails the check.
A session older than its container or a pod using the host network also fails.
An empty result cannot establish that the API is running. SQLite is unsupported.
The one-minute freshness budget includes both scans. Pin the platform image
digest from the trusted build output and require the runtime to match it.
Never derive the expected digest from the cluster. An index digest alone may not match.

These are observations, not an activation command or a fence. They detect
unexpected live backends and clients in scope; they cannot prove that a
disconnected older process, host or replica cannot connect later. NAT, a
pooler or a proxy that hides the source pod prevents attribution. Before
activation, the deployment must also prove older listeners (including
loopback) cannot serve this database or any serving copy, and enforce the
approved downgrade-retirement workflow. Leave activation off without those
controls, even if both observations pass.

A failure means the expected rollout or its database attribution could not be
proved. Keep activation off. Inspect the reported resource or session class,
fix the workflow's rollout or isolation, and let the next check gather new
evidence. Do not kill sessions or change access automatically from a report.
