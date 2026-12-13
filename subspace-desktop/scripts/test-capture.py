"""Unit fixtures for scripts/capture.py: the option rules, each backend's
folders, environment and launch with the OS injected, the fixture server
arguments and TSX package headers. scripts/test-capture.sh runs the whole
script against stub launchers. Run with `python3 -I`."""

import contextlib
import importlib.util
import io
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path, PurePosixPath

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parent
spec = importlib.util.spec_from_file_location("capture", SCRIPTS / "capture.py")
capture = importlib.util.module_from_spec(spec)
sys.modules["capture"] = capture
spec.loader.exec_module(capture)

Settings = capture.Settings
CaptureError = capture.CaptureError


def settings(**values):
    return Settings({f"CAPTURE_{name}": value for name, value in values.items()})


class OptionRules(unittest.TestCase):
    def refusal(self, **values):
        with self.assertRaises(CaptureError) as caught:
            capture.validate(settings(**values))
        self.assertEqual(caught.exception.status, 2)
        return str(caught.exception)

    def test_no_options_pass(self):
        capture.validate(Settings({}))

    def test_unset_and_empty_are_the_same(self):
        self.assertFalse(settings(NO_GH="").on("CAPTURE_NO_GH"))
        self.assertEqual(settings(FLEET_TOKEN="").get("CAPTURE_FLEET_TOKEN"), "saved")
        self.assertEqual(Settings({}).get("CAPTURE_FLEET_TOKEN"), "saved")

    def test_upload_scenario_takes_only_its_values(self):
        for value in ("unknown", "absent", ""):
            capture.validate(settings(UPLOAD_SCENARIO=value))
        self.assertEqual(self.refusal(UPLOAD_SCENARIO="other"), "CAPTURE_UPLOAD_SCENARIO must be unknown or absent")

    def test_fleet_token_takes_only_its_values(self):
        for value in ("saved", "none", "moved"):
            capture.validate(settings(FLEET_TOKEN=value))
        self.assertEqual(self.refusal(FLEET_TOKEN="other"), "CAPTURE_FLEET_TOKEN must be saved, none or moved")

    def test_first_run_refuses_each_option_that_writes_a_file(self):
        for name in ("THEME", "STATE", "CONFIG", "IRC_CONFIG", "FLEET_API"):
            message = self.refusal(FIRST_RUN="1", **{name: "x"})
            self.assertEqual(message, "CAPTURE_FIRST_RUN starts with no state or config file, "
                             f"so it cannot take CAPTURE_{name}")
        capture.validate(settings(FIRST_RUN="1", NO_GH="1", FEATURES="space-lab"))

    def test_refused_diff_pages_need_the_fleet_api(self):
        self.assertEqual(self.refusal(FLEET_REFUSE_DIFF_PAGES="1"),
                         "CAPTURE_FLEET_REFUSE_DIFF_PAGES requires CAPTURE_FLEET_API=1.")
        capture.validate(settings(FLEET_REFUSE_DIFF_PAGES="1", FLEET_API="1"))

    def test_unchecked_choices_are_left_to_the_fixture_servers(self):
        capture.validate(settings(DECISION_SCENARIO="unheard-of", CREW_DETAIL_MODE="unheard-of"))

    def test_the_help_lists_every_option(self):
        text = capture.help_text()
        self.assertTrue(text.startswith(capture.USAGE))
        for option in capture.OPTIONS:
            self.assertIn(f"  {option.name}={option.value}\n", text)

    def test_options_are_unique_and_named_for_capture(self):
        names = [option.name for option in capture.OPTIONS]
        self.assertEqual(len(names), len(set(names)))
        for name in names:
            self.assertRegex(name, r"^CAPTURE_[A-Z_]+$")

    def test_every_option_is_read(self):
        source = (SCRIPTS / "capture.py").read_text()
        api = (SCRIPTS / "subspace_api_test_server.py").read_text()
        for option in capture.OPTIONS:
            uses = source.count(f'"{option.name}"')
            # The Subspace API fixture reads CAPTURE_RELATIONS_UNAVAILABLE itself.
            if option.name == "CAPTURE_RELATIONS_UNAVAILABLE":
                self.assertIn(f"'{option.name}'", api)
            else:
                self.assertGreater(uses, 1, f"{option.name} is in the table but capture never reads it")


