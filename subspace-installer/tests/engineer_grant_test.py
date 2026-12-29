"""Local Engineer admission and the install boundary that narrows or publishes it."""

from contextlib import ExitStack, redirect_stderr
import errno
from io import StringIO
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from engineer_install_test import enabled
from agent_files import MAX_BYTES, InputBudgetInvalid, input_budget, read_staged_json
import durable_file
import engineer_admission as admission
import engineer_grant as grant
from fixture import firewall_names, firewall_users, passwd
from policy_test import example_config, officer_secrets
import people
import runtime
from runtime import Invalid

GRANT_TEXT = '{\n  "0": "root",\n  "1700": "maintainer"\n}\n'
ENGINEER_GID = grant.engineer_gid  # The real lookup, before GrantTests substitutes this process's group.
LIB = Path(runtime.__file__).parent


def fresh_requests(cfg):
    settings = cfg["engineer"]
    return admission.fresh(settings["requestUsers"] if settings else None, people.Accounts())


def write_json(path, data):
    path.write_text(json.dumps(data))
    path.chmod(0o600)


def shell_lifecycle(*names):
    """The named install.sh functions, after the values its top level reads from the payload (PayloadValueTests)."""
    installer = (LIB.parent / "install.sh").read_text()
    values = f"request_guard=${{request_grant:-}}{grant.GUARD_SUFFIX}\nstaged_input_bytes={MAX_BYTES}\n"
    return values + "\n".join(re.search(rf"(?ms)^{name}\(\) \{{\n.*?^\}}", installer).group(0) for name in names)


class GrantTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.path = self.root / grant.FILENAME
        self.inputs = self.root / "fleet.json"
        self.rendered = self.root / admission.RENDERED_UIDS
        contexts = ExitStack()
        self.addCleanup(contexts.close)
        contexts.enter_context(patch.multiple(runtime, ETC=self.root, STATE=self.root))
        contexts.enter_context(patch.multiple(grant, PATH=self.path, OWNER=os.getuid(), engineer_gid=os.getgid))
        contexts.enter_context(patch.object(people, "REGISTRY_OWNER", os.getuid()))
        contexts.enter_context(patch.object(runtime, "stargate_features"))
        contexts.enter_context(patch.object(runtime, "require_stargate_capabilities"))

    def stage_policy(self, users):
        write_json(self.inputs, {"engineer": {"enabled": users is not None, "requestUsers": users}})

    def test_request_policy_names_canonical_accounts(self):
        cfg = enabled(requestUsers=["maintainer"])
        self.assertEqual(cfg["engineer"]["requestUsers"], frozenset({"maintainer"}))
        pwd = people.pwd
        with patch.object(pwd, "getpwuid", side_effect=KeyError(0)), \
                self.assertRaisesRegex(Invalid, "Cannot resolve root's passwd name"):
            fresh_requests(cfg)
        with passwd({"maintainer": 1700}), patch.object(pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=1700)), \
                self.assertRaisesRegex(Invalid, "Root's passwd name must name UID 0"):
            fresh_requests(cfg)
        with passwd({"maintainer": 1700}):
            self.assertEqual(fresh_requests(cfg), {0: "root", 1700: "maintainer"})
        with passwd({"old-name": 1700, "maintainer": 1700}), self.assertRaisesRegex(Invalid, "shares its UID"):
            fresh_requests(cfg)
        with passwd({}), self.assertRaisesRegex(Invalid, "must name an existing Linux account"):
            fresh_requests(cfg)
        for users, message in (("maintainer", "must be an array"), (["ss-service"], "cannot name fleet service users"),
                               (["bad name"], "Linux username"), ([True], "Linux username")):
            with self.subTest(users=users), self.assertRaisesRegex(Invalid, message):
                enabled(requestUsers=users)

    def test_narrow_can_run_without_the_runtime_or_a_passwd_lookup(self):
        isolated = self.root / "minimal"
        isolated.mkdir()
        for name in ("durable_file.py", "engineer_admission.py", "engineer_grant.py", "fleet_validate.py",
                     "engineer_model.py", "systemd_show.py", "people.py", "agent_files.py", "engineer-admission.guard",
                     "staged-input.bytes"):
            shutil.copyfile(LIB / name, isolated / name)
        runner = """
import os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import engineer_admission as admission
import engineer_grant as grant
import pwd
grant.PATH, grant.OWNER = Path(sys.argv[2]), os.getuid()
grant.engineer_gid = os.getgid
def unexpected(*_):
    raise AssertionError('narrowing looked up an account')
pwd.getpwnam = pwd.getpwuid = unexpected
sys.exit(admission.main(['narrow', sys.argv[3]]))
"""
        invalid = admission.INVALID_POLICY
        for content, code, expected in (
            (b'{"engineer":{"enabled":true,"requestUsers":[],"anotherTypo":true}}', 0, {0: "root"}),
            (b'{"engineer":{"enabled":true,"requestUsers":["alice"]}}', 0, {0: "root", 1701: "alice"}),
            (b'{"engineer":{"enabled":true,"requestUsers":["alice","ss-atlas"]}}', invalid, {0: "root"}),
            (b'{"engineer":{"enabled":true,"requestUsers":["Bad Name"]}}', invalid, {0: "root"}),
            (b'{"engineer":{"enabled":"yes"}}', invalid, {0: "root"}),
            (b'{"engineer":[]}', invalid, {0: "root"}),
            (b'[[[' * 5000, invalid, {0: "root"}), (b'{"other":' + b"1" * 5000 + b'}', invalid, {0: "root"}),
            (b'\xff', invalid, {0: "root"}), (b'{"engineer":{"enabled":false}}', 0, None),
        ):
            with self.subTest(code=code, prefix=content[:60]):
                self.path.write_text(grant.encode({0: "root", 1701: "alice"}))
                self.inputs.write_bytes(content)
                self.inputs.chmod(0o600)
                result = subprocess.run([sys.executable, "-B", "-c", runner, isolated, self.path, self.inputs],
                                        capture_output=True, timeout=10)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(grant.effective(self.path), expected)
                if b"ss-atlas" in content:
                    self.assertIn(b"cannot name fleet service users", result.stderr)

    def hosts(self, cfg):
        return people.resolve(people.inputs(cfg), state=self.root, strict=True, accounts=people.Accounts())

    def publish(self, *args):
        return admission.main(["publish", str(self.root), *args], state=self.root)

    def test_publication_plan_does_not_create_a_lock_to_skip(self):
        plans = admission.Publication
        enabled_users = frozenset()
        for users, reapply, present, guarded, expected in (
            (None, False, False, False, plans.Skip),
            (enabled_users, True, False, False, plans.Skip),
            (None, False, True, False, plans.Clear),
            (None, True, False, True, plans.Clear),
            (enabled_users, True, False, True, plans.Clear),
            (enabled_users, True, True, True, plans.Retain),
            (enabled_users, False, False, False, plans.Fresh),
        ):
            self.assertIs(admission.publication_plan(users, reapply, present=present, guarded=guarded), expected)
        self.stage_policy([])
        with patch.object(admission, "pinned", wraps=admission.pinned) as pinned:
            self.publish("--reapply")
        pinned.assert_called_once_with(self.path, create=False)
        self.assertFalse(grant.lock_path(self.path).exists())

    def test_a_host_without_the_engineer_clears_the_guard_a_failed_install_raised(self):
        try:
            ENGINEER_GID()
            self.skipTest("this host has the Engineer's group")
        except KeyError:
            pass
        guard = grant.guard_path(self.path)
        revoke = (f"etc={self.root} request_grant={self.path} here={LIB.parent}\n"
                  "python3() { return 0; }\n"  # The drain finds no lock: nothing can admit.
                  + shell_lifecycle("revoke_request_grant") + "\nrevoke_request_grant\n")
        lock = grant.lock_path(self.path)
        for policy, args, leftover in ((None, (), False), ([], ("--reapply",), False), (None, (), True)):
            with self.subTest(policy=policy, leftover=leftover), patch.object(grant, "engineer_gid", ENGINEER_GID):
                if leftover:  # Uninstall or Clear left the lock; the Engineer's group went later.
                    lock.touch(mode=0o640)
                subprocess.run(["bash", "-euc", revoke], check=True, capture_output=True, timeout=5)
                self.assertTrue(guard.exists(), "the failed install's guard")
                self.stage_policy(policy)
                self.publish(*args)
                admission.finish(self.path)
                self.assertFalse(guard.exists())
                self.assertEqual(lock.exists(), leftover)
                self.assertFalse(self.path.exists())
        # Narrowing revokes a stale grant under the leftover lock without the group.
        self.path.write_text(GRANT_TEXT)
        self.stage_policy(None)
        with patch.object(grant, "engineer_gid", ENGINEER_GID):
            self.assertEqual(admission.main(["narrow", str(self.inputs)]), 0)
        self.assertFalse(self.path.exists())

    def test_render_closes_a_retained_grant_that_a_changed_service_binding_overlaps(self):
        cfg = enabled(requestUsers=["maintainer"])
        self.path.write_text(GRANT_TEXT)

        def hosts(uid):
            return people.resolve(people.inputs(cfg, {"ss-fleet-web": uid}), state=self.root, strict=True,
                                  accounts=people.Accounts())

        with passwd({"maintainer": 1700, "ss-fleet-web": 1800}):
            with admission.pinned(self.path) as prepared:
                retained = prepared.check(frozenset({"maintainer"}), hosts(1800).identities, reapply=True)
            self.assertEqual(retained, {0: "root", 1700: "maintainer"})
        # Between prepare and render the web server's account comes to share the retained requester's UID.
        with passwd({"maintainer": 1700, "ss-fleet-web": 1700}), \
                self.assertRaisesRegex(Invalid, "service and model proxy UIDs cannot be"):
            admission.check_rendered(self.root, hosts(1700), self.path, accounts=people.Accounts())
        self.assertEqual(grant.effective(self.path), {0: "root"}, "closed before activation")
        self.assertFalse(self.rendered.exists(), "nothing staged for publication to admit from")

    def test_a_lift_that_cannot_be_made_durable_restores_the_guard_under_the_lock(self):
        self.path.write_text(GRANT_TEXT)
        guard = grant.guard_path(self.path)
        guard.touch()
        seen, real_sync = [], admission.durable_file.sync_directory

        def failed_sync(directory):
            if seen:
                return real_sync(directory)  # The guard's restoration syncs normally.
            seen.append(guard.exists())
            with self.assertRaisesRegex(grant.LockBusy, "held"), \
                    patch.object(grant, "EXCLUSIVE_WAIT", 0.05), admission.exclusive_lock(self.path):
                pass  # The lift holds the admission lock across the unlink and the sync.
            raise OSError("fixture sync failure")

        with (patch.object(grant, "engineer_gid", ENGINEER_GID),
              patch.object(admission.durable_file, "sync_directory", side_effect=failed_sync),
              self.assertRaisesRegex(OSError, "fixture sync failure")):
            admission.finish(self.path)
        self.assertEqual(seen, [False])
        self.assertTrue(guard.exists(), "the guard is back before the lock is released")
        self.assertEqual(grant.effective(self.path), {0: "root"})
        admission.finish(self.path)
        self.assertFalse(guard.exists())

    def test_a_failed_guard_restoration_removes_the_grant_before_unlocking(self):
        self.path.write_text(GRANT_TEXT)
        grant.guard_path(self.path).touch()
        original = admission.write_grant
        def withdraw(requests, path):
            with patch.object(grant, "EXCLUSIVE_WAIT", 0.05), self.assertRaises(grant.LockBusy), admission.exclusive_lock(path):
                pass
            original(requests, path)

        with (patch.object(admission, "write_grant", side_effect=withdraw),
              patch.object(admission.durable_file, "sync_directory", side_effect=[OSError("sync failed"), None]),
              patch.object(admission, "raise_publication_guard", side_effect=OSError("guard failed")) as restore,
              self.assertRaisesRegex(OSError, "sync failed")):
            admission.finish(self.path)
        restore.assert_called_once_with(self.path)
        self.assertFalse(self.path.exists())

    def test_the_drain_locks_the_protected_inode_without_the_group_database(self):
        lock = grant.lock_path(self.path)
        with patch.object(grant, "engineer_gid", side_effect=AssertionError("looked up the group")):
            admission.drain(self.path)
            self.assertFalse(lock.exists(), "the drain never creates the lock")
            lock.touch(mode=0o600)  # Root's, but not yet opened to the listener's group.
            admission.drain(self.path)
            lock.chmod(0o666)
            with self.assertRaisesRegex(grant.LockUnavailable, "protected"):
                admission.drain(self.path)

    def test_python_closure_drains_handlers_and_reports_an_unconfirmed_drain(self):
        guard = grant.guard_path(self.path)
        for existing in (False, True):
            with self.subTest(existing=existing):
                self.path.write_text(GRANT_TEXT)
                with admission.exclusive_lock(self.path, listener=True):
                    pass  # The listener's stable lock.
                guard.unlink(missing_ok=True)
                if existing:
                    guard.touch()
                drained = []
                with (patch.object(admission, "drain", side_effect=drained.append),
                      self.assertRaisesRegex(people.IdentityError, "fixture identity failure")):
                    with admission.close_on_failure(self.path):
                        raise people.IdentityError("fixture identity failure")
                self.assertEqual(drained, [self.path])
                # A listener still holding the shared lock: the guard stays and the drain is reported, not raised.
                with (grant.lock_file(self.path) as fd, patch.object(grant, "EXCLUSIVE_WAIT", 0.05),
                      redirect_stderr(StringIO()) as stderr,
                      self.assertRaisesRegex(people.IdentityError, "fixture identity failure")):
                    grant.wait_for_lock(fd, self.path, exclusive=False)
                    with admission.close_on_failure(self.path):
                        raise people.IdentityError("fixture identity failure")
                self.assertIn("handler drain could not be confirmed", stderr.getvalue())
                self.assertTrue(guard.exists())
                self.assertEqual(grant.effective(self.path), {0: "root"})

    def test_publishing_checks_registered_and_overlay_service_uids(self):
        cfg = enabled(requestUsers=["maintainer"])
        identity = self.root / "identity"
        identity.mkdir()
        sites = [{"name": "fixture", "overlayUser": "overlay-node"}]
        with passwd({"maintainer": 1700, "overlay-node": 1700}):
            with self.assertRaisesRegex(Invalid, "overlayUser overlay-node shares a UID"):
                admission.check_eligible(fresh_requests(cfg), self.hosts({**cfg, "sites": sites}).identities)
            operator = {**cfg, "sites": sites, "operators": ["maintainer"], "engineer": None}
            with patch.object(runtime.web, "check_listeners"):
                runtime.resolve_hosts(operator, accounts=people.Accounts())
            (identity / "gateway").write_text("1700\n")
            with self.assertRaisesRegex(Invalid, "Fleet service and model proxy UIDs cannot be"):
                admission.check_eligible(fresh_requests(cfg), self.hosts(cfg).identities)
        with passwd({"maintainer": 1700, "viewer-alias": 1700}), \
                patch.object(people.pwd, "getpwuid", side_effect=AssertionError("dashboard only needs UIDs")):
            off = {**cfg, "operators": ["viewer-alias"], "engineer": None}
            self.assertEqual(people.operator_uids(off["operators"], people.Accounts()), {1700})

    def test_proxy_and_loopback_gateway_are_not_requesters(self):
        with passwd({"maintainer": 1700}):
            cfg = {**enabled(), "loopbackGateway": {"user": "maintainer", "port": 1}}
            with self.assertRaisesRegex(Invalid, "loopbackGateway account cannot be an Engineer request user"):
                admission.check_eligible({1700: "maintainer"}, self.hosts(cfg).identities)
        with passwd({"proxy-account": 1700}):
            with self.assertRaisesRegex(Invalid, "Fleet service and model proxy UIDs cannot be"):
                admission.check_eligible({1700: "maintainer"}, people.ServiceIdentities({}, {}, {"proxy-account": 1700}, {}, {}))

    def test_service_identity_is_resolved_once_when_used_for_more_than_one_exclusion(self):
        with passwd({"fixture-service": 1700}), \
                patch.object(people.pwd, "getpwnam", wraps=people.pwd.getpwnam) as lookup:
            inputs = people.HostInputs(("fixture-service",), ("fixture-service",), "fixture-service")
            exclusions = people.resolve(inputs, state=self.root, strict=True, accounts=people.Accounts())
        lookup.assert_called_once_with("fixture-service")
        self.assertEqual((exclusions.identities.proxies, exclusions.identities.overlays, exclusions.gateway_passwd.pw_uid),
                         ({"fixture-service": 1700}, {"fixture-service": 1700}, 1700))

    def test_identity_registry_is_strict_except_on_a_plan(self):
        self.assertEqual(people.registrations(self.root, strict=True), {})
        (self.root / "slug").write_text("example-fleet\n")
        self.assertEqual(people.registrations(self.root, strict=False), {})
        with self.assertRaisesRegex(Invalid, "identity registry is missing"):
            people.registrations(self.root, strict=True)
        (self.root / "identity").mkdir()
        (self.root / "identity/ss-gateway").write_text("not a UID")
        with self.assertRaisesRegex(Invalid, "identity registry is unreadable"):
            people.registrations(self.root, strict=True)

    def test_render_resolves_only_firewall_people_and_maintenance_resolves_none(self):
        cfg = enabled(requestUsers=["departed"])
        for install in (False, True):
            with (patch.object(runtime.engineer_install, "verified_identity_or_revoke"), patch.object(runtime.engineer_install, "check_sudo"),
                  patch.object(admission, "pinned", wraps=admission.pinned) as pinned,
                  patch.object(admission, "fresh", side_effect=AssertionError("resolved a requester")),
                  patch.object(people, "resolve", return_value=people.HostPeople(
                      people.ServiceIdentities({}, {}, {}, {}, {}), None)) as resolve,
                  patch.object(runtime, "provision_accounts", side_effect=Invalid("provisioning sentinel")),
                  self.assertRaisesRegex(Invalid, "provisioning sentinel")):
                runtime.render(cfg, {}, install=install)
            self.assertEqual(resolve.call_count, int(install))
            pinned.assert_not_called()

    def test_publication_is_checked_at_the_grant_path_without_network_preflight(self):
        cfg = {**enabled(requestUsers=["maintainer"]), "operators": ["departed"],
               "loopbackGateway": {"user": "gateway", "port": 65535}}
        self.stage_policy(["maintainer"])
        self.path.write_bytes(b"\xff")
        with self.assertRaises(ValueError):
            grant.effective(self.path)
        with (passwd({"maintainer": 1700, "gateway": 1800}),
              patch.object(runtime, "validate", side_effect=AssertionError("revalidated the fleet")),
              patch.object(runtime.web, "check_gateway_host", side_effect=AssertionError("checked the bind port"))):
            admission.record_rendered_hosts(self.root, self.hosts(cfg))
            self.publish()
            self.assertEqual(self.path.read_text(), GRANT_TEXT)
            self.assertEqual(self.path.stat().st_mode & 0o777, 0o644)
            self.assertTrue(grant.guarded(self.path))
            metadata = grant.lock_path(self.path).stat()
            self.assertEqual((metadata.st_uid, metadata.st_gid, stat.S_IMODE(metadata.st_mode)),
                             (os.getuid(), os.getgid(), 0o640))
            admission.main(["finish"])
            self.assertFalse(grant.guard_path(self.path).exists())
            with patch.object(durable_file, "write_durable", side_effect=AssertionError("unchanged grant was rewritten")):
                self.publish()
            self.assertFalse(grant.guarded(self.path))
            with patch.object(grant, "LIMIT", 20), self.assertRaisesRegex(Invalid, "it must fit 20 bytes"):
                self.publish()
            self.assertEqual(self.path.read_text(), GRANT_TEXT)
        for users, options in ((None, []), (["maintainer"], ["--reapply"])):
            self.path.unlink(missing_ok=True)
            if users is None:
                self.path.write_text(GRANT_TEXT)
            self.stage_policy(users)
            with (patch.object(people.pwd, "getpwuid", side_effect=AssertionError("looked up a UID")),
                  patch.object(people.pwd, "getpwnam", side_effect=AssertionError("looked up a name"))):
                self.publish(*options)
            self.assertFalse(self.path.exists())
        self.assertEqual(grant.lock_health(self.path), "ready")
        for invalid in ({1700: "Bad Name"}, {2**32 - 1: "maintainer"}, {"1700": "maintainer"},
                        {uid: "a" * 32 for uid in range(1, 3000)}):
            with self.assertRaisesRegex(ValueError, "Malformed local request grant"):
                grant.encode(invalid)

    def test_guarded_grant_cannot_be_readmitted_by_reapply(self):
        self.path.write_text(GRANT_TEXT)
        grant.guard_path(self.path).touch()
        with passwd({"maintainer": 1700}):
            args = {"current": admission.retained_file(self.path), "accounts": people.Accounts()}
            users = frozenset({"maintainer"})
            self.assertEqual(admission.retained_requests(users, **args), {0: "root"})
            fresh = admission.fresh(users, args["accounts"])
            with admission.exclusive_lock(self.path):
                admission.replace(fresh, self.path)
            self.assertTrue(grant.guarded(self.path))
            admission.finish(self.path)
        self.assertFalse(grant.guarded(self.path))
        self.assertEqual(grant.effective(self.path), {0: "root", 1700: "maintainer"})

    def test_publication_requires_and_respects_the_rendered_uid_exclusions(self):
        cfg = {**enabled(requestUsers=["maintainer"]), "loopbackGateway": {"user": "gateway", "port": 1}}
        self.stage_policy(["maintainer"])
        with passwd({"maintainer": 1700, "gateway": 1800}):
            with self.assertRaisesRegex(Invalid, "Cannot read bounded JSON"):
                self.publish()
            self.assertFalse(self.path.exists())
        with passwd({"gateway": 1700}):
            admission.record_rendered_hosts(self.root, self.hosts(cfg))
        self.assertEqual(self.rendered.stat().st_mode & 0o777, 0o600)
        with passwd({"maintainer": 1700, "gateway": 1800}):
            with self.assertRaisesRegex(Invalid, "passwd binding changed"):
                self.publish()
            self.assertFalse(self.path.exists(), "checking only the later passwd snapshot would admit a service UID")

    def test_publication_refuses_passwd_drift_of_a_registered_firewall_service(self):
        cfg = enabled(requestUsers=["maintainer"])
        self.stage_policy(["maintainer"])
        identity = self.root / "identity"
        identity.mkdir()
        (identity / "ss-atlas").write_text("1800\n")
        with passwd({"ss-atlas": 1800}):
            hosts, _ = runtime.resolve_hosts(cfg, accounts=people.Accounts(), services={"ss-atlas": 1800})
            admission.record_rendered_hosts(self.root, hosts)
        rendered = read_staged_json(self.rendered, owner=os.getuid())
        self.assertEqual(rendered, {"registered": {"ss-atlas": 1800}, "fleet": {"ss-atlas": 1800},
                                    "proxies": {}, "overlays": {}, "gateway": {}})
        self.path.write_text(GRANT_TEXT)
        with passwd({"maintainer": 1700, "ss-atlas": 1801}), self.assertRaisesRegex(Invalid, "passwd binding changed"):
            self.publish()
        self.assertTrue(grant.guarded(self.path))
        self.assertEqual(grant.effective(self.path), {0: "root"})

    def test_publication_refuses_model_proxy_drift_without_a_quota_collector(self):
        cfg = enabled(requestUsers=["maintainer"])
        users = firewall_users(cfg, collector=False)
        self.assertNotIn(runtime.PROXY, firewall_names(users))
        self.stage_policy(["maintainer"])
        with passwd({runtime.PROXY: 1800}):
            hosts, _ = runtime.resolve_hosts(cfg, accounts=people.Accounts(), services={runtime.PROXY: 1800})
            admission.record_rendered_hosts(self.root, hosts)
        self.path.write_text(GRANT_TEXT)
        with passwd({runtime.PROXY: 1801, "maintainer": 1700}), self.assertRaisesRegex(Invalid, "passwd binding changed"):
            self.publish()
        self.assertTrue(grant.guarded(self.path))

    def test_publication_keeps_the_uid_reserved_after_its_account_is_deleted(self):
        cfg = enabled(requestUsers=["maintainer"])
        identity = self.root / "identity"
        identity.mkdir()
        (identity / "ss-retired").write_text("1800\n")
        with passwd({"ss-retired": 1800}):
            admission.record_rendered_hosts(self.root, self.hosts(cfg))
        self.stage_policy(["maintainer"])
        with passwd({"maintainer": 1700}):
            self.publish()
            admission.finish(self.path)
        self.assertEqual(grant.effective(self.path), {0: "root", 1700: "maintainer"})
        self.stage_policy(["maintainer", "recycled"])
        with passwd({"maintainer": 1700, "recycled": 1800}), self.assertRaisesRegex(Invalid, "service.*UIDs cannot be"):
            self.publish()
        self.assertEqual(grant.effective(self.path), {0: "root"})

    def test_registry_read_failure_during_provisioning_guards_a_preflighted_grant(self):
        identity = self.root / "identity"
        identity.mkdir()
        user, home = runtime.gateway_account()
        record = identity / user
        record.write_text("1800\n")
        self.path.write_text(GRANT_TEXT)
        with (patch.object(people.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=1800, pw_dir=str(home))),
              patch.object(runtime, "directory"), patch.object(runtime, "render_command", side_effect=lambda _: runtime.account(user, home)),
              patch.object(people, "registered_uid", side_effect=OSError(errno.EIO, "fixture registry read")),
              self.assertRaisesRegex(people.IdentityError, "fixture registry read")):
            runtime.main(["render", "--stage", str(self.root), "false"])
        self.assertEqual(grant.effective(self.path), {0: "root"})

    def test_only_model_proxy_service_names_must_be_canonical(self):
        self.stage_policy(["maintainer"])
        for group, input_ in (
            ("fleet", people.HostInputs((), (), None, {"alias": 1800})),
            ("overlays", people.HostInputs((), ("alias",), None)),
            ("gateway", people.HostInputs((), (), "alias")),
            ("proxies", people.HostInputs(("alias",), (), None)),
        ):
            with self.subTest(group=group):
                # First render while the configured name is canonical; resolve again with an alias to check parity.
                with passwd({"alias": 1800}):
                    hosts = people.resolve(input_, state=self.root, strict=True, accounts=people.Accounts())
                    self.assertEqual(dict(hosts.identities.passwd_bound()), {"alias": 1800})
                    admission.record_rendered_hosts(self.root, hosts)
                with passwd({"maintainer": 1700, "canonical": 1800, "alias": 1800}):
                    if group == "proxies":
                        with self.assertRaisesRegex(people.IdentityError, "own unprivileged UID"):
                            people.resolve(input_, state=self.root, strict=True, accounts=people.Accounts())
                        with self.assertRaisesRegex(Invalid, "canonical passwd binding changed"):
                            self.publish()
                    else:
                        people.resolve(input_, state=self.root, strict=True, accounts=people.Accounts())
                        self.publish()
                        admission.finish(self.path)
                        self.assertEqual(grant.effective(self.path), {0: "root", 1700: "maintainer"})

    def test_home_group_lookup_failure_guards_at_the_verb_without_relooking_up_the_uid(self):
        identity = self.root / "identity"
        identity.mkdir()
        user, home = runtime.gateway_account()
        (identity / user).write_text("1800\n")
        self.path.write_text(GRANT_TEXT)
        current = SimpleNamespace(pw_uid=1800, pw_dir=str(home))
        with (patch.object(people.pwd, "getpwnam", return_value=current) as lookup,
              patch.object(runtime.grp, "getgrnam", side_effect=KeyError("fixture group unavailable")) as group,
              patch.object(runtime, "directory") as directory,
              patch.object(runtime, "render_command", side_effect=lambda _: runtime.account(user, home)),
              self.assertRaisesRegex(people.IdentityError, "fixture group unavailable")):
            runtime.main(["render", "--stage", str(self.root), "false"])
        lookup.assert_called_once_with(user)
        group.assert_called_once_with(user)  # The account's named group, which its home shares through.
        self.assertNotIn(home, [call.args[0] for call in directory.call_args_list])
        self.assertEqual(grant.effective(self.path), {0: "root"})

    def test_failed_closure_reports_itself_without_masking_the_identity_error(self):
        self.path.write_text(GRANT_TEXT)
        with (patch.object(runtime, "render_command", side_effect=people.IdentityError("fixture identity failure")),
              patch.object(admission, "write_grant", side_effect=OSError("fixture unlink failure")),
              patch.object(admission, "raise_publication_guard", side_effect=OSError("fixture guard failure")),
              patch("sys.stderr") as stderr,
              self.assertRaisesRegex(people.IdentityError, "fixture identity failure")):
            runtime.main(["render", "--stage", str(self.root), "false"])
        self.assertIn("Could not close non-root Engineer admissions", stderr.write.call_args_list[0].args[0])

    def test_closure_can_delete_an_unreadable_grant_under_its_lock(self):
        self.path.write_text(GRANT_TEXT)
        with (patch.object(runtime, "render_command", side_effect=people.IdentityError("fixture identity failure")),
              patch.object(grant, "read_file", side_effect=grant.GrantUnreadable("fixture read failure")),
              patch.object(admission, "raise_publication_guard", side_effect=OSError("fixture guard failure")),
              self.assertRaisesRegex(people.IdentityError, "fixture identity failure")):
            runtime.main(["render", "--stage", str(self.root), "false"])
        self.assertFalse(self.path.exists())

    def test_prepare_rejects_an_oversize_staged_fleet_before_preflight(self):
        config, secrets = self.root / "config.json", self.root / "secrets.json"
        config.write_text(json.dumps({"fixture": "é" * 200_000}, ensure_ascii=False))
        config.chmod(0o600)
        write_json(secrets, {})
        with (patch.object(runtime, "validate", return_value={"irc": {"mode": "remote"}}),
              patch.object(runtime, "engineer_preflight") as preflight,
              patch.object(runtime, "resolve_hosts")):
            for verb in ("prepare", "plan"):
                with self.subTest(verb=verb), self.assertRaisesRegex(Invalid, "staged fleet.json exceeds 1048576 bytes"):
                    runtime.main([verb, "--stage", str(self.root), str(config), str(secrets), "false"])
        preflight.assert_not_called()
        self.assertFalse(self.inputs.exists())

    def test_external_prepare_leaves_admission_untouched_on_identity_failure(self):
        self.path.write_text(GRANT_TEXT)
        stage = str(self.root)
        args = ["prepare", "--stage", stage, "fleet.json", "secrets.json", "false"]
        with patch.object(runtime, "checked_install", side_effect=people.IdentityError("fixture identity")):
            with self.assertRaisesRegex(people.IdentityError, "fixture identity"):
                runtime.main([*args, "--read-only"])
            self.assertFalse(grant.guarded(self.path))
            self.assertFalse(grant.lock_path(self.path).exists())
            with self.assertRaisesRegex(people.IdentityError, "fixture identity"):
                runtime.main(args)
            self.assertTrue(grant.guarded(self.path))

    def test_deleted_grant_is_replaced_not_unreadable(self):
        self.path.write_text(GRANT_TEXT)
        lstat = Path.lstat

        def deleted(path):
            if path == self.path:
                path.unlink()
            return lstat(path)

        with patch.object(Path, "lstat", deleted):
            self.assertEqual(grant.effective(self.path), {})
        self.path.write_text(GRANT_TEXT)
        with self.assertRaisesRegex(OSError, "caller failure") as stopped, grant._read_file(self.path):
            raise OSError("caller failure")
        self.assertNotIsInstance(stopped.exception, grant.GrantUnreadable)

    def test_reinstall_restores_service_readability_without_changing_the_grant(self):
        self.stage_policy(["maintainer"])
        with passwd({"maintainer": 1700}):
            admission.record_rendered_hosts(self.root, self.hosts(enabled()))
            self.path.write_text(GRANT_TEXT)
            self.path.chmod(0o600)
            self.publish()
        self.assertTrue(grant.guarded(self.path))
        admission.finish(self.path)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o644)
        if os.getuid() == 0:
            self.root.chmod(0o755)
            service = people.pwd.getpwnam("nobody")
            result = subprocess.run(["cat", self.path], user=service.pw_uid, group=service.pw_gid,
                                    extra_groups=[], capture_output=True, check=True, timeout=5)
            self.assertEqual(result.stdout.decode(), GRANT_TEXT)
        self.assertEqual(grant.read_file(self.path), {0: "root", 1700: "maintainer"})

    def test_an_unreadable_existing_grant_stays_guarded_when_readability_returns(self):
        self.path.write_text(GRANT_TEXT)
        config = self.root / "config.json"
        write_json(config, {"engineer": {"enabled": True, "requestUsers": ["maintainer"]}})
        before = os.open

        def unreadable(path, *args, **kwargs):
            if path == self.path:
                raise OSError(errno.EIO, "fixture read failure")
            return before(path, *args, **kwargs)

        with patch.object(grant.os, "open", side_effect=unreadable):
            with self.assertRaises(grant.GrantUnreadable):
                admission.narrow_config(config, self.path)
        self.assertTrue(grant.guarded(self.path))
        self.assertEqual(grant.read_file(self.path), {0: "root", 1700: "maintainer"})
        self.assertEqual(grant.effective(self.path), {0: "root"})

    def test_unchanged_narrowing_keeps_the_grant_inode_and_tightens_the_legacy_lock_in_place(self):
        self.path.write_text(GRANT_TEXT)
        self.path.chmod(grant.MODE)
        lock = grant.lock_path(self.path)
        lock.touch()
        lock.chmod(0o644)
        before, lock_before = self.path.stat(), lock.stat()
        write_json(self.inputs, {"engineer": {"enabled": True, "requestUsers": ["maintainer"]}})
        self.assertEqual(admission.main(["narrow", str(self.inputs)]), 0)
        self.assertTrue(os.path.samestat(before, self.path.stat()))
        self.assertTrue(os.path.samestat(lock_before, lock.stat()))
        self.assertEqual(stat.S_IMODE(lock.stat().st_mode), 0o640)

    def test_listener_unit_uses_the_group_that_can_read_the_lock(self):
        unit = runtime.engineer_install.unit_files(self.root, self.root, self.root, owner=(990, 990),
                                                  memory_mib=4096, kernel="6.1")[runtime.engineer_model.ENGINEER_SERVICE]
        self.assertIn(f"Group={grant.LOCK_GROUP}", unit.splitlines())
        # A privileged test can also prove group-only access with a separate UID. In a user-run suite, check
        # the same group/mode contract and use the listener's actual read-only opener.
        gid = 1700 if os.geteuid() == 0 else os.getegid()
        with patch.object(grant, "engineer_gid", return_value=gid):
            with admission.exclusive_lock(self.path, listener=True):
                pass
            self.assertEqual(grant.lock_health(self.path), "ready")
        lock = grant.lock_path(self.path)
        self.assertEqual((lock.stat().st_gid, stat.S_IMODE(lock.stat().st_mode)), (gid, 0o640))
        if os.geteuid() == 0:
            self.root.chmod(0o711)
            subprocess.run([sys.executable, "-B", "-c", "import sys; open(sys.argv[1], 'rb').close()", lock],
                           user=1701, group=gid, extra_groups=[], check=True, timeout=5)

    def test_operator_proxy_overlap_is_rejected_before_render_can_write(self):
        cfg = enabled()
        cfg["operators"] = ["fixture-shared"]
        cfg["members"][0]["slack"] = {"participants": {"modelProxyUser": "fixture-shared"}}
        with (passwd({"fixture-shared": 1700}),
              patch.object(runtime.engineer_install, "verified_identity_or_revoke"), patch.object(runtime.engineer_install, "check_sudo"),
              patch.object(runtime, "provision_accounts") as provision, patch.object(runtime, "write") as write,
              self.assertRaisesRegex(Invalid, "cannot be operators")):
            runtime.render(cfg, {})
        provision.assert_not_called()
        write.assert_not_called()

    def test_interrupted_retained_check_guards_only_on_a_real_install(self):
        self.path.write_text(GRANT_TEXT)
        for lock in (False, True):
            with self.assertRaises(SystemExit) as stopped:
                with admission.pinned(self.path, lock=lock):
                    raise SystemExit(7)
            self.assertEqual(stopped.exception.code, 7)
            self.assertEqual(grant.guarded(self.path), lock)

    def test_an_unreadable_passwd_is_not_a_verified_mismatch(self):
        self.path.write_text(GRANT_TEXT)
        with patch.object(people.pwd, "getpwuid", side_effect=OSError("passwd unavailable")):
            with self.assertRaisesRegex(OSError, "passwd unavailable"), admission.pinned(self.path) as pinned:
                pinned.close_stale(people.ServiceIdentities({}, {}, {}, {}, {}))
        self.assertEqual(grant.effective(self.path), {0: "root"})

    def test_bad_dashboard_operator_does_not_guard_a_verified_requester(self):
        cfg = {**enabled(requestUsers=["maintainer"]), "operators": ["departed"]}
        self.path.write_text(GRANT_TEXT)
        with passwd({"maintainer": 1700}):
            with self.assertRaisesRegex(Invalid, "operatorUsers.*Linux account"):
                runtime.resolve_hosts(cfg, accounts=people.Accounts())
            self.assertFalse(grant.guarded(self.path))
            self.assertEqual(grant.effective(self.path), {0: "root", 1700: "maintainer"})

    def test_the_retained_grant_is_checked_before_dashboard_operators(self):
        cfg = {**enabled(requestUsers=["maintainer"]), "operators": ["departed"]}
        self.path.write_text(GRANT_TEXT)
        for web, closed in ((1800, False), (1700, True)):
            with (self.subTest(overlap=closed), passwd({"maintainer": 1700, "ss-fleet-web": web}),
                  self.assertRaisesRegex(Invalid, "service and model proxy UIDs" if closed else "operatorUsers")):
                accounts = people.Accounts()
                runtime.resolve_hosts(cfg, accounts=accounts, services={"ss-fleet-web": web}, admit=lambda hosts:
                                      admission.check_retained(self.path, hosts, accounts=accounts))
            with self.subTest(overlap=closed):
                self.assertEqual(grant.guarded(self.path), closed)
                self.assertEqual(grant.effective(self.path), {0: "root"} if closed else {0: "root", 1700: "maintainer"})

    def test_only_prepare_can_take_the_reapply_option(self):
        with self.assertRaisesRegex(Invalid, "only for a real upgrade"):
            runtime.prepare_flags("plan", ["--reapply", "--no-systemd"])
        tail = ["fleet.json", "--no-systemd"]
        self.assertEqual(runtime.prepare_flags("plan", tail), (False, False, ["fleet.json"]))
        self.assertEqual(tail, ["fleet.json", "--no-systemd"])
        self.assertEqual(runtime.prepare_flags("prepare", ["--reapply"]), (True, True, []))

    def test_reader_cannot_admit_from_a_provisional_inode_after_another_install(self):
        self.path.write_text(GRANT_TEXT)
        marker = grant.guard_path(self.path)
        marker.touch()

        def finish_later_install(path):
            durable_file.write_durable(path, grant.encode({0: "root"}), 0o644)
            marker.unlink()
            return False

        with patch.object(grant, "guarded", side_effect=finish_later_install):
            self.assertEqual(grant.effective(self.path), {})


