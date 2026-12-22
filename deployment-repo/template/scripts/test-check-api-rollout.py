#!/usr/bin/env python3
"""Kubernetes-shaped fixtures; the real command never contacts a cluster in these tests."""

from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
import json
from pathlib import Path
from subprocess import CompletedProcess
import unittest
from unittest.mock import patch


spec = spec_from_file_location("check_api_rollout", Path(__file__).with_name("check-api-rollout.py"))
check = module_from_spec(spec)
spec.loader.exec_module(check)

REVISION = "a" * 40
DIGEST = "sha256:" + "b" * 64
IMAGE = "registry.example.com/subspace/api@" + DIGEST
ANNOTATION = "deploy.example.com/revision"
LABELS = {"app": "example-api"}
IP = "10.42.1.5"
ARGS = ["--context", "example-cluster", "--namespace", "example", "--deployment", "api", "--service", "api", "--container", "api",
        "--revision", REVISION, "--digest", DIGEST, "--revision-annotation", ANNOTATION]


def metadata(name, uid, *, annotations=None, owner=None, labels=LABELS):
    value = {"name": name, "namespace": "example", "uid": uid, "labels": dict(labels),
             "annotations": annotations or {}}
    if owner:
        kind, ref, owner_uid = owner
        value["ownerReferences"] = [{"apiVersion": "v1" if kind == "Service" else "apps/v1", "kind": kind,
                                     "name": ref, "uid": owner_uid, "controller": True}]
    return value


def fixture():
    template = {"metadata": {"labels": LABELS, "annotations": {ANNOTATION: REVISION}},
                "spec": {"containers": [{"name": "api", "image": IMAGE}]}}
    dep = {"kind": "Deployment", "apiVersion": "apps/v1",
           "metadata": {**metadata("api", "deploy-uid", annotations={check.ROLLOUT: "3"}), "generation": 7},
           "spec": {"replicas": 1, "strategy": {"type": "Recreate"}, "selector": {"matchLabels": LABELS},
                    "template": template}, "status": {"observedGeneration": 7, "replicas": 1, "updatedReplicas": 1,
                                                        "readyReplicas": 1, "availableReplicas": 1}}
    rs = {"kind": "ReplicaSet", "apiVersion": "apps/v1",
          "metadata": {**metadata("api-current", "rs-uid", annotations={check.ROLLOUT: "3"},
                                  owner=("Deployment", "api", "deploy-uid")), "generation": 2},
          "spec": {"replicas": 1, "selector": {"matchLabels": LABELS}, "template": deepcopy(template)},
          "status": {"observedGeneration": 2, "replicas": 1}}
    old = deepcopy(rs)
    old["metadata"].update(name="api-retired", uid="old-rs-uid", annotations={check.ROLLOUT: "2"})
    old["spec"]["replicas"] = old["status"]["replicas"] = 0
    pod = {"kind": "Pod", "apiVersion": "v1",
           "metadata": metadata("api-current-1", "pod-uid", annotations={ANNOTATION: REVISION},
                                owner=("ReplicaSet", "api-current", "rs-uid")),
           "spec": deepcopy(template["spec"]), "status": {"phase": "Running", "podIP": IP, "podIPs": [{"ip": IP}],
               "containerStatuses": [{"name": "api", "ready": True, "imageID": IMAGE, "state": {"running": {"startedAt": "2026-01-01T09:00:00Z"}}}]}}
    ref = {"kind": "Pod", "namespace": "example", "name": "api-current-1", "uid": "pod-uid"}
    service = {"kind": "Service", "apiVersion": "v1", "metadata": metadata("api", "service-uid"),
               "spec": {"selector": LABELS, "type": "ClusterIP", "ports": [{"port": 80, "targetPort": 3000}]}}
    endpoint = {"kind": "Endpoints", "apiVersion": "v1", "metadata": metadata("api", "endpoints-uid"),
                "subsets": [{"addresses": [{"ip": IP, "targetRef": ref}], "ports": [{"port": 3000}]}]}
    partition = {"kind": "EndpointSlice", "apiVersion": "discovery.k8s.io/v1", "addressType": "IPv4",
                 "metadata": metadata("api-1", "slice-uid", labels={check.BACKENDS: "api"},
                                      owner=("Service", "api", "service-uid")),
                 "ports": [{"port": 3000}], "endpoints": [{"addresses": [IP], "conditions": {"ready": True, "serving": True,
                                                                   "terminating": False}, "targetRef": ref}]}
    return {"deployment": dep, "replicasets": [rs, old], "pods": [pod], "services": [service],
            "endpoints": [endpoint], "endpointslices": [partition]}