class Docs(unittest.TestCase):
    """docs/capture.md lists the options capture takes, and only those."""

    def setUp(self):
        self.text = (ROOT / "docs/capture.md").read_text()

    def test_the_option_reference_matches_the_table(self):
        section = self.text.split("\n## Option reference\n", 1)[1].split("\n## ", 1)[0]
        listed = re.findall(r"^- `(CAPTURE_[A-Z_]+)=", section, re.MULTILINE)
        self.assertEqual(listed, [option.name for option in capture.OPTIONS])

    def test_the_guide_names_no_unknown_option(self):
        named = set(re.findall(r"\bCAPTURE_[A-Z_]+[A-Z]", self.text))
        self.assertEqual(named - set(capture.OPTIONS_BY_NAME), set())


class Prerequisites(unittest.TestCase):
    def test_package_manager_follows_os_release(self):
        self.assertEqual(capture.package_manager('ID=ubuntu\nID_LIKE=debian\n'), "apt-get")
        self.assertEqual(capture.package_manager('ID=fedora\n'), "dnf")
        self.assertEqual(capture.package_manager('ID="rocky"\nID_LIKE="rhel centos fedora"\n'), "dnf")
        self.assertEqual(capture.package_manager(""), "apt-get")

    def test_each_missing_linux_tool_names_its_install_command(self):
        expected = {"dbus-run-session": "dbus-daemon", "dbus-daemon": "dbus-daemon", "xvfb-run": "xvfb",
                    "Xvfb": "xvfb", "xauth": "xauth"}
        backend = capture.LinuxBackend(os_release="ID=ubuntu\n")
        for missing, package in expected.items():
            with self.assertRaises(CaptureError) as caught:
                backend.prerequisites(lambda tool, missing=missing: None if tool == missing else f"/usr/bin/{tool}")
            self.assertEqual(caught.exception.status, 2)
            self.assertEqual(str(caught.exception),
                             f"Linux capture needs {missing}. Install it with: sudo apt-get install {package}")
        backend.prerequisites(lambda tool: f"/usr/bin/{tool}")

    def test_fedora_gets_its_own_packages(self):
        backend = capture.LinuxBackend(os_release="ID=fedora\n")
        with self.assertRaises(CaptureError) as caught:
            backend.prerequisites(lambda tool: None if tool == "Xvfb" else tool)
        self.assertIn("sudo dnf install xorg-x11-server-Xvfb", str(caught.exception))

    def test_a_missing_vulkan_driver_warns_with_its_install_command(self):
        self.assertEqual(capture.LinuxBackend(os_release="", vulkan=lambda: True).warnings(), [])
        warnings = capture.LinuxBackend(os_release="", vulkan=lambda: False).warnings()
        self.assertEqual(len(warnings), 1)
        self.assertIn("Install one with: sudo apt-get install mesa-vulkan-drivers", warnings[0])

    def test_a_vulkan_driver_is_a_json_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertFalse(capture.has_vulkan_driver([directory, os.path.join(directory, "missing")]))
            Path(directory, "README").write_text("")
            self.assertFalse(capture.has_vulkan_driver([directory]))
            Path(directory, "lvp_icd.aarch64.json").write_text("{}")
            self.assertTrue(capture.has_vulkan_driver([directory]))

    def test_macos_needs_nothing_more(self):
        capture.MacBackend().prerequisites(lambda tool: None)
        self.assertEqual(capture.MacBackend().warnings(), [])

    def test_only_macos_and_linux_are_supported(self):
        self.assertIsInstance(capture.select_backend("Darwin"), capture.MacBackend)
        self.assertIsInstance(capture.select_backend("Linux"), capture.LinuxBackend)
        for platform in ("Windows_NT", "MINGW64_NT-10.0", "FreeBSD"):
            with self.assertRaises(CaptureError) as caught:
                capture.select_backend(platform)
            self.assertEqual(caught.exception.status, 2)
            self.assertEqual(str(caught.exception), f"capture supports macOS and Linux, not {platform}")


