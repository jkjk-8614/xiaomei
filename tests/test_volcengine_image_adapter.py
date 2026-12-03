from io import BytesIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import httpx
from PIL import Image

from asset_registry import AssetRegistry
import main
import volcengine_images


_LITE = "doubao-seedream-5-0-260128"
_PRO = "doubao-seedream-5-0-pro-260628"
_FLASH = "doubao-seedream-5-0-flash-260915"
_V55 = "doubao-seedream-5-5-261028"
_V45 = "doubao-seedream-4-5-251128"
_V40 = "doubao-seedream-4-0-250828"


class VolcengineImageTests(unittest.IsolatedAsyncioTestCase):
    def test_older_seedream_name_keeps_default_for_symbolic_size(self):
        self.assertEqual(volcengine_images.output_size("auto", "doubao-seedream-legacy"), "2048x2048")
        self.assertEqual(volcengine_images.output_size("auto", "ep-custom"), "auto")

    def test_explicit_supported_size_survives_unchanged(self):
        for model, size in ((_LITE, "3072x3072"), (_V45, "5504x3040"), (_V40, "1600x600"),
                            (_PRO, "2048x1024"), (_FLASH, "2816x1584"), ("ep-custom", "900x601")):
            with self.subTest(model=model, size=size):
                self.assertEqual(volcengine_images.output_size(size, model), size)

    def test_invalid_dimensions_are_scaled_within_model_limits(self):
        for model, minimum, maximum in (
            (_LITE, 3_686_400, 16_777_216), (_V45, 3_686_400, 16_777_216),
            (_V40, 921_600, 16_777_216), (_PRO, 921_600, 4_624_220), (_FLASH, 921_600, 4_624_220),
            (_V55, 921_600, 8_294_400),
        ):
            for size in ("800x600", "4096x4096", "8192x4000", "1x8192", "8192x1", "1.5K", "2K", "3K", "4K"):
                with self.subTest(model=model, size=size):
                    width, height = map(int, volcengine_images.output_size(size, model).split("x"))
                    self.assertLessEqual(minimum, width * height)
                    self.assertLessEqual(width * height, maximum)
                    self.assertLessEqual(max(width, height), 16 * min(width, height))
                    if size in {"800x600", "8192x4000", "8192x1"}:
                        self.assertGreater(width, height)
                    elif size == "1x8192":
                        self.assertGreater(height, width)

    async def test_reference_limit_precedes_submission_and_is_advertised(self):
        provider = {"id": "fixture-ark", "protocol": "volcengine", "image_models": [_PRO, _LITE]}
        limits = main.canvas_reference_image_limits([provider])
        self.assertEqual(limits["models"][provider["id"]], {_PRO: 10, _LITE: 14})
        references = [{"url": f"https://fixture.invalid/ref{index}.png"} for index in range(11)]
        with (
            patch.object(main, "get_api_provider", return_value=provider),
            patch.object(main, "reference_to_data_url", side_effect=lambda ref, **_: ref["url"]),
            patch.object(main.httpx, "AsyncClient") as upstream,
        ):
            with self.assertRaises(main.HTTPException) as failed:
                await main.generate_ai_image("生成商品图", "2048x2048", "auto", _PRO, references, provider["id"])
        self.assertEqual(failed.exception.status_code, 400)
        upstream.assert_not_called()

    def test_seedream_55_resolves_model_specific_presets(self):
        for model, resolution, ratio, expected in (
            (_V55, "1k", "16:9", "1424x800"),
            ("seedream-5.5", "1.5k", "4:3", "1792x1344"),
            ("seedream-v5.5", "2k", "21:9", "3136x1344"),
            ("dola-seedream-5.5", "1.5k", "7:3", "2352x1008"),
        ):
            with self.subTest(model=model, resolution=resolution, ratio=ratio):
                self.assertEqual(main.resolve_image_generation_params("1024x1024", resolution, ratio, model), {
                    "size": expected, "resolution": resolution, "aspect_ratio": ratio,
                })
        self.assertEqual(main.resolve_image_generation_params("2048x1024", "1.5k", "source", _V55)["size"], "2048x1024")
        with self.assertRaises(main.HTTPException) as unsupported:
            main.resolve_image_generation_params("1024x1024", "1.5k", "1:1", _V45)
        self.assertEqual(unsupported.exception.status_code, 422)

    async def test_online_image_keeps_requested_resolution_through_ark_submission(self):
        await self.assert_ark_submission(_V45, {"size": "4096x4096"}, "4096x4096")

    async def test_online_seedream_55_submits_1_5k_preset_to_ark(self):
        await self.assert_ark_submission(_V55, {"size": "1024x1024", "resolution": "1.5k", "aspect_ratio": "4:3"}, "1792x1344")

    async def test_queued_seedream_55_uses_1_5k_preset_through_polling(self):
        await self.assert_ark_submission(_V55, {"resolution": "1.5k", "aspect_ratio": "21:9"}, "2352x1008", queued=True)

    async def assert_ark_submission(self, model, dimensions, expected_size, *, queued=False):
        provider = {"id": "fixture-ark", "name": "Ark fixture", "protocol": "volcengine",
                    "base_url": "https://fixture.invalid/api/v3", "image_models": [model]}
        buffer = BytesIO()
        Image.new("RGB", (4, 3), "blue").save(buffer, "PNG")
        image = buffer.getvalue()
        calls = []
        client_type = httpx.AsyncClient

        def upstream(request):
            calls.append((request.method, request.url.path))
            if request.method == "POST":
                self.assertEqual(json.loads(request.content), {
                    "model": model, "prompt": "生成商品图", "size": expected_size, "response_format": "url",
                })
                return httpx.Response(200, json={"data": [{"url": "https://fixture.invalid/result.png"}]})
            return httpx.Response(200, content=image, headers={"Content-Type": "image/png"})

        with TemporaryDirectory(prefix="小美方舟回归 ") as directory:
            root = Path(directory)
            app_transport = httpx.ASGITransport(app=main.app, client=("127.0.0.1", 41000))
            async with client_type(transport=app_transport, base_url="http://127.0.0.1:3000") as browser:
                with (
                    patch.multiple(main, OUTPUT_OUTPUT_DIR=str(root / "generated"), GLOBAL_LOOP=None,
                                   HISTORY_FILE=str(root / "history.json"), ASSET_REGISTRY=AssetRegistry(str(root / "assets.json")),
                                   CANVAS_TASKS_FILE=str(root / "tasks.json"), CANVAS_TASKS={},
                                   get_api_provider=lambda _: provider, get_api_provider_exact=lambda _: provider,
                                   api_headers=lambda **_: {}),
                    patch.object(main.httpx, "AsyncClient", side_effect=lambda **options:
                                 client_type(transport=httpx.MockTransport(upstream), **options)),
                ):
                    endpoint = "/api/canvas-image-tasks" if queued else "/api/online-image"
                    payload = {"provider_id": provider["id"], "model": model, "prompt": "生成商品图", **dimensions}
                    result = (await browser.post(endpoint, json=payload)).raise_for_status().json()
                    if queued:
                        task_id = result["task_id"]
                        await main.CANVAS_IMAGE_BACKGROUND_TASKS[task_id]
                        task = (await browser.get(f"{endpoint}/{task_id}")).raise_for_status().json()
                        self.assertEqual(task["status"], "succeeded", task)
                        self.assertEqual(task["request"]["size"], expected_size)
                        result = task["result"]
                    self.assertEqual(result["params"]["size"], expected_size)
                    saved = (await browser.get(result["images"][0])).raise_for_status()
                    self.assertEqual(Image.open(BytesIO(saved.content)).size, (4, 3))
        self.assertEqual(calls, [("POST", "/api/v3/images/generations"), ("GET", "/result.png")])
