#!/usr/bin/env python3
"""Read-only evidence for a settled, single-stack Kubernetes API rollout."""

import argparse
from datetime import datetime, timezone
from ipaddress import ip_address
import json
import re
import subprocess
import sys


REVISION = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
NAME = re.compile(r"[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?")
ROLLOUT = "deployment.kubernetes.io/revision"
BACKENDS = "kubernetes.io/service-name"
KINDS = {"replicasets": "ReplicaSet", "pods": "Pod", "services": "Service",
         "endpoints": "Endpoints", "endpointslices": "EndpointSlice"}


class Unproved(RuntimeError):
    pass


def require(condition, reason):
    if not condition:
        raise Unproved(reason)


def items(row, key):
    value = row.get(key, [])
    require(isinstance(value, list) and all(isinstance(item, dict) for item in value), f"Invalid {key} list")
    return value


def meta(row):
    return row["metadata"]


def labels(row):
    return meta(row).get("labels", {})


def matches(selector, values):
    return bool(selector) and all(values.get(key) == value for key, value in selector.items())


def owned(row, kind, owner):
    refs = [ref for ref in items(meta(row), "ownerReferences") if ref.get("controller") is True]
    return len(refs) == 1 and all(refs[0].get(k) == v for k, v in
                                 (("kind", kind), ("name", owner["name"]), ("uid", owner["uid"])))


def current(row):
    generation = meta(row)["generation"]
    return type(generation) is int and generation > 0 and row["status"].get("observedGeneration") == generation


def live(row):
    return meta(row).get("deletionTimestamp") is None


def identity(row, namespace):
    name, uid = meta(row)["name"], meta(row)["uid"]
    require(meta(row)["namespace"] == namespace and NAME.fullmatch(name) and isinstance(uid, str) and uid,
            "Invalid or out-of-namespace object identity")
    return name, uid


def pin(row, opts):
    require(meta(row).get("annotations", {}).get(opts.revision_annotation) == opts.revision,
            "Deployment template or pod is missing the expected commit annotation")
    spec = row["spec"]
    require(not spec.get("hostNetwork"), "Host-network API pods cannot establish client attribution")
    require(not items(spec, "ephemeralContainers") and not items(spec, "initContainers"),
            "Unexpected init or ephemeral container")
    pinned_containers(items(spec, "containers"), opts, "image")


def pinned_containers(rows, opts, field):
    expected = {opts.container: opts.digest}
    if opts.proxy:
        expected[opts.proxy] = opts.proxy_digest
    actual = {row["name"]: row for row in rows}
    require(len(rows) == len(expected) and actual.keys() == expected.keys(), "Unexpected API container set")
    for name, digest in expected.items():
        require(pinned_image(actual[name].get(field), digest), "API or proxy runs an unexpected image digest")


def pinned_image(value, digest):
    if not isinstance(value, str):
        return False
    name, delimiter, pin = value.partition("@")
    return bool(name and delimiter and pin == digest)


def address(value):
    require(isinstance(value, str) and "%" not in value, "Invalid backend IP address")
    return str(ip_address(value))


def resolved_ports(service, pod):
    declared = [port for container in pod["spec"]["containers"] for port in items(container, "ports")]
    result = []
    for port in items(service["spec"], "ports"):
        protocol = port.get("protocol", "TCP")
        source = port["port"]
        target = port.get("targetPort", source)
        if isinstance(target, str):
            matches = [p["containerPort"] for p in declared if p.get("name") == target
                       and p.get("protocol", "TCP") == protocol]
            require(len(matches) == 1, "Cannot resolve API Service target port")
            target = matches[0]
        require(protocol == "TCP" and all(type(n) is int and 0 < n <= 65535 for n in (source, target)),
                "Invalid API Service port")
        result.append((port.get("name", ""), protocol, target, source))
    require(result, "Missing API Service ports")
    return sorted(result)