class PayloadValueTests(unittest.TestCase):
    """install.sh reads the guard suffix once, at its top level, and the staged input budget under the installer lock
    (staged_input_limit), with the patterns that engineer_grant and agent_files apply when they load them."""

    def test_the_shell_and_python_accept_the_same_payload_values(self):
        installer = (LIB.parent / "install.sh").read_text()
        block = re.search(r"(?ms)^# Shared with lib/engineer_grant.py.*?^request_guard=.*?$", installer).group(0)
        script = ('here=$1 request_grant=/grant\n' + block + "\n" + shell_lifecycle("staged_input_limit")
                  + '\nstaged_input_bytes=$(staged_input_limit) || '
                  + '{ echo "The installer payload is incomplete" >&2; exit 1; }'
                  + '\nprintf "%s %s\\n" "$request_guard" "$staged_input_bytes"\n')
        with tempfile.TemporaryDirectory() as folder:
            lib = Path(folder) / "lib"
            lib.mkdir()
            for name in ("engineer-admission.guard", "staged-input.bytes"):
                shutil.copyfile(LIB / name, lib / name)
            run = ["bash", "-euc", script, "fixture", folder]
            accepted = subprocess.run(run, capture_output=True, text=True, timeout=5)
            self.assertEqual(accepted.stdout, f"/grant{grant.GUARD_SUFFIX} {MAX_BYTES}\n", accepted.stderr)
            for name, text, error, load in (
                    ("engineer-admission.guard", ".Publishing\n", grant.GuardSuffixInvalid, grant.guard_suffix),
                    ("engineer-admission.guard", ".publishing", grant.GuardSuffixInvalid, grant.guard_suffix),
                    ("staged-input.bytes", "01048576\n", InputBudgetInvalid, input_budget)):
                with self.subTest(name=name, text=text):
                    (lib / name).write_text(text)
                    refused = subprocess.run(run, capture_output=True, text=True, timeout=5)
                    self.assertEqual(refused.returncode, 1)
                    self.assertIn("installer payload is incomplete", refused.stderr)
                    with self.assertRaises(error):
                        load(lib / name)
                    shutil.copyfile(LIB / name, lib / name)


