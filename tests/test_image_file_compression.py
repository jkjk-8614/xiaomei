import tempfile
import unittest
from contextlib import ExitStack
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

import main


class ImageFileCompressionTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        directory = stack.enter_context(tempfile.TemporaryDirectory())
        self.root = Path(directory)
        stack.enter_context(patch.object(main, "media_write_path", side_effect=lambda name, _: self.root / name))
        stack.enter_context(patch.object(main, "asset_registry_register_media", return_value=None))
        origin = "http://127.0.0.1:3000"
        self.client = TestClient(main.app, base_url=origin, client=("127.0.0.1", 40000), headers={"Origin": origin})
        self.addCleanup(self.client.close)
        self.assertEqual(self.client.get("/api/app-info").status_code, 200)

    def upload(self, content, target, filename="sample.png", mime="image/png"):
        return self.client.post(
            "/api/ai/upload", files={"files": (filename, content, mime)}, data={"target_image_bytes": target},
        )

    def input_png(self, alpha=None):
        with Image.effect_noise((640, 480), 90) as noise, BytesIO() as source:
            with noise.convert("RGBA" if alpha is not None else "RGB") as image:
                if alpha is not None:
                    image.putalpha(alpha)
                image.save(source, "PNG", compress_level=0)
            return source.getvalue()

    def test_same_pixel_dimensions_and_transparency_at_target_bytes(self):
        for alpha, mime, target in ((None, "image/jpeg", 50_000), (110, "image/webp", 120_000)):
            with self.subTest(alpha=alpha):
                original = self.input_png(alpha)
                response = self.upload(original, target)
                self.assertEqual(response.status_code, 200, response.text)
                result, = response.json()["files"]
                self.assertEqual(result["mime"], mime)
                self.assertEqual((result["natural_w"], result["natural_h"]), (640, 480))
                path = self.root / result["url"].rsplit("/", 1)[-1]
                self.assertLessEqual(path.stat().st_size, target)
                self.assertEqual(result["auto_compressed"]["original_bytes"], len(original))
                self.assertEqual(result["auto_compressed"]["uploaded_bytes"], path.stat().st_size)
                with Image.open(path) as compressed:
                    self.assertEqual(compressed.size, (640, 480))
                    if alpha is not None:
                        self.assertEqual(compressed.getchannel("A").getextrema(), (alpha, alpha))

    def test_unattainable_target_and_animation_do_not_save_an_image(self):
        response = self.upload(self.input_png(), 70)
        self.assertEqual(response.status_code, 422)
        self.assertIn("提高目标体积", response.json()["detail"])
        with Image.new("RGB", (8, 8), "red") as first, Image.new("RGB", (8, 8), "blue") as second, BytesIO() as source:
            first.save(source, "GIF", save_all=True, append_images=[second], duration=100)
            response = self.upload(source.getvalue(), 50, "animated.gif", "image/gif")
        self.assertEqual(response.status_code, 422)
        self.assertIn("动画", response.json()["detail"])
        self.assertEqual(list(self.root.iterdir()), [])