def verify_endpoints(endpoint, slices, service, selector, pod_refs, opts, routes, service_name):
    """Use service/target identities and addresses, not labels alone, to account for backends."""
    def check_ports(row):
        ports = [(p.get("name") or "", p.get("protocol", "TCP"), p.get("port")) for p in items(row, "ports")]
        require(sorted(ports) == [route[:3] for route in routes], "API backend ports differ from Service targets")

    seen = []
    sliced = []
    uids = {pod["uid"] for pod in pod_refs.values()}
    names = {pod["name"] for pod in pod_refs.values()}

    def api_pod(ref, ip):
        return ip in pod_refs or ref.get("uid") in uids or (ref.get("kind") == "Pod"
            and ref.get("namespace", opts.namespace) == opts.namespace and ref.get("name") in names)

    def target(ref, ip):
        expected = pod_refs.get(ip)
        return expected is not None and (ref.get("kind"), ref.get("namespace"), ref.get("name"), ref.get("uid")) == (
            "Pod", opts.namespace, expected["name"], expected["uid"])

    for row in endpoint:
        name, _ = identity(row, opts.namespace)
        belongs = name == service_name
        require(belongs or not matches(selector, labels(row)), "An extra Endpoints object carries the API selector")
        for subset in items(row, "subsets"):
            if belongs:
                check_ports(subset)
            for key in ("addresses", "notReadyAddresses"):
                for entry in items(subset, key):
                    ip, ref = address(entry["ip"]), entry.get("targetRef", {})
                    require(belongs or not api_pod(ref, ip),
                            "An extra Endpoints object targets an API pod")
                    if belongs:
                        require(live(row) and key == "addresses" and target(ref, ip), "Unexpected or unready API endpoint")
                        seen.append(ip)
    for row in slices:
        identity(row, opts.namespace)
        belongs = labels(row).get(BACKENDS) == service_name
        require(not belongs or (live(row) and owned(row, "Service", meta(service))),
                "An API EndpointSlice does not belong to the current Service")
        require(belongs or not matches(selector, labels(row)), "An extra EndpointSlice carries the API selector")
        if belongs:
            check_ports(row)
        for entry in items(row, "endpoints"):
            ref, conditions = entry.get("targetRef", {}), entry.get("conditions", {})
            for raw in entry["addresses"]:
                # Other services may use FQDN slices. Still detect their Pod references.
                ip = address(raw) if belongs or row.get("addressType") in ("IPv4", "IPv6") else raw
                require(belongs or not api_pod(ref, ip),
                        "An extra EndpointSlice targets an API pod")
                if belongs:
                    require(conditions.get("ready") is True and conditions.get("serving") is not False
                            and conditions.get("terminating") is not True and target(ref, ip),
                            "Unexpected or unready API EndpointSlice backend")
                    sliced.append(ip)
    require(sorted(seen) == sorted(pod_refs) == sorted(sliced), "Service Endpoints and EndpointSlices do not match every API pod exactly once")