class ServerArguments(unittest.TestCase):
    BASE = ["--port", "0", "--access-jwt", "fixture-access"]

    def test_each_option_reaches_the_subspace_api_fixture(self):
        cases = {
            "NO_UPDATES_STREAM": ("1", ["--no-updates-stream"]),
            "NO_EVIDENCE": ("1", ["--no-evidence"]),
            "CHANGE_AFTER": ("3", ["--change-after", "3"]),
            "DECISION_SCENARIO": ("paging", ["--decision-scenario", "paging"]),
            "IRC_CREDENTIAL": ("1", ["--irc-credential"]),
            "HEADSCALE_SETTINGS": ("1", ["--headscale-settings"]),
            "PHONE_PAIRING": ("showing", ["--headscale-settings", "--phone-pairing", "showing"]),
            "FLEET_CHECKOUT": ("1", ["--fleet-checkout"]),
            "MEMBER_MANAGEMENT": ("1", ["--member-management"]),
            "INITIATIVE_SETTINGS": ("1", ["--initiative-settings"]),
            "NO_MEMBERSHIPS": ("1", ["--no-memberships"]),
            "DIRECT_PROJECT_ROLE": ("viewer", ["--direct-project-role", "viewer"]),
            "INITIATIVES_DELAY": ("2", ["--initiatives-delay", "2"]),
            "FLEET": ("1", ["--fleet"]),
            "SHARED_FLEETS": ("1", ["--shared-fleets"]),
            "SECONDARY_FLEET_IRC_PORT": ("16668", ["--secondary-fleet-irc-port", "16668"]),
            "MANAGED_IRC": ("credential-error", ["--managed-irc", "credential-error", "--fleet", "--irc-credential"]),
        }
        self.assertEqual(capture.subspace_api_args(Settings({}), ""), self.BASE)
        for name, (value, expected) in cases.items():
            self.assertEqual(capture.subspace_api_args(settings(**{name: value}), ""), self.BASE + expected, name)

    def test_arguments_keep_their_order(self):
        args = capture.subspace_api_args(settings(MANAGED_IRC="1", NO_EVIDENCE="1", FLEET="1"), "40000")
        self.assertEqual(args, self.BASE + ["--no-evidence", "--fleet", "--managed-irc", "1", "--fleet",
                                            "--irc-credential", "--fleet-irc-port", "40000"])

    def test_each_option_reaches_the_fleet_api_fixture(self):
        base = ["--port", "0", "--token", "fixture-fleet", "--log-requests"]
        self.assertEqual(capture.fleet_api_args(Settings({})), base)
        self.assertEqual(capture.fleet_api_args(settings(FLEET_TICK="0")), base + ["--tick", "0"])
        self.assertEqual(capture.fleet_api_args(settings(FLEET_STALE="1")), base + ["--stale-overview"])
        self.assertEqual(capture.fleet_api_args(settings(CREW_DETAIL_MODE="over-cap")),
                         base + ["--crew-detail-mode", "over-cap"])
        self.assertEqual(capture.fleet_api_args(settings(FLEET_REFUSE_DIFF_PAGES="1", FLEET_TICK="5")),
                         base + ["--tick", "5", "--tick", "0", "--refuse-diff-pages"])


