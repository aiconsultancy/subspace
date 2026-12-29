#!/usr/bin/env python3
from pathlib import Path, PurePosixPath
from importlib.util import module_from_spec, spec_from_file_location
import io
import os
import json
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import uuid
import zlib
from unittest.mock import patch

SCRIPTS = Path(__file__).parent


def load_checker(name: str, filename: str):
    spec = spec_from_file_location(name, SCRIPTS / filename)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Cannot load {filename}")
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


doc_link_checker = load_checker("check_doc_links", "check-doc-links.py")
check_links = doc_link_checker.check_links
check_layout = load_checker("check_layout", "check-layout.py").check_layout
check_capture_classes = load_checker("check_layout", "check-layout.py").capture_classes
select_simulator = load_checker(
    "simulator_destination", "simulator-destination.py"
).destination_for_devices
capture = load_checker("capture", "capture.py")
ci_paths = load_checker("ci_paths", "ci-paths.py")


def write_png(path: Path, width: int, height: int) -> None:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = b"".join(b"\x00" + b"\xff\xff\xff" * width for _ in range(height))
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
                     + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


class CaptureChecks(unittest.TestCase):
    def test_find_simulator_only_reuses_matching_dedicated_type(self):
        devices = {"devices": {"com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
            {"name": "Subspace Capture iPhone", "udid": "wrong", "isAvailable": True,
             "deviceTypeIdentifier": "other"},
            {"name": "Subspace Capture iPhone", "udid": "right", "isAvailable": True,
             "deviceTypeIdentifier": "phone", "state": "Shutdown"},
        ]}}
        self.assertEqual(capture.find_simulator(devices, "Subspace Capture iPhone", "phone",
                                                "com.apple.CoreSimulator.SimRuntime.iOS-26-5"),
                         ("right", "Shutdown"))

    def test_capture_filter_resolves_method_and_rejects_unknown(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            folder = root / "SubspaceUITests" / "Captures"
            folder.mkdir(parents=True)
            (folder / "Example.swift").write_text(
                "final class ExampleTests: CaptureTestCase { func test_capture_example() {} }"
            )
            self.assertEqual(capture.resolve_only_filter(root, "test_capture_example"),
                             ["-only-testing:SubspaceUITests/ExampleTests/test_capture_example"])
            with self.assertRaises(RuntimeError):
                capture.resolve_only_filter(root, "test_capture_missing")

    def run_capture(self, out: Path, failing_label=None, capture_one=None, created=None):
        runtime = "com.apple.CoreSimulator.SimRuntime.iOS-26-5"
        devices = {"devices": {runtime: [
            {"name": "Subspace Capture iPhone", "udid": "phone", "isAvailable": True, "state": "Shutdown",
             "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro"},
            {"name": "Subspace Capture iPad", "udid": "pad", "isAvailable": True, "state": "Shutdown",
             "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5-12GB"},
        ]}}
        runtimes = {"runtimes": [{"identifier": runtime, "isAvailable": True}]}

        def fake_capture(out_dir, device_label, **_):
            if device_label == failing_label:
                raise RuntimeError(f"{device_label} failed")
            shot = out_dir / f"{device_label}-shot.png"
            shot.write_bytes(b"png")
            return [shot]

        work = out.parent / "work"

        def make_work_dir(prefix, dir=None, **_):
            parent = Path(dir) if dir is not None else work
            path = parent / f"{prefix}{uuid.uuid4().hex}"
            path.mkdir(parents=True)
            if created is not None:
                created.append(path)
            return str(path)

        with patch.dict(capture.os.environ, {"OUT": str(out)}), \
                patch.object(capture.tempfile, "mkdtemp", side_effect=make_work_dir), \
                patch.object(capture, "simctl_json", side_effect=[runtimes, devices]), \
                patch.object(capture.subprocess, "check_output", return_value="26.5\n"), \
                patch.object(capture, "capture_device", side_effect=capture_one or fake_capture) as device:
            return capture.main(), device

    def test_failed_device_leaves_out_untouched_and_a_retry_publishes_both(self):
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / "evidence"
            code, _ = self.run_capture(out, failing_label="ipad")
            self.assertEqual(code, 1)
            self.assertFalse(out.exists())
            code, _ = self.run_capture(out)
            self.assertEqual(code, 0)
            self.assertEqual(sorted(path.name for path in out.iterdir()),
                             ["ipad-shot.png", "iphone-shot.png"])

    def test_failure_names_the_staging_folder(self):
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / "evidence"
            out.mkdir()
            created = []
            error = io.StringIO()
            with patch.object(capture.sys, "stderr", error):
                code, _ = self.run_capture(out, failing_label="ipad", created=created)
            self.assertEqual(code, 1)
            staging = next(path for path in created if path.name.startswith(".subspace-ios-capture-"))
            self.assertIn(f"staged screenshots at {staging}", error.getvalue())

    def test_failure_with_an_existing_out_leaves_nothing_inside_it(self):
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / "evidence"
            out.mkdir()
            code, _ = self.run_capture(out, failing_label="ipad")
            self.assertEqual(code, 1)
            self.assertEqual(list(out.iterdir()), [])

    def test_interrupt_reports_the_staging_folder_and_exits_non_zero(self):
        def interrupt(**_):
            raise KeyboardInterrupt

        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / "evidence"
            out.mkdir()
            created = []
            error = io.StringIO()
            with patch.object(capture.sys, "stderr", error):
                code, _ = self.run_capture(out, capture_one=interrupt, created=created)
            self.assertEqual(code, 1)
            staging = next(path for path in created if path.name.startswith(".subspace-ios-capture-"))
            self.assertIn("Capture interrupted", error.getvalue())
            self.assertIn(f"staged screenshots at {staging}", error.getvalue())
            self.assertEqual(list(out.iterdir()), [])

    def test_out_holding_device_screenshots_is_refused_before_capturing(self):
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / "evidence"
            out.mkdir()
            (out / "iphone-launch-shell.png").write_bytes(b"old")
            code, device = self.run_capture(out)
            self.assertEqual(code, 1)
            device.assert_not_called()
            self.assertEqual((out / "iphone-launch-shell.png").read_bytes(), b"old")

    def test_capture_defaults_to_dark_appearance(self):
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / "evidence"
            with patch.dict(capture.os.environ, {}):
                capture.os.environ.pop("APPEARANCE", None)
                code, device = self.run_capture(out)
            self.assertEqual(code, 0)
            self.assertEqual(device.call_args.kwargs["appearance"], "dark")

    def test_capn_specs_beside_the_captures_do_not_block_a_capture(self):
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / "after"
            out.mkdir()
            (out / "review.json").write_text("{}")
            code, _ = self.run_capture(out)
            self.assertEqual(code, 0)
            self.assertEqual(sorted(path.name for path in out.iterdir()),
                             ["ipad-shot.png", "iphone-shot.png", "review.json"])

    def test_unwritable_out_is_refused_before_capturing(self):
        with tempfile.TemporaryDirectory() as temporary:
            out = Path(temporary) / "missing" / "evidence"
            with patch.object(capture.os, "access", return_value=False):
                code, device = self.run_capture(out)
            self.assertEqual(code, 1)
            device.assert_not_called()
            self.assertFalse(out.exists())

    def test_dangling_symlink_out_or_ancestor_is_refused_before_capturing(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            out = root / "evidence"
            out.symlink_to(root / "missing")
            with self.assertRaisesRegex(RuntimeError, "dangling symlink"):
                capture.check_out_dir(out)
            out.unlink()
            ancestor = root / "link"
            ancestor.symlink_to(root / "missing")
            with self.assertRaisesRegex(RuntimeError, "dangling symlink"):
                capture.check_out_dir(ancestor / "evidence")

    def test_staging_folder_sits_beside_out_on_its_volume(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            out = root / "missing" / "evidence"
            staging = root / ".subspace-ios-capture-test"
            with patch.object(capture.tempfile, "mkdtemp", return_value=str(staging)) as create:
                self.assertEqual(capture.create_staging_dir(out), staging)
            create.assert_called_once_with(prefix=".subspace-ios-capture-", dir=root.resolve())
            out = root / "after" / "evidence"
            out.mkdir(parents=True)
            with patch.object(capture.tempfile, "mkdtemp", return_value=str(staging)) as create:
                self.assertEqual(capture.create_staging_dir(out), staging)
            create.assert_called_once_with(prefix=".subspace-ios-capture-", dir=out.parent.resolve())

    def test_publish_adds_the_staged_screenshots_and_keeps_other_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            staged = root / "staged"
            staged.mkdir()
            shot = staged / "iphone-launch.png"
            shot.write_bytes(b"png")
            out = root / "evidence"
            out.mkdir()
            (out / "review.json").write_text("{}")
            self.assertEqual(capture.publish([shot], out), [out / "iphone-launch.png"])
            self.assertEqual((out / "iphone-launch.png").read_bytes(), b"png")
            self.assertTrue(shot.exists())
            self.assertEqual(sorted(path.name for path in out.iterdir()), ["iphone-launch.png", "review.json"])

    def test_capitalised_existing_screenshot_blocks_publishing_a_new_one(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            staged = root / "staged"
            staged.mkdir()
            shot = staged / "iphone-shot.png"
            shot.write_bytes(b"new")
            out = root / "evidence"
            out.mkdir()
            (out / "iPhone-shot.png").write_bytes(b"old")
            with self.assertRaisesRegex(RuntimeError, "already holds device screenshots"):
                capture.publish([shot], out)
            self.assertEqual((out / "iPhone-shot.png").read_bytes(), b"old")
            self.assertEqual(sorted(path.name for path in out.iterdir()), ["iPhone-shot.png"])
            self.assertTrue(shot.exists())

    def test_file_appearing_during_publishing_is_not_overwritten(self):
        real_link = os.link
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            staged = root / "staged"
            staged.mkdir()
            new = [staged / "iphone-shot.png", staged / "ipad-shot.png"]
            for path in new:
                path.write_bytes(b"new " + path.name.encode())
            out = root / "evidence"
            out.mkdir()
            calls = []

            def racing_link(source, destination):
                calls.append(destination)
                if len(calls) == 2:
                    Path(destination).parent.joinpath("ipad-shot.png").write_bytes(b"raced")
                return real_link(source, destination)

            with patch.object(capture.os, "link", side_effect=racing_link):
                with self.assertRaisesRegex(RuntimeError, "removed 1 new file"):
                    capture.publish(new, out)
            self.assertEqual((out / "ipad-shot.png").read_bytes(), b"raced")
            self.assertEqual(sorted(path.name for path in out.iterdir()), ["ipad-shot.png"])
            self.assertTrue(all(path.exists() for path in new))

    def test_failure_on_the_second_file_removes_only_the_first_new_file(self):
        real_link = os.link
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            staged = root / "staged"
            staged.mkdir()
            new = [staged / "iphone-shot.png", staged / "ipad-shot.png"]
            for path in new:
                path.write_bytes(b"new")
            out = root / "evidence"
            out.mkdir()
            (out / "review.json").write_text("{}")
            calls = []

            def failing_second_link(source, destination):
                calls.append(destination)
                if len(calls) == 2:
                    raise OSError("disk full")
                return real_link(source, destination)

            with patch.object(capture.os, "link", side_effect=failing_second_link):
                with self.assertRaisesRegex(RuntimeError, "removed 1 new file"):
                    capture.publish(new, out)
            self.assertEqual(sorted(path.name for path in out.iterdir()), ["review.json"])
            self.assertTrue(all(path.exists() for path in new))

    def test_interrupted_publishing_rolls_back_and_reraises(self):
        real_link = os.link
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            staged = root / "staged"
            staged.mkdir()
            new = [staged / "iphone-shot.png", staged / "ipad-shot.png"]
            for path in new:
                path.write_bytes(b"new")
            out = root / "evidence"
            out.mkdir()
            calls = []

            def interrupted_second_link(source, destination):
                calls.append(destination)
                if len(calls) == 2:
                    raise KeyboardInterrupt("cancelled")
                return real_link(source, destination)

            with patch.object(capture.os, "link", side_effect=interrupted_second_link):
                with self.assertRaises(KeyboardInterrupt):
                    capture.publish(new, out)
            self.assertEqual(sorted(path.name for path in out.iterdir()), [])
            self.assertTrue(all(path.exists() for path in new))

    def test_publish_refuses_a_symlink_named_like_a_screenshot(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            staged = root / "staged"
            staged.mkdir()
            shot = staged / "ipad-shot.png"
            shot.write_bytes(b"new")
            out = root / "evidence"
            out.mkdir()
            (out / "IPAD-shot.PNG").symlink_to(root / "missing-target.png")
            with self.assertRaisesRegex(RuntimeError, "already holds device screenshots"):
                capture.publish([shot], out)

    def test_capture_target_hands_options_to_the_script_literally(self):
        makefile = (SCRIPTS.parent / "Makefile").read_text()
        probe = ("/usr/bin/env python3 -c 'import json, os; json.dump({k: os.environ.get(k) for k in "
                 "(\"OUT\", \"ONLY\", \"APPEARANCE\")}, open(\"probe.json\", \"w\"))'")
        out = "it's $HOME $(PATH) a b"
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "Makefile").write_text(makefile.replace("mise exec -- python3 scripts/capture.py", probe))
            subprocess.run(["make", "-f", "Makefile", "-o", "project", "capture",
                            f"OUT={out}", "ONLY=LaunchCaptureTests", "APPEARANCE=dark"],
                           cwd=root, check=True, capture_output=True)
            recorded = json.loads((root / "probe.json").read_text())
        self.assertEqual(recorded, {"OUT": out, "ONLY": "LaunchCaptureTests", "APPEARANCE": "dark"})

    def test_malformed_simctl_output_fails_with_a_clear_error(self):
        with patch.object(capture.subprocess, "check_output", return_value="not json"):
            with self.assertRaisesRegex(RuntimeError, "Could not read `xcrun simctl list runtimes -j`"):
                capture.simctl_json(["list", "runtimes"])
        with self.assertRaisesRegex(RuntimeError, "no valid `runtimes` list"):
            capture.runtimes_of({"devices": {}})
        with self.assertRaisesRegex(RuntimeError, "no valid `runtimes` list"):
            capture.runtimes_of({"runtimes": [{"name": "iOS 26.5"}]})
        with self.assertRaisesRegex(RuntimeError, "no valid `devices` map"):
            capture.devices_of({"devices": ["not a map"]})

    def test_shot_name_removes_xcode_suffix_and_unsafe_characters(self):
        self.assertEqual(capture.shot_name({"suggestedHumanReadableName":
                                            "launch shell_1_ABCDEF12-3456.png"}), "launch-shell")

    def test_unreadable_png_width_fails(self):
        with patch.object(capture.subprocess, "run") as run:
            run.return_value.stdout = "no width"
            with self.assertRaisesRegex(RuntimeError, "Could not read PNG width"):
                capture.downscale_if_needed(Path("image.png"))

    def test_orientation_check_rejects_wrong_shape(self):
        with patch.object(capture, "image_dimensions", return_value=(400, 800)):
            with self.assertRaisesRegex(RuntimeError, "landscapeLeft PNG is not landscape"):
                capture.verify_orientation(Path("ipad.png"), "landscapeLeft")
        with patch.object(capture, "image_dimensions", return_value=(800, 400)):
            with self.assertRaisesRegex(RuntimeError, "portrait PNG is not portrait"):
                capture.verify_orientation(Path("iphone.png"), "portrait")

    def test_portrait_ipad_capture_rotates_to_landscape_left(self):
        with patch.object(capture, "strip_png_exif") as strip, \
                patch.object(capture, "image_dimensions", side_effect=[(1000, 2000), (2000, 1000)]), \
                patch.object(capture.subprocess, "run") as run:
            capture.normalise_orientation(Path("ipad.png"), "landscapeLeft")
            run.assert_called_once_with(
                ["sips", "--rotate", "270", "ipad.png"],
                check=True, capture_output=True, text=True,
            )
            self.assertEqual(strip.call_count, 2)

    def test_landscape_sized_ipad_capture_is_not_rotated(self):
        with patch.object(capture, "strip_png_exif"), \
                patch.object(capture, "image_dimensions", return_value=(2000, 1000)), \
                patch.object(capture.subprocess, "run") as run:
            capture.normalise_orientation(Path("ipad.png"), "landscapeLeft")
            run.assert_not_called()

    def test_portrait_iphone_capture_is_not_rotated_and_unknown_orientation_fails(self):
        with patch.object(capture, "strip_png_exif"), \
                patch.object(capture, "image_dimensions", return_value=(1000, 2000)), \
                patch.object(capture.subprocess, "run") as run:
            capture.normalise_orientation(Path("iphone.png"), "portrait")
            run.assert_not_called()
        with self.assertRaisesRegex(RuntimeError, "Unknown device orientation"):
            capture.normalise_orientation(Path("iphone.png"), "landscapeRight")

    @unittest.skipUnless(sys.platform == "darwin" and shutil.which("sips"), "needs macOS sips")
    def test_sips_turns_a_portrait_ipad_png_landscape_and_leaves_landscape_alone(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            portrait = root / "ipad-portrait.png"
            write_png(portrait, 400, 800)
            capture.normalise_orientation(portrait, "landscapeLeft")
            self.assertEqual(capture.image_dimensions(portrait), (800, 400))
            landscape = root / "ipad-landscape.png"
            write_png(landscape, 800, 400)
            capture.normalise_orientation(landscape, "landscapeLeft")
            self.assertEqual(capture.image_dimensions(landscape), (800, 400))


AREAS = ["App", "Core", "Pairing", "Network", "Issues", "Channels", "Settings"]


def make_tree(root: Path) -> None:
    (root / "TestPlans").mkdir()
    (root / "TestPlans" / "tiers.json").write_text(
        '{"Unit":{"areas":[' + ",".join(f'"{area}"' for area in AREAS[1:]) +
        '],"plan":"Unit.xctestplan"},"Smoke":{"areas":["App"],"plan":"Smoke.xctestplan"}}'
    )
    (root / "README.md").write_text("# Sample\n")
    (root / "AGENTS.md").write_text("# Rules\n")
    (root / "docs").mkdir()
    (root / "docs" / "area.md").write_text("# Area\n")
    source = root / "Subspace"
    for area in AREAS:
        folder = source / area
        folder.mkdir(parents=True)
        (folder / "AGENTS.md").write_text(f"# {area}\n")
    (source / "App" / "Example.swift").write_text("struct Example {}\n")


class ProjectChecks(unittest.TestCase):
    def test_valid_tree_passes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            self.assertEqual(check_layout(root), [])
            self.assertEqual(check_links(root), [])

    def test_oversized_swift_file_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            (root / "Subspace" / "App" / "Large.swift").write_text("line\n" * 1200)
            self.assertTrue(any("limit 1,200" in error for error in check_layout(root)))

    def test_missing_subsystem_guidance_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            (root / "Subspace" / "Channels" / "AGENTS.md").unlink()
            self.assertTrue(any("missing AGENTS.md" in error for error in check_layout(root)))

    def test_swift_file_at_subspace_root_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            (root / "Subspace" / "Loose.swift").write_text("struct Loose {}\n")
            self.assertTrue(any("outside a subsystem folder" in error for error in check_layout(root)))

    def test_generated_signing_call_must_use_cancellable_wrapper(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            (root / "Subspace" / "App" / "Example.swift").write_text("createDeviceCertificate(signer: key)\n")
            self.assertTrue(any("cancellable certificate wrapper" in error for error in check_layout(root)))

    def test_broken_documentation_link_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            (root / "README.md").write_text("[missing](absent.md)\n")
            self.assertTrue(any("missing absent.md" in error for error in check_links(root)))

    def test_broken_nested_documentation_link_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            nested = root / "docs" / "guides" / "mobile"
            nested.mkdir(parents=True)
            (nested / "network.md").write_text("[missing](absent.md)\n")
            self.assertTrue(any(
                "docs/guides/mobile/network.md: missing absent.md" in error
                for error in check_links(root)
            ))

    def test_capture_classes_must_stay_out_of_the_smoke_allow_list(self):
        plans = {
            "Capture.xctestplan": '{"testTargets":[{"selectedTests":%s}]}',
            "Smoke.xctestplan": '{"testTargets":[{"selectedTests":%s}]}',
        }
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            captures = root / "SubspaceUITests" / "Captures"
            captures.mkdir(parents=True)
            (captures / "LaunchCaptureTests.swift").write_text(
                "final class LaunchCaptureTests: CaptureTestCase {}\n")
            (root / "SubspaceUITests" / "LaunchTests.swift").write_text(
                "final class LaunchTests: XCTestCase {}\n")
            capture_plan = root / "TestPlans" / "Capture.xctestplan"
            smoke_plan = root / "TestPlans" / "Smoke.xctestplan"
            capture_plan.write_text(plans["Capture.xctestplan"] % '[]')
            smoke_plan.write_text(plans["Smoke.xctestplan"] % '[]')
            errors = check_layout(root)
            self.assertIn("Capture class is missing from TestPlans/Capture.xctestplan: LaunchCaptureTests",
                          errors)
            self.assertIn("TestPlans/Smoke.xctestplan must list smoke classes in selectedTests", errors)
            capture_plan.write_text(plans["Capture.xctestplan"] % '["LaunchCaptureTests"]')
            for smoke_selection in ('["LaunchCaptureTests"]',
                                    '["LaunchCaptureTests/test_capture_launch_shell"]'):
                smoke_plan.write_text(plans["Smoke.xctestplan"] % smoke_selection)
                self.assertEqual(
                    check_layout(root),
                    ["Capture class is selected in TestPlans/Smoke.xctestplan: LaunchCaptureTests"])
            smoke_plan.write_text(plans["Smoke.xctestplan"] % '["LaunchTests"]')
            self.assertEqual(check_layout(root), [])
            smoke_plan.write_text(plans["Smoke.xctestplan"] % '["LaunchTests/testLaunchShowsChannelsTab"]')
            self.assertEqual(check_layout(root), [])
            smoke_plan.write_text(plans["Smoke.xctestplan"] % '["GoneTests"]')
            self.assertEqual(check_layout(root),
                             ["TestPlans/Smoke.xctestplan selects a missing class: GoneTests"])
            smoke_plan.write_text('{"testTargets":[{"skippedTests":["LaunchCaptureTests"]}]}')
            self.assertEqual(
                check_layout(root),
                ["TestPlans/Smoke.xctestplan uses skippedTests; list smoke classes in selectedTests instead"])

    def test_capture_subclasses_are_found_by_superclass_in_the_ui_target_only(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            captures = root / "SubspaceUITests" / "Captures"
            captures.mkdir(parents=True)
            (captures / "Launch.swift").write_text(
                "// final class CommentedOutCaptureTests: CaptureTestCase {}\n"
                "/* final class BlockCommentedCaptureTests: CaptureTestCase {} */\n"
                "final class ShellChecks: CaptureTestCase {}\n"
                "final class NotACapture: XCTestCase {}\n")
            unit = root / "SubspaceTests"
            unit.mkdir()
            (unit / "Stray.swift").write_text("final class StrayCaptureTests: CaptureTestCase {}\n")
            self.assertEqual(check_capture_classes(root), {"ShellChecks"})

    def test_line_comment_does_not_swallow_a_later_block_comment(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            captures = root / "SubspaceUITests" / "Captures"
            captures.mkdir(parents=True)
            (captures / "Marker.swift").write_text(
                "// The /* here is a line comment, not a block start.\n"
                "final class MarkerCaptureTests: CaptureTestCase {}\n"
                "/* a real block comment */\n")
            self.assertEqual(check_capture_classes(root), {"MarkerCaptureTests"})

    def test_tier_and_subsystem_must_match(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            make_tree(root)
            tiers = root / "TestPlans" / "tiers.json"
            tiers.write_text(tiers.read_text().replace(',"Settings"', ""))
            self.assertTrue(any("missing from TestPlans/tiers.json" in error for error in check_layout(root)))

    def test_simulator_selection_chooses_newest_iphone(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [
                    {"name": "iPhone 16", "udid": "older", "isAvailable": True},
                    {"name": "Apple Watch Series 10", "udid": "watch", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "newer", "isAvailable": True},
                    {"name": "iPad Pro", "udid": "tablet", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
                    {"name": "Apple Watch Series 10", "udid": "watch-runtime", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(
            select_simulator(devices, sdk_version="26.5"),
            "platform=iOS Simulator,id=newer",
        )

    def test_simulator_selection_ranks_runtime_before_generation(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [
                    {"name": "iPhone 18", "udid": "newer-generation", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "newer-runtime", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(
            select_simulator(devices, sdk_version="26.5"),
            "platform=iOS Simulator,id=newer-runtime",
        )

    def test_simulator_selection_skips_below_deployment_target(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-17-7": [
                    {"name": "iPhone 20", "udid": "below-minimum", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "eligible", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(
            select_simulator(devices, sdk_version="26.5"),
            "platform=iOS Simulator,id=eligible",
        )

    def test_simulator_selection_skips_runtime_newer_than_sdk(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
                    {"name": "iPhone 99", "udid": "newer-than-sdk", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "sdk-supported", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(
            select_simulator(devices, sdk_version="26.5"),
            "platform=iOS Simulator,id=sdk-supported",
        )

    def test_simulator_override_rejects_watchos_device(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "phone", "isAvailable": True},
                ],
                "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
                    {"name": "Apple Watch", "udid": "watch-uuid", "isAvailable": True},
                ],
            }
        }
        with self.assertRaisesRegex(ValueError, "watch-uuid.*not an iOS simulator runtime"):
            select_simulator(devices, "watch-uuid", sdk_version="26.5")

    def test_simulator_override_rejects_runtime_below_deployment_target(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-17-7": [
                    {"name": "iPhone 17", "udid": "below-target", "isAvailable": True},
                ],
            }
        }
        with self.assertRaisesRegex(
            ValueError,
            "below-target.*runtime 17.7 is below deployment target 18.0",
        ):
            select_simulator(devices, "below-target", sdk_version="26.5")

    def test_simulator_override_accepts_available_ios_device(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-5": [
                    {"name": "iPhone 17", "udid": "phone-uuid", "isAvailable": True},
                ],
            }
        }
        self.assertEqual(
            select_simulator(devices, "phone-uuid", sdk_version="26.5"),
            "platform=iOS Simulator,id=phone-uuid",
        )

    def test_simulator_selection_fails_without_ios_device(self):
        devices = {
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
                    {"name": "Apple Watch", "udid": "watch-uuid", "isAvailable": True},
                ],
            }
        }
        with self.assertRaisesRegex(ValueError, "No available iPhone iOS simulator"):
            select_simulator(devices, sdk_version="26.5")


class CiPathChecks(unittest.TestCase):
    REPO = SCRIPTS.parents[1]

    def areas(self, *paths):
        return ci_paths.areas(paths, ci_paths.core_inputs(self.REPO))

    def test_core_inputs_follow_path_and_workspace_dependencies(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def manifest(path: str, text: str) -> None:
                (root / path).mkdir(parents=True, exist_ok=True)
                (root / path / "Cargo.toml").write_text(text)

            manifest("subspace-ios/core", '[package]\nname = "core"\n[workspace]\n'
                     '[dependencies]\nclient = { path = "../../desktop/client" }\n'
                     '[dev-dependencies]\nfixture = { path = "../../desktop/fixture" }\n'
                     '[patch.crates-io]\nvendored = { path = "../../shared/vendored" }\n')
            manifest("desktop", '[workspace]\n[workspace.dependencies]\n'
                     'shared = { path = "../shared/lib" }\nunused = { path = "unused" }\n')
            manifest("desktop/client", '[package]\nname = "client"\n'
                     '[dependencies]\nshared.workspace = true\n'
                     '[dev-dependencies]\nnever-built = { path = "../never-built" }\n')
            manifest("desktop/fixture", '[package]\nname = "fixture"\n')
            manifest("shared/lib", '[package]\nname = "shared"\n')
            manifest("shared/vendored", '[package]\nname = "vendored"\n')
            self.assertEqual([str(path) for path in ci_paths.core_inputs(root)], [
                "desktop/Cargo.toml", "desktop/client", "desktop/fixture", "shared/lib",
                "shared/vendored", "subspace-ios/core", "subspace-ios/mise.toml",
                "subspace-ios/scripts/build-core.sh",
            ])

    def test_core_inputs_include_the_shared_desktop_crates(self):
        inputs = {str(path) for path in ci_paths.core_inputs(self.REPO)}
        for shared in ("subspace-desktop/Cargo.toml", "subspace-desktop/clients/irc",
                       "subspace-desktop/spaces/irc/crates/core", "subspace-ios/core"):
            self.assertIn(shared, inputs)

    def test_swift_change_runs_the_app_without_the_core(self):
        self.assertEqual(self.areas("subspace-ios/Subspace/App/RootView.swift"),
                         {"lint": True, "app": True, "core": False})

    def test_shared_rust_change_runs_the_core(self):
        for path in ("subspace-desktop/clients/irc/src/lib.rs", "subspace-ios/core/Cargo.lock",
                     "subspace-framework/Cargo.toml", "subspace-ios/mise.toml"):
            self.assertEqual(self.areas(path), {"lint": True, "app": True, "core": True}, path)

    def test_documentation_runs_only_the_lint(self):
        self.assertEqual(self.areas("subspace-ios/docs/network.md",
                                    "subspace-ios/docs/changes/x/evidence/iphone-a.png"),
                         {"lint": True, "app": False, "core": False})
        self.assertEqual(self.areas("subspace-desktop/docs/changes/subspace-ios/evidence/a.png",
                                    "subspace-framework/docs/guide.md",
                                    "subspace-desktop/clients/irc/README.md"),
                         {"lint": False, "app": False, "core": False})

    def test_unrelated_change_runs_nothing(self):
        self.assertEqual(self.areas("subspace-api/src/main.ts", "subspace-desktop/spaces/github/src/lib.rs",
                                    "subspace-desktop/Cargo.lock", ".release-please-manifest.json"),
                         {"lint": False, "app": False, "core": False})

    def test_pipeline_change_runs_everything(self):
        for path in (".github/workflows/ios.yml", ".github/actions/ios-setup/action.yml",
                     "subspace-ios/Makefile"):
            self.assertEqual(self.areas(path), {"lint": True, "app": True, "core": True}, path)

    def test_postsubmit_paths_cover_every_core_input(self):
        workflow = (self.REPO / ".github" / "workflows" / "ios-postsubmit.yml").read_text()
        paths = workflow.split("paths:", 1)[1].split("\n\n", 1)[0]
        patterns = re.findall(r'^\s+- "([^"!]+?)(/\*\*)?"$', paths, re.MULTILINE)
        covered = [PurePosixPath(pattern) for pattern, _ in patterns]
        for path in ci_paths.core_inputs(self.REPO) + list(ci_paths.PIPELINE):
            self.assertTrue(any(path == prefix or prefix in path.parents for prefix in covered),
                            f"{path} is missing from the postsubmit paths")



class PushRoutingChecks(unittest.TestCase):
    """The root push hook runs these checks when a branch that merged main
    changes something outside subspace-ios that they read."""

    REPO = SCRIPTS.parents[1]
    # The files outside the project that these checks read.
    READ = (".github/workflows/ios.yml", ".github/workflows/ios-postsubmit.yml", "scripts/check-push.py")

    def setUp(self):
        spec = spec_from_file_location("check_push", self.REPO / "scripts" / "check-push.py")
        self.hook = module_from_spec(spec)
        spec.loader.exec_module(self.hook)
        self.cargo = self.hook.CARGO_DEPENDENCIES["subspace-ios"]
        self.inputs = self.hook.PROJECT_DEPENDENCIES["subspace-ios"]

    def test_the_cargo_inputs_are_the_cores_inputs_outside_the_project(self):
        outside = [str(path) for path in ci_paths.core_inputs(self.REPO) if path.parts[0] != "subspace-ios"]
        for path in outside:
            self.assertTrue(self.hook.within(path, self.cargo), f"{path} is missing from the Cargo inputs")
        for prefix in self.cargo:
            self.assertTrue(any(self.hook.within(path, {prefix}) for path in outside),
                            f"{prefix} is not an input of the core")

    def test_every_link_target_outside_the_project_is_an_input(self):
        project = self.REPO / "subspace-ios"
        for source, target, path in doc_link_checker.links(project):
            relative = path.relative_to(self.REPO.resolve()).as_posix()
            if not relative.startswith("subspace-ios/"):
                self.assertTrue(self.hook.within(relative, self.inputs),
                                f"{source.relative_to(project)} links to {target}")

    def test_the_files_these_checks_read_are_inputs(self):
        for path in self.READ:
            self.assertTrue((self.REPO / path).is_file(), path)
            self.assertTrue(self.hook.within(path, self.inputs), path)


def workflow_step(workflow: str, name: str) -> tuple[list[str], str]:
    """The shell command line and script of a named step, read from the workflow."""
    lines = (SCRIPTS.parents[1] / ".github" / "workflows" / workflow).read_text().splitlines()
    start = next(i for i, line in enumerate(lines) if line.strip() == f"- name: {name}")
    width = lambda line: len(line) - len(line.lstrip())
    keys = width(lines[start]) + 2
    # GitHub runs a step without `shell` as `bash -e`; `shell: bash` adds pipefail.
    shell, script, i = ["bash", "-e", "-c"], "", start + 1
    while i < len(lines) and (not lines[i].strip() or width(lines[i]) >= keys):
        line = lines[i].strip()
        if width(lines[i]) == keys and line == "shell: bash":
            shell = ["bash", "-e", "-o", "pipefail", "-c"]
        if width(lines[i]) == keys and line.startswith("run:"):
            value = line[len("run:"):].strip()
            if not value.startswith("|"):
                script = value
            else:
                body, i = [], i + 1
                while i < len(lines) and (not lines[i].strip() or width(lines[i]) > keys):
                    body.append(lines[i][keys + 2:])
                    i += 1
                script = "\n".join(body)
                continue
        i += 1
    return shell, script


class GateChecks(unittest.TestCase):
    def test_malformed_or_dangling_manifests_fail_the_selection(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            core = root / "subspace-ios" / "core"
            core.mkdir(parents=True)
            (core / "Cargo.toml").write_text('[package\nname = "core"\n')
            with self.assertRaises(Exception):
                ci_paths.core_inputs(root)
            (core / "Cargo.toml").write_text('[package]\nname = "core"\n[dependencies]\n'
                                             'gone = { path = "../../missing" }\n')
            with self.assertRaises(OSError):
                ci_paths.core_inputs(root)

    def test_a_crashing_selection_fails_its_step(self):
        shell, script = workflow_step("ios.yml", "Compare the pull request with its base")
        with tempfile.TemporaryDirectory() as directory:
            fake = Path(directory) / "python3"
            fake.write_text("#!/bin/sh\necho 'Traceback: invalid TOML' >&2\nexit 1\n")
            fake.chmod(0o755)
            env = {**os.environ, "PATH": f"{directory}:{os.environ['PATH']}",
                   "GITHUB_OUTPUT": str(Path(directory) / "output")}
            result = subprocess.run([*shell, script], env=env, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0, result.stdout)

    def gate(self, **outputs):
        shell, script = workflow_step("ios.yml", "Pass when every selected job passed")
        env = {**os.environ, "CHANGES": "success", "RESULTS": "success skipped skipped skipped",
               "LINT": "false", "APP": "false", "CORE": "false", **outputs}
        return subprocess.run([*shell, script], env=env, capture_output=True, text=True).returncode

    def test_gate_passes_a_clean_selection(self):
        self.assertEqual(self.gate(), 0)
        self.assertEqual(self.gate(LINT="true", APP="true", CORE="false",
                                   RESULTS="success success success skipped"), 0)

    def test_gate_fails_without_a_selection(self):
        for name in ("LINT", "APP", "CORE"):
            for value in ("", "TRUE", "yes"):
                self.assertNotEqual(self.gate(**{name: value}), 0, f"{name}={value!r}")

    def test_gate_fails_on_a_failed_or_cancelled_job(self):
        self.assertNotEqual(self.gate(RESULTS="success failure skipped skipped"), 0)
        self.assertNotEqual(self.gate(RESULTS="success cancelled skipped skipped"), 0)
        self.assertNotEqual(self.gate(CHANGES="failure"), 0)


HEAD, OLDER, NEWER, GREEN = "h" * 40, "o" * 40, "n" * 40, "g" * 40
REPO = "example/subspace"


def commit(sha: str, parents: list[str], subject: str, login: str | None, kind: str = "User") -> dict:
    return {"sha": sha, "parents": [{"sha": parent} for parent in parents],
            "commit": {"message": f"{subject}\n\nbody"},
            "author": {"login": login, "type": kind} if login else None}


class RedMainChecks(unittest.TestCase):
    def setUp(self):
        self.red_main = load_checker("ci_red_main", "ci-red-main.py")
        self.api = {
            f"repos/{REPO}/git/ref/heads/main": {"object": {"sha": HEAD}},
            f"repos/{REPO}/actions/workflows/ios-postsubmit.yml/runs?branch=main&per_page=20":
                {"workflow_runs": [{"id": 100, "head_sha": HEAD}]},
            f"repos/{REPO}/actions/workflows/ios-postsubmit.yml/runs?branch=main&status=success&per_page=1":
                {"workflow_runs": [{"id": 90, "head_sha": GREEN}]},
            # Side-branch commits and a merge: only the first-parent chain merged into main.
            f"repos/{REPO}/compare/{GREEN}...{HEAD}": {"commits": [
                commit("a" * 40, [GREEN], "feat: side work", "side-author"),
                commit("m" * 40, [GREEN, "a" * 40], "Merge pull request #1 from x/y", "merger"),
                commit("s" * 40, ["m" * 40], "fix: squashed change (#2)", "squasher"),
                commit(HEAD, ["s" * 40], "chore: release 1.0 (#3)", "github-actions[bot]", "Bot"),
            ]},
        }

    def summarise(self, **results):
        env = {"GITHUB_REPOSITORY": REPO, "GITHUB_SERVER_URL": "https://github.com", "GITHUB_RUN_ID": "100",
               "HEAD_SHA": HEAD, "EVENT": "push", "RUN_URL": "https://example.com/run",
               "CORE": "success", "XCFRAMEWORK": "success", "APP": "success", "UI": "success",
               "NIGHTLY": "skipped", **results}
        return self.red_main.summarise(env, self.api.__getitem__)

    def test_green_push_closes_the_suite_issue_and_leaves_captures_alone(self):
        result = self.summarise()
        self.assertEqual((result["suite"], result["captures"]), ("close", "none"))

    def test_nightly_capture_results_open_and_close_only_the_captures_issue(self):
        failed = self.summarise(EVENT="schedule", NIGHTLY="failure")
        self.assertEqual((failed["suite"], failed["captures"]), ("close", "open"))
        self.assertIn("Screenshot captures (failure)", failed["captures_body"])
        passed = self.summarise(EVENT="schedule", NIGHTLY="success")
        self.assertEqual((passed["suite"], passed["captures"]), ("close", "close"))

    def test_failed_suite_opens_and_names_the_latest_human_on_the_first_parent_chain(self):
        result = self.summarise(UI="failure", XCFRAMEWORK="success")
        self.assertEqual((result["suite"], result["captures"]), ("open", "none"))
        body = result["suite_body"]
        self.assertIn("UI tests (failure)", body)
        self.assertIn("Merge pull request #1", body)
        self.assertIn("fix: squashed change (#2)", body)
        self.assertNotIn("feat: side work", body)
        self.assertIn("Build cop: @squasher", body)

    def test_a_cancelled_job_counts_as_red(self):
        self.assertEqual(self.summarise(APP="cancelled")["suite"], "open")

    def test_a_run_on_a_superseded_commit_changes_nothing(self):
        self.api[f"repos/{REPO}/git/ref/heads/main"] = {"object": {"sha": NEWER}}
        self.api[f"repos/{REPO}/actions/workflows/ios-postsubmit.yml/runs?branch=main&per_page=20"] = {
            "workflow_runs": [{"id": 101, "head_sha": NEWER}, {"id": 100, "head_sha": HEAD}]}
        for results in ({}, {"UI": "failure"}, {"EVENT": "schedule", "NIGHTLY": "failure"}):
            result = self.summarise(**results)
            self.assertEqual((result["suite"], result["captures"]), ("none", "none"), results)

    def test_a_run_behind_main_with_no_newer_run_still_reports(self):
        # main moved on with a merge that starts no postsubmit run.
        self.api[f"repos/{REPO}/git/ref/heads/main"] = {"object": {"sha": NEWER}}
        self.assertEqual(self.summarise(UI="failure")["suite"], "open")

    def test_without_a_green_run_the_head_commit_names_the_build_cop(self):
        self.api[f"repos/{REPO}/actions/workflows/ios-postsubmit.yml/runs?branch=main&status=success&per_page=1"] = {
            "workflow_runs": []}
        self.api[f"repos/{REPO}/commits/{HEAD}"] = commit(HEAD, [OLDER], "fix: thing (#4)", "author")
        body = self.summarise(CORE="failure")["suite_body"]
        self.assertIn("No earlier green run", body)
        self.assertIn("Build cop: @author", body)


if __name__ == "__main__":
    unittest.main()