def verify(snapshot, opts):
    deployment = snapshot["deployment"]
    name, uid = identity(deployment, opts.namespace)
    spec = deployment["spec"]
    require(name == opts.deployment and live(deployment) and current(deployment), "API Deployment is not current")
    require(spec["strategy"]["type"] == "Recreate", "API Deployment strategy is not Recreate")
    selector = spec["selector"]["matchLabels"]
    require(isinstance(selector, dict) and selector and all(isinstance(v, str) for v in selector.values())
            and not spec["selector"].get("matchExpressions"), "Expected a non-empty API matchLabels selector")
    rollout = meta(deployment)["annotations"][ROLLOUT]
    require(isinstance(rollout, str) and re.fullmatch(r"[1-9][0-9]*", rollout), "No current Kubernetes rollout revision")
    replicas = spec["replicas"]
    require(type(replicas) is int and replicas > 0 and all(deployment["status"].get(k) == replicas for k in
            ("replicas", "updatedReplicas", "readyReplicas", "availableReplicas")), "API Deployment has not settled")
    pin(spec["template"], opts)

    active, owned_replicas = [], []
    for row in snapshot["replicasets"]:
        identity(row, opts.namespace)
        belongs = owned(row, "Deployment", meta(deployment))
        if not belongs:
            require(not (matches(selector, labels(row)) or matches(selector, labels(row["spec"]["template"]))
                         or matches(selector, row["spec"]["selector"].get("matchLabels", {}))),
                    "An extra ReplicaSet carries the API selector")
            continue
        require(live(row) and current(row), "An API ReplicaSet is not current")
        owned_replicas.append(meta(row))
        wanted, actual = row["spec"]["replicas"], row["status"]["replicas"]
        require(type(wanted) is int and type(actual) is int and wanted == actual and wanted >= 0,
                "An API ReplicaSet has not settled")
        if wanted:
            active.append(row)
    require(len(active) == 1, "Expected exactly one API ReplicaSet with replicas")
    replica = active[0]
    require(meta(replica).get("annotations", {}).get(ROLLOUT) == rollout and replica["spec"]["replicas"] == replicas,
            "Active API ReplicaSet is not the Deployment's current revision")
    pin(replica["spec"]["template"], opts)

    pods = {}
    for row in snapshot["pods"]:
        pod_name, pod_uid = identity(row, opts.namespace)
        selected, belongs = matches(selector, labels(row)), owned(row, "ReplicaSet", meta(replica))
        require(selected == belongs, "An API pod is unselected or not owned by the active ReplicaSet")
        require(belongs or not any(owned(row, "ReplicaSet", older) for older in owned_replicas),
                "A pod from a retired API ReplicaSet still exists")
        if not selected:
            continue
        pin(row, opts)
        status = row["status"]
        running = items(status, "containerStatuses")
        pinned_containers(running, opts, "imageID")
        require(live(row) and status.get("phase") == "Running" and all(
            entry.get("ready") is True and isinstance(entry.get("state", {}).get("running"), dict)
            for entry in running), "API pod is not running and ready")
        ip = address(status["podIP"])
        parsed = ip_address(ip)
        require(not parsed.is_loopback and not parsed.is_unspecified and not parsed.is_multicast, "Unusable API pod address")
        require(ip not in pods and [address(entry["ip"]) for entry in items(status, "podIPs")] == [ip],
                "Expected distinct single-stack API pod addresses")
        instances = {}
        for entry in running:
            started = entry["state"]["running"].get("startedAt")
            identifier = entry.get("containerID")
            require(isinstance(started, str) and datetime.fromisoformat(started.replace("Z", "+00:00")).tzinfo is not None
                    and isinstance(identifier, str) and identifier.strip(), "Missing API container start time or ID")
            instances[entry["name"]] = {"startedAt": started, "id": identifier}
        pods[ip] = {"name": pod_name, "uid": pod_uid, "address": ip, "instances": instances,
                    "startedAt": instances[opts.container]["startedAt"]}
    require(len(pods) == replicas, "API pod count does not match the Deployment")

    services = {}
    expected = {opts.service}
    if opts.hook_service:
        expected.add(opts.hook_service)
    pod_labels = [labels(row) for row in snapshot["pods"] if matches(selector, labels(row))]
    for row in snapshot["services"]:
        service_name, _ = identity(row, opts.namespace)
        selects = row["spec"].get("selector", {})
        if service_name in expected:
            require(service_name not in services and live(row) and selects == selector
                    and row["spec"].get("type") != "ExternalName", "Invalid API Service or selector")
            services[service_name] = row
        else:
            require(not any(matches(selects, values) for values in pod_labels), "An extra Service selects API pods")
    require(services.keys() == expected, "Missing API Service")
    bindings = {}
    for key, service in services.items():
        routes = resolved_ports(service, spec["template"])
        require(resolved_ports(service, replica["spec"]["template"]) == routes and
                all(resolved_ports(service, pod) == routes for pod in snapshot["pods"] if matches(selector, labels(pod))),
                "API pod ports differ from the Deployment")
        # Each declared Service is verified separately. Unrecognised objects stay visible on every pass.
        others = expected - {key}
        endpoints = [row for row in snapshot["endpoints"] if identity(row, opts.namespace)[0] not in others]
        slices = [row for row in snapshot["endpointslices"] if labels(row).get(BACKENDS) not in others]
        verify_endpoints(endpoints, slices, service, selector, pods, opts, routes, key)
        bindings[key] = {"serviceUid": meta(service)["uid"], "routes": routes}
    extra = {}
    if opts.proxy:
        extra.update(proxy=opts.proxy, proxyDigest=opts.proxy_digest)
    if opts.hook_service:
        extra["hookService"] = {"name": opts.hook_service, **bindings[opts.hook_service]}
    return {"context": opts.context, "deployment": name, "deploymentUid": uid, "namespace": opts.namespace, "service": opts.service,
            **bindings[opts.service], **extra,
            "replicaSetUid": meta(replica)["uid"], "revision": opts.revision, "digest": opts.digest,
            "pods": sorted(pods.values(), key=lambda pod: pod["name"])}