class SettingsFiles(unittest.TestCase):
    FLEET = "http://127.0.0.1:4000"

    def test_defaults(self):
        files = capture.settings_files(Settings({}), "", "Linux")
        self.assertEqual(files, {"state.json": {}, "config.json": {"repos": ["acme/web", "acme/api",
                                                                             "acme/design-system"]}})

    def test_theme_state_and_config_merge(self):
        files = capture.settings_files(settings(THEME="One Dark", STATE='{"app.dashboard":"issues"}',
                                                CONFIG='{"boards":{"actions":true},"repos":["acme/web"]}'),
                                       "", "Darwin")
        self.assertEqual(files["state.json"], {"appearance.theme": "One Dark", "app.dashboard": "issues"})
        self.assertEqual(files["config.json"], {"repos": ["acme/web"], "boards": {"actions": True}})

    def test_only_macos_points_fleet_console_at_the_fleet_api(self):
        mac = capture.settings_files(Settings({}), self.FLEET, "Darwin")["config.json"]["webBoards"]
        self.assertEqual(mac, {"fleet-console": {"settings": {"endpoint": self.FLEET},
                                                 "secrets": {"token": "fixture-fleet"}}})
        self.assertNotIn("webBoards", capture.settings_files(Settings({}), self.FLEET, "Linux")["config.json"])

    def test_web_spaces_join_fleet_console_and_can_replace_it(self):
        config = capture.settings_files(settings(CONFIG='{"webBoards":{"notes":{"path":"/apps/notes"},'
                                                        '"fleet-console":{"path":"/fc"}}}'),
                                        self.FLEET, "Darwin")["config.json"]
        self.assertEqual(config["webBoards"], {"fleet-console": {"path": "/fc"}, "notes": {"path": "/apps/notes"}})

    def test_fleet_tokens(self):
        def token(value):
            files = capture.settings_files(settings(FLEET_TOKEN=value), self.FLEET, "Linux")
            saved = files.get("fleet-api-tokens.json")
            return saved and json.loads(saved["fleet-api:aurora"])

        self.assertEqual(token(""), {"v": 1, "endpoint": self.FLEET, "token": "fixture-fleet"})
        self.assertEqual(token("moved"), {"v": 1, "endpoint": "https://aurora-old.example.test",
                                          "token": "fixture-fleet-moved"})
        self.assertIsNone(token("none"))
        self.assertNotIn("fleet-api-tokens.json", capture.settings_files(Settings({}), "", "Linux"))


class AppEnvironment(unittest.TestCase):
    HOME, FIXTURE, OUT = PurePosixPath("/f/home"), PurePosixPath("/f"), PurePosixPath("/out")

    def env(self, **values):
        return capture.app_environment(settings(**values), self.HOME, self.FIXTURE, self.OUT, "shot:main",
                                       "http://127.0.0.1:1", "http://127.0.0.1:2", PurePosixPath("/f/config"))

    def test_the_base_environment_holds_only_fixtures(self):
        self.assertEqual(self.env(), [
            "HOME=/f/home", "XDG_CONFIG_HOME=/f/home/.config", "XDG_DATA_HOME=/f/home/.local/share",
            "XDG_STATE_HOME=/f/home/.local/state", "XDG_CACHE_HOME=/f/home/.cache", "GH_CONFIG_DIR=/f/gh",
            "GH_TOKEN=", "GITHUB_TOKEN=", "PATH=/f/bin:/usr/bin:/bin:/usr/sbin:/sbin", "SUBSPACE_GUI_LOGIN_PATH=0",
            "SUBSPACE_GITHUB_API_URL=http://127.0.0.1:1", "SUBSPACE_GITHUB_OAUTH_URL=http://127.0.0.1:1",
            "SUBSPACE_IDENTITY_PROVIDER=", "SUBSPACE_CAPTURE_DIR=/out", "SUBSPACE_CAPTURE_STEPS=shot:main",
            "SUBSPACE_API_URL=http://127.0.0.1:2/api", "SUBSPACE_API_ACCESS_JWT_FILE=/f/access-jwt"])

    def test_api_options(self):
        self.assertIn("SUBSPACE_API_URL=http://127.0.0.1:9/api", self.env(API_UNREACHABLE="1"))
        self.assertFalse([value for value in self.env(NO_API="1") if value.startswith("SUBSPACE_API_")])

    def test_a_startup_failure_uses_pairing_and_no_api(self):
        env = self.env(STARTUP_FAILURE="system")
        self.assertFalse([value for value in env if value.startswith("SUBSPACE_API_")])
        self.assertEqual(env[-3:], ["SUBSPACE_CAPTURE_STARTUP_FAILURE=1", "SUBSPACE_DESKTOP_DIR=/f/config",
                                    "SUBSPACE_IDENTITY_PROVIDER=pairing"])
        # Under env -i the later sign-in provider wins.
        self.assertEqual(capture.env_dict(env)["SUBSPACE_IDENTITY_PROVIDER"], "pairing")

    def test_app_fixture_variables(self):
        self.assertIn("SUBSPACE_CAPTURE_MOVE_UNCONFIRMED=1", self.env(MOVE_UNCONFIRMED="1"))
        self.assertIn("SUBSPACE_CAPTURE_UPLOAD_SCENARIO=absent", self.env(UPLOAD_SCENARIO="absent"))
        profile = "SUBSPACE_CAPTURE_HEADSCALE_PROFILE=/f/paired-profile"
        self.assertIn(profile, self.env(HEADSCALE_SETTINGS="1"))
        self.assertIn(profile, self.env(PHONE_PAIRING="paired"))
        self.assertNotIn(profile, self.env())

    def test_the_caller_environment_comes_back_from_the_wrapper_records(self):
        env = {"PATH": "/cache/env/bin:/usr/bin", "VIRTUAL_ENV": "/cache/env", "UV": "/bin/uv",
               "UV_RUN_RECURSION_DEPTH": "1", "TMPDIR": "/cache", "CAPTURE_THEME": "x",
               "SUBSPACE_CAPTURE_CALLER_PATH": "set:/usr/bin", "SUBSPACE_CAPTURE_CALLER_TMPDIR": "set:/work/tmp",
               "SUBSPACE_CAPTURE_CALLER_VIRTUAL_ENV": "set:/caller/venv",
               "SUBSPACE_CAPTURE_CALLER_UV": "unset", "SUBSPACE_CAPTURE_CALLER_UV_RUN_RECURSION_DEPTH": "set:3"}
        self.assertEqual(capture.caller_environment(env),
                         {"PATH": "/usr/bin", "TMPDIR": "/work/tmp", "VIRTUAL_ENV": "/caller/venv",
                          "UV_RUN_RECURSION_DEPTH": "3", "CAPTURE_THEME": "x"})

    def test_an_empty_caller_value_stays_set(self):
        self.assertEqual(capture.caller_environment({"TMPDIR": "/cache", "SUBSPACE_CAPTURE_CALLER_TMPDIR": "set:"}),
                         {"TMPDIR": ""})

    def test_without_the_wrapper_the_environment_is_used_as_it_is(self):
        env = {"TMPDIR": "/t", "VIRTUAL_ENV": "/mine", "UV_RUN_RECURSION_DEPTH": "2"}
        self.assertEqual(capture.caller_environment(env), env)