class LifecycleTests(unittest.TestCase):
    def test_shell_snapshot_has_the_same_exact_byte_budget_as_the_staged_reader(self):
        lifecycle = shell_lifecycle("snapshot_config") + '\nsnapshot_config "$1" "$2"\n'
        with tempfile.TemporaryDirectory() as folder:
            source, staged = Path(folder) / "source", Path(folder) / "snapshot"
            for size, accepted in ((MAX_BYTES, True), (MAX_BYTES + 1, False)):
                with self.subTest(size=size):
                    source.write_bytes(b" " * (size - 2) + b"{}")
                    result = subprocess.run(["bash", "-euc", "umask 077\n" + lifecycle, "fixture", source, staged],
                                            capture_output=True, timeout=5)
                    self.assertEqual(result.returncode == 0, accepted, result.stderr)
                    self.assertLessEqual(staged.stat().st_size, MAX_BYTES)
                    if accepted:
                        self.assertEqual(read_staged_json(staged, owner=os.getuid()), {})

    def test_repair_missing_python_guards_existing_requests_before_bootstrapping(self):
        script = """
request_grant=$1/requests etc=$1 here=$1 config=$1/fleet.json installed=false
command() { [[ $* == '-v python3' ]] && "$installed"; }
bootstrap_python() { [[ -f $request_guard ]] || exit 9; installed=true; }
python3() { "$installed" && [[ $3 == narrow && $4 == "$config" ]] && echo narrowed; }
die() { exit 8; }
""" + shell_lifecycle("request_files_present", "revoke_request_grant", "prepare_request_grant") + "\nprepare_request_grant\n"
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "requests").write_text(GRANT_TEXT)
            result = subprocess.run(["bash", "-euc", script, "fixture", folder], capture_output=True, timeout=5)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, b"narrowed\n")

    def test_shell_before_python_distinguishes_denied_lookup_from_absence(self):
        lifecycle = shell_lifecycle("request_files_present", "revoke_request_grant", "prepare_request_grant")
        script = '''
etc=$1 request_grant=$1/engineer-requests.json here=${1%/*}
command() { if [[ $* == '-v python3' ]]; then return 1; fi; builtin command "$@"; }
die() { printf '%s\\n' "$1" >&2; exit 9; }
''' + lifecycle + '\nprepare_request_grant\n'
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            etc = root / "subspace-fleet"
            args = ["bash", "-euc", script, "fixture", str(etc)]
            identity = {"user": "nobody", "group": "nogroup", "extra_groups": []} if os.getuid() == 0 else {}
            root.chmod(0o755)
            (root / "lib").mkdir(mode=0o755)
            self.assertEqual(subprocess.run(args, capture_output=True, timeout=5, **identity).returncode, 0)
            etc.mkdir()
            (etc / grant.FILENAME).write_text(GRANT_TEXT)
            etc.chmod(0)
            try:
                result = subprocess.run(args, capture_output=True, timeout=5, **identity)
                self.assertEqual(result.returncode, 9, result.stderr)
                self.assertIn(b"Could not durably raise the Engineer admission guard", result.stderr)
                self.assertIn(b"Could not durably revoke", result.stderr)
            finally:
                etc.chmod(0o700)
            self.assertEqual((etc / grant.FILENAME).read_text(), GRANT_TEXT)

    def test_snapshot_and_real_grant_commands_across_install_failures_and_reapply(self):
        lifecycle = shell_lifecycle("clean_scratch", "request_files_present", "revoke_request_grant",
                                    "prepare_request_grant", "finalise_install", "staged_input_limit", "snapshot_config")
        stage_config = shell_lifecycle("snapshot_inputs") + """
dry_run=false action=install
snapshot_inputs
prepare_request_grant || exit
"""
        for failure, reapply in (("bootstrap", False), ("check", False), ("activation", False),
                                 ("reader", False), ("malformed", False), ("oversize", False),
                                 ("commission", False), ("grant", False), ("none", False), ("none", True),
                                 ("sync", False), ("cleanup", False), ("off", False), ("guard", False),
                                 ("retained-render", False), ("retained-final", False), ("scratch-cleanup", False),
                                 ("unreadable-prepare", False), ("unreadable-registered", False), ("stale-operator", False),
                                 ("stale-retained", True), ("stale-retained", False), ("snapshot", False), ("missing-explicit", False),
                                 ("missing-default", False), ("engineer-registration-prepare", False),
                                 ("engineer-registration-render", False), ("budget-missing", False),
                                 ("budget-malformed", False)):
            with self.subTest(failure=failure, reapply=reapply), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                app, checkout = root / "app", root / "checkout"
                for directory in (app, checkout):
                    (directory / "lib").mkdir(parents=True)
                if failure != "reader":
                    shutil.copyfile(LIB / "engineer_admission.py", checkout / "lib/engineer_admission.py")
                if failure == "budget-malformed":
                    (checkout / "lib/staged-input.bytes").write_text("1 MiB\n")
                elif failure != "budget-missing":  # An incomplete payload: the budget's file is not there.
                    shutil.copyfile(LIB / "staged-input.bytes", checkout / "lib/staged-input.bytes")
                shutil.copyfile(LIB / "engineer_admission.py", app / "lib/engineer_admission.py")
                etc = root / "etc"
                etc.mkdir()
                (root / "identity").mkdir()
                source = root / "source.json"
                config = {**example_config(), "repositories": [], "usageGuard": {"enabled": False}, "screenshots": False,
                          "operatorUsers": ["viewer"],
                          "engineer": {"enabled": True, "account": "example-engineer", "requestUsers": ["kept", "added"]}}
                if failure == "off":
                    config["engineer"] = {"enabled": False}
                write_json(source, config)
                if failure == "malformed":
                    source.write_text("[" * 5000)
                if failure == "oversize":
                    with source.open("wb") as stream:
                        stream.truncate(MAX_BYTES + 1)
                write_json(root / "edited.json", {**config, "engineer": {**config["engineer"], "requestUsers": ["removed"]}})
                write_json(etc / "fleet.json", config)
                write_json(etc / "secrets.json", officer_secrets())
                supplied = root / "supplied/fleet-engineer"
                supplied.mkdir(mode=0o700, parents=True)
                password = supplied / "irc-password"
                password.write_text("fixture-engineer-password\n")
                password.chmod(0o600)
                path = etc / grant.FILENAME
                if failure != "off":
                    path.write_text(grant.encode({0: "root", 1700: "kept", 1703: "removed"}))
                (root / "pending").touch()
                (root / "pending-fleet-checkouts").touch()
                helper = root / "fixture.py"
                helper.write_text(f'''import os
import runpy
import sys
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import Mock, patch
sys.path[:0] = [{str(LIB)!r}, {str(Path(__file__).parent)!r}]
import durable_file
import engineer_admission as admission
import engineer_grant as grant
import engineer_requests as listener
etc, root, failure = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
script, command, *args = sys.argv[4:]
grant.engineer_gid = os.getgid
if command in ("narrow", "drain"):
    grant.PATH, grant.OWNER = etc / grant.FILENAME, os.getuid()
    sys.argv = [script, command, *args]
    runpy.run_path(script, run_name="__main__")
    raise SystemExit(0)
import runtime
from fixture import passwd
runtime.people.REGISTRY_OWNER = os.getuid()
accounts = {{"kept": 1700, "removed": 1703}}
if failure.startswith("engineer-registration-"):
    accounts[runtime.engineer_model.ENGINEER_USER] = 1705
if command == "prepare" and failure != "stale-operator":
    accounts["viewer"] = 1704
if "--reapply" not in args:
    accounts["added"] = 1702
if command == "publish" and failure == "stale-retained":
    accounts["kept"] = 1706
real_sync, real_write = durable_file.sync_directory, durable_file.write_durable
expanded = {{0: "root", 1700: "kept", 1702: "added"}}
def assert_not_admitted():
    assert grant.guarded(grant.PATH)
    assert grant.effective(grant.PATH) == {{0: "root"}}
    for uid in (1700, 1702):
        connection, journal = Mock(), Mock()
        assert not listener.handle(connection, journal, grant.PATH, credentials=lambda _: uid)
        connection.recv.assert_not_called()
        assert connection.sendall.call_args.args[0] == b'{{"reply": "not-authorised"}}\\n'
        journal.enqueue_request.assert_not_called()
def fail_sync(path):
    if path == etc and grant.guarded(grant.PATH):
        assert_not_admitted()
        if grant.decode(grant.PATH.read_text()) == expanded:
            raise OSError("fixture directory sync failed after replacement")
    real_sync(path)
def fail_guard(path, *args, **kwargs):
    if path == grant.guard_path(grant.PATH):
        raise OSError("fixture guard could not be written")
    return real_write(path, *args, **kwargs)
preflight = nullcontext() if failure == "engineer-registration-prepare" else patch.object(runtime, "engineer_preflight")
with (patch.multiple(runtime, ETC=etc, STATE=root, APP=root, SESSIONS=root / "sessions"),
      patch.multiple(grant, PATH=etc / grant.FILENAME, OWNER=os.getuid()),
      passwd(accounts), preflight, patch.object(runtime.engineer_install, "revoke_sudo")):
    with patch.object(runtime, "stargate_features"), patch.object(runtime, "require_stargate_capabilities"), \
            patch.object(runtime.stargate_source_tools, "stage_pin"), \
            patch.object(runtime.stargate_source_tools, "acquire_bun"), patch.object(runtime, "prepare_stargate_install"), \
            patch.object(durable_file, "sync_directory", fail_sync if failure == "sync" else real_sync), \
            patch.object(durable_file, "write_durable", fail_guard if failure in {{"off", "guard"}} else real_write):
        try:
            if command in ("publish", "finish"):
                sys.exit(admission.main([command, *args], state=root))
            if command == "rendered-hosts":
                if failure == "engineer-registration-render":
                    def render_fixture(_):
                        runtime.render(runtime.checked_config(etc), {{}})
                else:
                    def render_fixture(_):
                        hosts, _ = runtime.resolve_hosts({{"members": [], "sites": [], "loopbackGateway": None, "operators": []}},
                                                         accounts=runtime.people.Accounts())
                        admission.record_rendered_hosts(Path(args[0]), hosts)
                with patch.object(runtime, "render_command", render_fixture):
                    runtime.main(["render", "--stage", args[0], "false"])
            else:
                runtime.main([command, *args])
        except runtime.Invalid as error:
            if failure.startswith("engineer-registration-"):
                assert_not_admitted()
            sys.exit(str(error))
''')
                shell = f'''
state=$2 failure=$3 here=$state/checkout app=$state/app etc=$state/etc impeccable_stage=
request_grant=$etc/engineer-requests.json
export TMPDIR=$state
umask 077
python3() {{
    [[ $1 != -B ]] || shift
    # Let the real Python interpreter return 2 for an absent reader, as it does on the host.
    if [[ $1 == */engineer_admission.py && ! -f $1 ]]; then "$PYTHON" "$@"; return; fi
    "$PYTHON" "$state/fixture.py" "$etc" "$state" "$failure" "$@"
}}
die() {{ exit 9; }}
sync() {{
    if [[ $failure == cleanup && $* == "-- $state" ]]; then
        [[ -f $request_grant.publishing ]] || die 'durable cleanup was not guarded'
        return 1
    fi
    command sync "$@"
}}
rm() {{
    if [[ $failure == scratch-cleanup && $1 == -rf && ${{*: -1}} == "$scratch" ]]; then
        [[ -f $request_grant.publishing ]] || die 'scratch cleanup was not guarded'
        return 1
    fi
    command rm "$@"
}}
perl() {{
    if [[ $failure == snapshot && $1 == -MFcntl=* ]]; then rm -- "$config"; mkfifo -- "$config"; fi
    command perl "$@"
}}
{lifecycle}
exec 9>"$state/install.lock"
flock 9
config=$state/source.json
if [[ $failure == missing-default ]]; then config=$etc/fleet.json; fi
if [[ $failure == missing-* ]]; then rm -- "$config"; fi
{stage_config}
cp "$state/edited.json" "$state/source.json"
[[ $failure != bootstrap ]] || exit 6
options=()
if {str(reapply).lower()}; then options+=(--reapply); fi
if [[ $failure == unreadable-prepare ]]; then mkfifo "$state/identity/fixture-service"; fi
if [[ $failure == engineer-registration-prepare ]]; then mkdir "$state/identity/ss-fleet-engineer"; fi
python3 "$here/lib/runtime.py" prepare --stage "$scratch" --secrets-dir "$state/supplied" \
    "$config" "$etc/secrets.json" false "${{options[@]}}"
install -m 0600 "$scratch/fleet.json" "$etc/fleet.json"
install -m 0600 "$scratch/secrets.json" "$etc/secrets.json"
[[ $failure != check ]] || exit 7
if [[ $failure == retained-render ]]; then echo 1700 > "$state/identity/fixture-service"; fi
if [[ $failure == unreadable-registered ]]; then echo invalid > "$state/identity/fixture-service"; fi
if [[ $failure == engineer-registration-render ]]; then mkdir "$state/identity/ss-fleet-engineer"; fi
python3 "$app/lib/runtime.py" rendered-hosts "$scratch"
[[ $failure != activation ]] || exit 8
[[ $failure != commission ]] || exit 9
# An installed-file edit after commissioning must not choose the grant or its secrets input.
cp "$state/edited.json" "$etc/fleet.json"
printf 'not JSON' > "$etc/secrets.json"
if [[ $failure == grant ]]; then printf '%s\\n' 1702 > "$state/identity/fixture-service"; fi
if [[ $failure == retained-final ]]; then echo 1700 > "$state/identity/fixture-service"; fi
finalise_install "$scratch" "${{options[@]}}"
'''
                result = subprocess.run(["bash", "-euc", shell, "fixture", LIB, root, failure],
                                        env={**os.environ, "PYTHON": sys.executable}, capture_output=True, timeout=15)
                self.assertEqual(result.returncode == 0, failure in {"none", "off", "stale-retained"}, result.stderr)
                if failure == "reader":
                    self.assertEqual(result.returncode, 2, result.stderr)
                    self.assertIn(b"can't open file", result.stderr)
                if failure == "malformed":
                    self.assertEqual(result.returncode, admission.INVALID_POLICY, result.stderr)
                if failure == "snapshot":
                    self.assertTrue(source.is_fifo(), "the regular input was swapped just before opening it")
                if failure.startswith("budget-"):
                    self.assertEqual(result.returncode, 9, "die() after revoking, before the snapshot")
                if failure == "retained-render":
                    self.assertIn(b"Fleet service and model proxy UIDs cannot be", result.stderr)
                if failure in {"grant", "retained-final"}:
                    self.assertIn(b"identity registry changed after render", result.stderr)
                if failure == "sync":
                    self.assertIn(b"non-root admissions remain closed", result.stderr)
                if failure == "stale-operator":
                    self.assertIn(b"operatorUsers entry must name an existing Linux account", result.stderr)
                expected = {0: "root", 1700: "kept"}
                guarded = {"sync", "cleanup", "grant", "retained-render", "retained-final", "scratch-cleanup",
                           "reader", "snapshot", "oversize", "missing-explicit", "missing-default",
                           "unreadable-prepare", "unreadable-registered", "engineer-registration-prepare",
                           "engineer-registration-render", "budget-missing", "budget-malformed"}
                if failure in guarded | {"malformed"}:
                    expected = {0: "root"}
                if failure in {"off", "guard"}:
                    expected = None
                if failure == "none" and not reapply:
                    expected[1702] = "added"
                if failure == "stale-retained":
                    expected = {0: "root"} if reapply else {0: "root", 1706: "kept", 1702: "added"}
                with patch.object(grant, "OWNER", os.getuid()):
                    self.assertEqual(grant.effective(path), expected, result.stderr)
                self.assertEqual(grant.guarded(path), failure in guarded)
                finalised = failure in {"none", "off", "guard", "grant", "sync", "cleanup", "retained-render", "retained-final", "stale-retained",
                                        "scratch-cleanup"}
                self.assertEqual((root / "pending").exists(), not finalised)
                self.assertEqual((root / "pending-fleet-checkouts").exists(), not finalised)
                if failure.startswith("unreadable-"):
                    self.assertIn(b"identity registry is unreadable", result.stderr)
                if failure.startswith("engineer-registration-"):
                    self.assertIn(b"Linux user ss-fleet-engineer has an unprotected registration", result.stderr)
                if failure == "off":
                    self.assertFalse(grant.lock_path(path).exists(), "an Engineer-off fleet never touches admission")


if __name__ == "__main__":
    unittest.main()
