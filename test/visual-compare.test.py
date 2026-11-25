import importlib.util
import json
import runpy
from pathlib import Path
import tempfile
import unittest

from PIL import Image


spec = importlib.util.spec_from_file_location("visual_compare", Path(__file__).parents[1] / "scripts/visual-compare.py")
visual_compare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(visual_compare)
sidebar_report = runpy.run_path(str(Path(__file__).parents[1] / "scripts/sidebar-report.py"))


class VisualComparisonTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.addCleanup(self.temporary.cleanup)

    def image(self, name, color=(40, 40, 40, 178), dpr=1):
        path = self.root / (name + ".png")
        Image.new("RGBA", (32, 32), color).save(path)
        Path(str(path) + ".render.json").write_text(json.dumps({"viewportWidth": 32, "viewportHeight": 32, "dpr": dpr}))
        return path

    def test_identical_original_pixels_pass_exactly(self):
        result = visual_compare.compare(self.image("reference"), self.image("actual"), self.root / "report")
        self.assertEqual(result["metrics"]["exactPixelRatioRgba"], 1)
        self.assertEqual(result["metrics"]["maeRgba"], 0)
        self.assertEqual(result["metrics"]["ssimRgb"], 1)

    def test_alpha_is_compared_without_flattening(self):
        result = visual_compare.compare(self.image("reference"), self.image("actual", (40, 40, 40, 255)), self.root / "report")
        self.assertEqual(result["metrics"]["exactPixelRatioRgb"], 1)
        self.assertEqual(result["metrics"]["exactPixelRatioRgba"], 0)
        self.assertEqual(result["metrics"]["maeRgba"], 77 / 4)

    def test_different_dpr_is_rejected_without_rescaling(self):
        with self.assertRaisesRegex(ValueError, "dpr differs"):
            visual_compare.compare(self.image("reference"), self.image("actual", dpr=2), self.root / "report")

    def test_ninety_nine_percent_requires_both_pixel_and_structural_similarity(self):
        acceptance = sidebar_report["acceptance"]
        self.assertTrue(acceptance({"exactPixelRatioRgba": .99, "ssimRgb": .99})["passed"])
        self.assertFalse(acceptance({"exactPixelRatioRgba": .989999, "ssimRgb": 1})["passed"])
        self.assertFalse(acceptance({"exactPixelRatioRgba": 1, "ssimRgb": .989999})["passed"])

    def test_bottom_sidebar_difference_cannot_be_diluted_by_the_complete_sidebar(self):
        import numpy as np

        reference = np.zeros((900, 240, 4), dtype=np.uint8)
        reference[:, :, 3] = 255
        actual = reference.copy()
        actual[-1, :, :3] = 255
        complete = visual_compare.metrics(reference, actual)
        footer = visual_compare.metrics(reference[854:], actual[854:])
        self.assertTrue(sidebar_report["acceptance"](complete)["passed"])
        self.assertFalse(sidebar_report["acceptance"](footer)["passed"])


if __name__ == "__main__":
    unittest.main()