class Launches(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.fixture = Path(self.directory.name)
        (self.fixture / "bin").mkdir()
        self.product = capture.Product("subspace", "Subspace", "dev.example.subspace", PurePosixPath("/target"))
        self.shell_calls = []

    def tearDown(self):
        self.directory.cleanup()

    def launch(self, app_env):
        return capture.Launch(self.product, self.fixture, app_env, lambda tool: f"/opt/tools/{tool}",
                              lambda *args: self.shell_calls.append(args) or "")

    def test_folders(self):
        home = Path("/h")
        self.assertEqual(capture.MacBackend().folders(home), (home / "Library/Application Support/subspace",) * 2)
        self.assertEqual(capture.LinuxBackend(os_release="").folders(home),
                         (home / ".local/state/subspace", home / ".config/subspace"))

    def test_macos_opens_a_capture_bundle_in_the_background(self):
        args, env, logs = capture.MacBackend().command(self.launch(["HOME=/h", "A=1", "A=2"]))
        app = str(self.fixture / "Subspace Capture.app")
        self.assertEqual(args, ["/opt/tools/open", "-g", "-n", "-W", "--env", "HOME=/h", "--env", "A=1", "--env",
                                "A=2", "--stderr", str(self.fixture / "stderr.log"), app])
        self.assertEqual(env, {"PATH": capture.SYSTEM_PATH})
        self.assertFalse(logs)
        self.assertEqual(self.shell_calls, [('load_product && create_bundle "$1" "$2" "$3" "$4"',
                                             "/target/debug/subspace", app, "dev.example.subspace.capture",
                                             "Subspace Capture")])

    @unittest.skipIf(os.name == "nt", "Linux capture links its helpers with symbolic links")
    def test_linux_runs_on_a_private_display_and_bus(self):
        args, env, logs = capture.LinuxBackend(os_release="").command(
            self.launch(["HOME=/h", "PATH=/f/bin", "SUBSPACE_IDENTITY_PROVIDER=", "SUBSPACE_IDENTITY_PROVIDER=x"]))
        self.assertEqual(args, ["/opt/tools/xvfb-run", "--auto-servernum", "--auth-file",
                                str(self.fixture / "Xauthority"), "--server-args=-screen 0 1600x1000x24 -nolisten tcp",
                                "/opt/tools/dbus-run-session", "--", "/target/debug/subspace"])
        self.assertEqual(env, {"HOME": "/h", "PATH": "/f/bin", "SUBSPACE_IDENTITY_PROVIDER": "x",
                               "LC_ALL": "C.UTF-8", "XDG_RUNTIME_DIR": str(self.fixture / "runtime")})
        self.assertTrue(logs)
        self.assertEqual((self.fixture / "runtime").stat().st_mode & 0o777, 0o700)
        for helper in ("Xvfb", "xauth", "dbus-daemon"):
            self.assertEqual(os.readlink(self.fixture / "bin" / helper), f"/opt/tools/{helper}")


class TsxPackages(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.directory.cleanup()

    def package(self, data: bytes) -> Path:
        path = Path(self.directory.name, "app.nshpkg")
        path.write_bytes(data)
        return path

    def header(self, header: bytes, length=None, payload=b"") -> Path:
        size = len(header) if length is None else length
        return self.package(b"NSHP\x01\x00\x00\x00" + size.to_bytes(4, "little") + header + payload)

    def refusal(self, path: Path) -> str:
        with self.assertRaises(CaptureError) as caught:
            capture.tsx_app_id(path)
        self.assertEqual(caught.exception.status, 1)
        return str(caught.exception)

    def test_the_id_comes_from_the_header_alone(self):
        header = b'{ "created_at": 1,  "app" : { "build": 3, "id" : "dev.example.monitor" } }'
        path = self.header(header, payload=b'"app":{"id":"dev.example.decoy"}')
        self.assertEqual(capture.tsx_app_id(path), "dev.example.monitor")

    def test_refusals(self):
        self.assertIn("is truncated: no package prefix", self.refusal(self.package(b"NSHP\x01\x00")))
        self.assertIn("is not an nsh package", self.refusal(self.package(b"XXXX\x01\x00\x00\x00\x02\x00\x00\x00{}")))
        self.assertIn("runs past the end", self.refusal(self.header(b"{}", length=255)))
        self.assertIn("has an oversized header (16777217 bytes; nsh allows 16 MiB)",
                      self.refusal(self.header(b"{}", length=(16 << 20) + 1)))
        for header in (b"{}", b'{"app":{}}', b'{"app":{"id":7}}', b'{"app":"x"}', b'{"app":{"id":"../x"}}',
                       b'{"app":{"id":".hidden"}}', b'not json', b'[1]'):
            self.assertIn("names no valid app ID", self.refusal(self.header(header)), header)

    def test_only_the_prefix_and_header_are_read(self):
        path = self.header(b'{"app":{"id":"dev.example.big"}}')
        with open(path, "r+b") as file:
            file.truncate(8 << 30)  # sparse: 8 GiB that a whole-file read could not hold
        read = []
        real_open = open

        class Recording:
            def __init__(self, file):
                self._file = file

            def read(self, size=-1):
                read.append(size)
                return self._file.read(size)

            def __getattr__(self, name):
                return getattr(self._file, name)

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                self._file.close()

        capture.open = lambda *args, **kwargs: Recording(real_open(*args, **kwargs))
        try:
            self.assertEqual(capture.tsx_app_id(path), "dev.example.big")
        finally:
            del capture.open
        self.assertEqual(read, [12, len(b'{"app":{"id":"dev.example.big"}}')])

    def test_a_header_at_the_limit_is_read(self):
        path = self.header(b"{}", length=capture.TSX_HEADER_LIMIT)
        self.assertIn("runs past the end", self.refusal(path))


class Main(unittest.TestCase):
    def test_help(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(capture.main(["--help"], {}), 0)
        self.assertEqual(output.getvalue(), capture.help_text())

    def test_an_output_folder_is_required(self):
        for argv in ([], [""]):
            with self.assertRaises(CaptureError) as caught:
                capture.main(argv, {})
            self.assertEqual(str(caught.exception), capture.USAGE)


if __name__ == "__main__":
    unittest.main(verbosity=1)