class RolloutTests(unittest.TestCase):
    def invoke(self, data, broken=None, second=None):
        calls = []

        def kubectl(argv, **kwargs):
            self.assertEqual(argv[:6], ["kubectl", "--context=example-cluster", "--namespace", "example", "--request-timeout=10s", "get"])
            self.assertEqual(argv[-2:], ["-o", "json"])
            self.assertTrue(kwargs["check"])
            resource = argv[6]
            if resource == "deployment" and resource in calls and second is not None:
                data.update(second)
            calls.append(resource)
            value = data[resource] if resource == "deployment" else {"kind": "List", "items": data[resource]}
            return CompletedProcess(argv, 0, stdout=b"not json" if resource == broken else json.dumps(value).encode())

        out, err = StringIO(), StringIO()
        with patch.object(check.subprocess, "run", side_effect=kubectl), redirect_stdout(out), redirect_stderr(err):
            result = check.main(ARGS)
        return result, out.getvalue(), err.getvalue(), calls

    def test_settled_rollout_records_pinned_pods_after_two_observations(self):
        result, out, err, calls = self.invoke(fixture())
        self.assertEqual((result, err), (0, ""))
        self.assertEqual(calls, list(fixture()) * 2)
        row = json.loads(out)
        self.assertEqual((row["deployment"], row["namespace"], row["revision"], row["digest"]),
                         ("api", "example", REVISION, DIGEST))
        self.assertEqual(row["context"], "example-cluster")
        self.assertEqual(row["pods"], [{"name": "api-current-1", "uid": "pod-uid", "address": IP, "startedAt": "2026-01-01T09:00:00Z"}])
        self.assertRegex(row["observedAt"], r"\+00:00$")

    def test_refuses_unproved_rollout(self):
        def second_active(data):
            data["replicasets"][1]["spec"]["replicas"] = 1
            data["replicasets"][1]["status"]["replicas"] = 1

        def old_unlabelled_pod(data):
            pod = deepcopy(data["pods"][0])
            pod["metadata"] = metadata("api-retired-1", "old-pod", labels={}, owner=("ReplicaSet", "api-retired", "old-rs-uid"))
            data["pods"].append(pod)

        def extra_slice(data):
            partition = deepcopy(data["endpointslices"][0])
            partition["metadata"] = metadata("extra-slice", "extra-uid", labels={check.BACKENDS: "different"})
            data["endpointslices"].append(partition)

        cases = [
            ("Host-network", lambda d: d["pods"][0]["spec"].update(hostNetwork=True)),
            ("backend ports", lambda d: d["endpointslices"][0].pop("ports")),
            ("backend ports", lambda d: d["endpoints"][0]["subsets"][0]["ports"][0].update(port=9999)),
            ("exactly one API ReplicaSet", second_active),
            ("not Recreate", lambda d: d["deployment"]["spec"]["strategy"].update(type="RollingUpdate")),
            ("unexpected image digest", lambda d: d["pods"][0]["status"]["containerStatuses"][0].update(imageID="wrong")),
            ("commit annotation", lambda d: d["pods"][0]["metadata"]["annotations"].clear()),
            ("extra Endpoints", lambda d: d["endpoints"].append({**d["endpoints"][0], "metadata": metadata("extra", "extra-uid")})),
            ("EndpointSlice backend", lambda d: d["endpointslices"][0]["endpoints"][0].update(addresses=["10.42.1.9"])),
            ("extra EndpointSlice targets", extra_slice),
            ("retired API ReplicaSet", old_unlabelled_pod),
            ("not current", lambda d: d["deployment"]["status"].update(observedGeneration=6)),
            ("not owned", lambda d: d["pods"][0]["metadata"].pop("ownerReferences")),
        ]
        for reason, mutate in cases:
            with self.subTest(reason=reason):
                data = fixture()
                mutate(data)
                result, out, err, _ = self.invoke(data)
                self.assertEqual((result, out), (1, ""))
                self.assertIn(reason, err)

    def test_unreadable_json_fails_without_emitting_evidence(self):
        result, out, err, _ = self.invoke(fixture(), broken="pods")
        self.assertEqual((result, out), (1, ""))
        self.assertIn("Could not read pods JSON", err)

    def test_rollout_change_between_observations_fails(self):
        later = fixture()
        later["deployment"]["metadata"]["uid"] = "replacement"
        for row in later["replicasets"]:
            row["metadata"]["ownerReferences"][0]["uid"] = "replacement"
        result, out, err, _ = self.invoke(fixture(), second=later)
        self.assertEqual((result, out), (1, ""))
        self.assertIn("changed while it was being observed", err)


if __name__ == "__main__":
    unittest.main()
