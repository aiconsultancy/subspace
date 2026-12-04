# /// script
# requires-python = ">=3.11"
# dependencies = ["Pillow==13.0.0"]
# ///
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image

SCRIPT = Path(__file__).with_name("capn.py")


class CapnTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="capn review ")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.before = self.source("before.png", (64, 91, 99))
        self.after = self.source("after.png", (103, 54, 57))
        self.spec = {
            "title": "Decision actions",
            "description": "The inspector shows who can respond.",
            "background": "#212730",
            "layout": "side-by-side",
            "panels": [
                {"image": "before.png"},
                {
                    "image": "after.png",
                    "callouts": [
                        {
                            "kind": "number",
                            "at": [130, 40],
                            "label": "Reviewer",
                            "number": 1,
                            "placement": "overlay",
                            "color": "#f9d34b",
                        },
                        {
                            "kind": "arrow",
                            "at": [140, 100],
                            "label": "Change assignment",
                            "color": "#72c6e6",
                        },
                        {
                            "kind": "box",
                            "rect": [110, 115, 145, 140],
                            "label": "Withdraw",
                        },
                    ],
                },
            ],
        }

    def source(self, name, color, size=(240, 180)):
        path = self.root / name
        Image.new("RGB", size, color).save(path)
        return path

    def run_capn(self, output="comparison.png"):
        spec = self.root / "review card.json"
        spec.write_text(json.dumps(self.spec), encoding="utf-8")
        return subprocess.run(
            [sys.executable, SCRIPT, spec, self.root / output],
            cwd=SCRIPT.parent,
            check=False,
            text=True,
            capture_output=True,
        )

    def image(self):
        result = self.run_capn()
        self.assertEqual(result.returncode, 0, result.stderr)
        with Image.open(self.root / "comparison.png") as image:
            self.assertEqual(image.format, "PNG")
            return image.convert("RGB")

    def test_pair_keeps_sources_and_draws_all_three_shapes(self):
        originals = [path.read_bytes() for path in (self.before, self.after)]
        image = self.image()
        self.assertLessEqual(image.width, 1600)
        self.assertEqual(image.getpixel((0, 0)), (33, 39, 48))
        colors = set(image.get_flattened_data())
        for color in [
            (64, 91, 99),
            (103, 54, 57),
            (249, 211, 75),
            (114, 198, 230),
            (225, 60, 77),
        ]:
            self.assertIn(color, colors)
        self.assertEqual(
            [path.read_bytes() for path in (self.before, self.after)], originals
        )

    def test_stacked_pair_keeps_the_same_crop_and_scale(self):
        self.spec.update(layout="stacked", crop=[40, 30, 200, 150])
        self.spec["panels"][1]["callouts"] = []
        image = self.image()
        colors = image.get_flattened_data()
        self.assertEqual(colors.count((64, 91, 99)), 160 * 120)
        self.assertEqual(colors.count((103, 54, 57)), 160 * 120)

    def test_single_wide_light_capture_respects_width_cap(self):
        self.source("wide.png", (64, 91, 99), (2400, 600))
        self.spec.update(
            background="#f3f5f8",
            panels=[
                {
                    "image": "wide.png",
                    "rail": "below",
                    "callouts": [
                        {"kind": "arrow", "at": [400, 350], "label": "New toolbar"},
                        {
                            "kind": "number",
                            "at": [1800, 450],
                            "label": "Other control",
                            "number": 2,
                        },
                    ],
                },
            ],
        )
        image = self.image()
        self.assertEqual(image.width, 1600)
        self.assertEqual(image.getpixel((0, 0)), (243, 245, 248))
        self.assertIn((64, 91, 99), set(image.get_flattened_data()))

    def test_mismatched_sources_and_invalid_targets_do_not_write_output(self):
        self.source("after.png", (64, 91, 99), (260, 180))
        result = self.run_capn()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("same dimensions", result.stderr)
        self.source("after.png", (64, 91, 99))
        self.spec["panels"][1]["callouts"][0]["at"] = [300, 40]
        result = self.run_capn()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("outside the crop", result.stderr)
        self.assertFalse((self.root / "comparison.png").exists())

    def test_numbered_spots_are_unique_and_the_key_stays_put(self):
        red, blue = (229, 49, 61), (56, 85, 112)
        self.spec.update(
            background="#f3f5f8",
            panels=[
                {
                    "image": "after.png",
                    "rail": "below",
                    "callouts": [
                        {
                            "kind": "number",
                            "at": [45, 35],
                            "label": "Wrap icon",
                            "number": 1,
                            "placement": "overlay",
                            "color": "#e5313d",
                        },
                        {
                            "kind": "number",
                            "at": [184, 40],
                            "label": "Info icon",
                            "number": 2,
                            "color": "#385570",
                        },
                    ],
                },
            ],
        )
        image = self.image()

        def bounds(color, region=image):
            pixels = [
                (i % region.width, i // region.width)
                for i, pixel in enumerate(region.get_flattened_data())
                if pixel == color
            ]
            return (
                min(x for x, _ in pixels),
                min(y for _, y in pixels),
                max(x for x, _ in pixels),
                max(y for _, y in pixels),
            )

        left, top, _, bottom = bounds((103, 54, 57))
        key_top = bottom + 50
        spots = image.crop((0, 0, image.width, key_top))
        red_x, red_y, red_x2, red_y2 = bounds(red, spots)
        blue_x, blue_y, blue_x2, blue_y2 = bounds(blue, spots)
        self.assertLessEqual(red_y2 - red_y, 28, "an overlay number was drawn twice")
        self.assertAlmostEqual((red_x + red_x2) / 2, left + 45, delta=1)
        self.assertAlmostEqual((red_y + red_y2) / 2, top + 35, delta=1)
        self.assertAlmostEqual((blue_x + blue_x2) / 2, left + 184, delta=1)
        self.assertGreater(blue_y, bottom, "a margin number was drawn on the UI")
        self.assertGreaterEqual(key_top - blue_y2, 16)
        key = image.crop((0, key_top, image.width, image.height))
        self.assertTrue(red in key.get_flattened_data(), "no red swatch in the key")
        self.assertTrue(blue in key.get_flattened_data(), "no blue swatch in the key")
        self.assertTrue((0, 0, 0) in key.get_flattened_data(), "no detached key text")

        self.spec["panels"][0]["callouts"][0]["at"] = [90, 60]
        output = self.run_capn("moved.png")
        self.assertEqual(output.returncode, 0, output.stderr)
        with Image.open(self.root / "moved.png") as moved:
            self.assertEqual(
                moved.crop((0, key_top, moved.width, moved.height)).tobytes(),
                key.tobytes(),
            )

    def test_refuses_to_replace_original(self):
        before = self.after.read_bytes()
        result = self.run_capn("after.png")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("already exists", result.stderr)
        self.assertEqual(self.after.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
