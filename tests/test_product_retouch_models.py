import asyncio
import base64
from io import BytesIO
from pathlib import Path
import tempfile
import unittest
from unittest import mock

import httpx
from PIL import Image, ImageChops, ImageDraw

import main


class ProductRetouchModelTests(unittest.TestCase):
    def test_retouch_options_include_seedream_and_gpt_image_26_with_no_store(self):
        providers = [
            {
                "id": "api-6789",
                "name": "6789API",
                "enabled": True,
                "protocol": "openai",
                "image_request_mode": "openai",
                "base_url": "https://www.6789api.top",
                "image_models": [
                    "gemini-3.1-flash-image-preview",
                    "gpt-image-2",
                    "gpt-image-2-high",
                    "gpt-image-2-medium",
                    "gpt-image-2.5-flare",
                    "gpt-image-2.6-flare",
                    "nano-banana-2",
                    "nano-banana-2.1",
                    "seedream-5.5",
                ],
                "model_protocols": {
                    "gemini-3.1-flash-image-preview": "gemini",
                    "nano-banana-2": "gemini",
                    "nano-banana-2.1": "gemini",
                },
            },
            {
                "id": "volcengine",
                "name": "火山引擎",
                "enabled": True,
                "protocol": "volcengine",
                "image_request_mode": "openai",
                "base_url": "https://ark.cn-beijing.volces.com/api/v3",
                "image_models": ["doubao-seedream-5-0-260128", "doubao-seedream-3-0-t2i-250415"],
                "model_protocols": {},
            },
            {
                "id": "soon",
                "name": "soon",
                "enabled": True,
                "protocol": "openai",
                "image_request_mode": "openai",
                "base_url": "https://api.soonstudio.ai/v1",
                "image_models": ["gpt-image-2-1k"],
                "model_protocols": {},
            },
        ]

        async def scenario():
            client_type = httpx.AsyncClient
            with (
                mock.patch.object(main, "detect_codex_image_capabilities", new=mock.AsyncMock(return_value={"image_models": []})),
                mock.patch.object(main, "public_api_providers", new=mock.AsyncMock(return_value=providers)),
            ):
                async with client_type(transport=httpx.ASGITransport(app=main.app), base_url="http://127.0.0.1") as client:
                    response = await client.get("/api/product-retouch/options")
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertIn("no-store", response.headers.get("cache-control", ""))
                    models = response.json()["models"]

            by_provider = {}
            for entry in models:
                by_provider.setdefault(entry["provider_id"], {})[entry["model"]] = entry["resolutions"]

            self.assertEqual(
                list(by_provider["api-6789"].keys()),
                providers[0]["image_models"],
            )
            self.assertEqual(by_provider["api-6789"]["seedream-5.5"], ["1k", "2k", "4k"])
            self.assertEqual(by_provider["api-6789"]["gpt-image-2.6-flare"], ["1k", "2k", "4k"])
            self.assertEqual(list(by_provider["volcengine"].keys()), ["doubao-seedream-5-0-260128"])
            self.assertEqual(by_provider["soon"]["gpt-image-2-1k"], ["1k"])

        asyncio.run(scenario())

    def test_seedream_product_retouch_saves_provider_pixels_without_background_removal(self):
        async def scenario(root):
            provider = {
                "id": "api-6789",
                "name": "6789API",
                "enabled": True,
                "protocol": "openai",
                "image_request_mode": "openai",
                "base_url": "https://www.6789api.top",
                "image_models": ["seedream-5.5", "gpt-image-2.6-flare"],
                "model_protocols": {},
            }
            source_path = Path(root, "product.png")
            Image.new("RGB", (800, 1000), (210, 180, 140)).save(source_path)

            model_output = Image.new("RGB", (1632, 2048), "white")
            frame = ImageDraw.Draw(model_output)
            frame.rectangle((200, 200, 1432, 1848), fill="#54301E")
            frame.rectangle((260, 260, 1372, 1788), fill="#DDD3C7")
            frame.rectangle((380, 380, 1252, 1668), fill="white")
            out_buf = BytesIO()
            model_output.save(out_buf, format="PNG")
            out_b64 = base64.b64encode(out_buf.getvalue()).decode("ascii")
            requests = []

            def respond(request):
                requests.append(request)
                return httpx.Response(200, json={"data": [{"b64_json": out_b64}]})

            ready_cutout = mock.AsyncMock(side_effect=AssertionError("精修不应加载抠图模型"))
            run_cutout = mock.Mock(side_effect=AssertionError("精修不应调用抠图"))
            client_type = httpx.AsyncClient
            with (
                mock.patch.multiple(
                    main,
                    get_api_provider=mock.Mock(return_value=provider),
                    get_api_provider_exact=mock.Mock(return_value=provider),
                    api_headers=mock.Mock(return_value={}),
                    _ready_background_removal_model=ready_cutout,
                    _remove_background_image_from_path=run_cutout,
                    OUTPUT_OUTPUT_DIR=root,
                    CANVAS_TASKS_FILE=str(Path(root, "tasks.json")),
                    CANVAS_TASKS={},
                    CANVAS_IMAGE_BACKGROUND_TASKS={},
                    save_to_history=mock.Mock(),
                    GLOBAL_LOOP=None,
                ),
                mock.patch.object(
                    main.httpx,
                    "AsyncClient",
                    side_effect=lambda **options: client_type(transport=httpx.MockTransport(respond), **options),
                ),
            ):
                async with client_type(transport=httpx.ASGITransport(app=main.app), base_url="http://127.0.0.1") as client:
                    payload = {
                        "prompt": "产品精修",
                        "provider_id": "api-6789",
                        "model": "seedream-5.5",
                        "n": 1,
                        "size": "1632x2048",
                        "resolution": "2k",
                        "aspect_ratio": "source",
                        "reference_images": [{"url": "/output/product.png"}],
                        "history_source": "canvas",
                    }
                    for background, method in (
                        ("original", "reference-preserve"), ("white", "model-generated-white"),
                    ):
                        with self.subTest(background=background):
                            response = await client.post(
                                "/api/canvas-image-tasks",
                                json={**payload, "product_retouch": {"category": "general", "background": background}},
                            )
                            self.assertEqual(response.status_code, 200, response.text)
                            task_id = response.json()["task_id"]
                            await main.CANVAS_IMAGE_BACKGROUND_TASKS[task_id]
                            task = (await client.get(f"/api/canvas-image-tasks/{task_id}")).json()
                            self.assertEqual(task["status"], "succeeded", task.get("error"))
                            result = task["result"]
                            self.assertEqual(result["model"], "seedream-5.5")
                            self.assertEqual(result["params"]["size"], "1632x2048")
                            record, = result["product_retouch"]
                            self.assertEqual(record["background_method"], method)
                            self.assertEqual(record["validation"]["status"], "unknown")
                            url, = result["images"]
                            with Image.open(main.output_file_from_url(url)) as saved:
                                self.assertIsNone(ImageChops.difference(saved.convert("RGB"), model_output).getbbox())

                    missing = await client.post(
                        "/api/canvas-image-tasks",
                        json={
                            **payload,
                            "reference_images": [{"url": "/output/missing.png"}],
                            "product_retouch": {"category": "general", "background": "white"},
                        },
                    )
                    self.assertEqual(missing.status_code, 400, missing.text)

            ready_cutout.assert_not_called()
            run_cutout.assert_not_called()
            self.assertEqual(len(requests), 2)
            for request in requests:
                self.assertEqual(request.url.path, "/v1/images/edits")
                self.assertIn(b'name="model"\r\n\r\nseedream-5.5\r\n', request.content)
                self.assertIn(b'name="size"\r\n\r\n1632x2048\r\n', request.content)
            self.assertIn("保留原始背景".encode("utf-8"), requests[0].content)
            self.assertIn("不透明的纯白色（#FFFFFF）".encode("utf-8"), requests[1].content)

        with tempfile.TemporaryDirectory(prefix="retouch-seedream-") as root:
            asyncio.run(scenario(root))


if __name__ == "__main__":
    unittest.main()