def read(opts, resource, name=None):
    command = ["kubectl", "--context=" + opts.context, "--namespace", opts.namespace,
               "--request-timeout=10s", "get", resource]
    if name is not None:
        command.append(name)
    try:
        result = subprocess.run([*command, "-o", "json"], capture_output=True, check=True, timeout=15)
        value = json.loads(result.stdout)
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
        raise Unproved(f"Could not read {resource} JSON from Kubernetes") from None
    require(isinstance(value, dict), f"Unexpected {resource} JSON")
    if name is not None:
        require(value.get("kind") == "Deployment", "Expected Kubernetes Deployment JSON")
        return value
    require("items" in value and not value.get("metadata", {}).get("continue"), f"Incomplete {resource} list")
    kind, rows = KINDS[resource], items(value, "items")
    require((value.get("kind") == "List" and all(row.get("kind") == kind for row in rows))
            or (value.get("kind") == kind + "List" and all(row.get("kind", kind) == kind for row in rows)),
            f"Unexpected object kind in {resource} list")
    return rows


def collect(opts):
    return {"deployment": read(opts, "deployment", opts.deployment), **{
        resource: read(opts, resource) for resource in
        ("replicasets", "pods", "services", "endpoints", "endpointslices")}}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("context", "namespace", "deployment", "service", "container", "revision-annotation", "revision", "digest"):
        parser.add_argument("--" + arg, required=True)
    parser.add_argument("--proxy")
    parser.add_argument("--proxy-digest")
    parser.add_argument("--hook-service")
    opts = parser.parse_args(argv)
    try:
        require(all(NAME.fullmatch(value) for value in (opts.namespace, opts.deployment, opts.service, opts.container))
                and REVISION.fullmatch(opts.revision) and DIGEST.fullmatch(opts.digest), "Invalid rollout coordinates or expected pin")
        if opts.proxy is not None or opts.proxy_digest is not None:
            require(NAME.fullmatch(opts.proxy or "") and opts.proxy != opts.container
                    and DIGEST.fullmatch(opts.proxy_digest or ""), "Invalid proxy name or digest")
        if opts.hook_service is not None:
            require(NAME.fullmatch(opts.hook_service) and opts.hook_service != opts.service, "Invalid hook Service")
        started = datetime.now(timezone.utc)
        first = verify(collect(opts), opts)
        require(first == verify(collect(opts), opts), "API rollout changed while it was being observed")
    except Unproved as error:
        print(f"API rollout unproved: {error}", file=sys.stderr)
        return 1
    except (TypeError, ValueError, KeyError, AttributeError, RecursionError):
        print("API rollout unproved: Kubernetes returned missing or malformed object fields", file=sys.stderr)
        return 1
    print(json.dumps({**first, "observedAt": started.isoformat()}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
