import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
import httpx

import api6789_video
import main


class Api6789VideoAdapterTests(unittest.IsolatedAsyncioTestCase):
    provider = {"id": "api-6789", "name": "6789API", "base_url": "https://www.6789api.top/v1"}
    cdn = "https://cdn.example.com/result.mp4"
    image = "https://cdn.example.com/reference.png"

    def setUp(self):
        self.patch_attr(main, "provider_env_key_value", return_value="test-key")
        self.save = self.patch_attr(main, "save_video_bytes_to_output", return_value="/output/test.mp4")
        self.patch_attr(api6789_video, "_POLL_INTERVAL", 0)
        self.requests = []

    def patch_attr(self, module, name, *args, **kwargs):
        mocked = patch.object(module, name, *args, **kwargs)
        self.addCleanup(mocked.stop)
        return mocked.start()

    async def generate(self, handler, **values):
        payload = main.CanvasVideoRequest(**{
            "provider_id": "api-6789", "model": "Seedance2.5",
            "prompt": "a product turns", "duration": 30, **values,
        })

        def track(request):
            self.requests.append(request)
            return handler(request)

        async with httpx.AsyncClient(transport=httpx.MockTransport(track)) as client:
            return await main.generate_6789_video(client, payload, self.provider)

    def finished(self, request):
        if request.method == "POST":
            return httpx.Response(200, json={"status": "succeeded", "file": self.cdn})
        self.assertEqual(str(request.url), self.cdn)
        self.assertNotIn("Authorization", request.headers)
        return httpx.Response(200, headers={"Content-Type": "video/mp4"}, content=b"test-video")

    async def test_6789_uses_current_paths_and_exact_request_body(self):
        def gateway(request):
            if request.method == "POST":
                self.assertEqual(json.loads(request.content), {
                    "model": "seedance2.5", "prompt": "a product turns",
                    "duration": 30, "ratio": "16:9", "resolution": "720p",
                })
                self.assertTrue(request.headers["Idempotency-Key"])
                return httpx.Response(202, json={"id": "task/123", "status": "queued"})
            self.assertEqual(request.headers["Authorization"], "Bearer test-key")
            if request.url.raw_path.endswith(b"/content"):
                return httpx.Response(200, headers={"Content-Type": "video/mp4"}, content=b"test-video")
            return httpx.Response(200, json={"id": "task/123", "status": "succeeded", "file": "", "download_url": ""})

        result = await self.generate(gateway)
        self.assertEqual([(r.method, r.url.raw_path) for r in self.requests], [
            ("POST", b"/v1/videos"), ("GET", b"/v1/videos/task%2F123"),
            ("GET", b"/v1/videos/task%2F123/content"),
        ])
        self.assertEqual((result["task_id"], result["videos"]), ("task/123", ["/output/test.mp4"]))

    def test_file_is_preferred_to_download_url(self):
        links = api6789_video.output_urls({
            "download_url": "https://cdn.example.com/backup.mp4",
            "data": {"file": self.cdn},
        })
        self.assertEqual(links, [self.cdn])

    async def test_reference_images_are_sent_to_seedance(self):
        await self.generate(
            self.finished, model="seedance-2.0-fast", duration=5,
            images=[{"url": self.image}, {"url": self.image}],
        )
        self.assertEqual(json.loads(self.requests[0].content), {
            "model": "seedance2.0fast", "prompt": "a product turns", "duration": 5,
            "ratio": "16:9", "resolution": "720p", "image_urls": [self.image],
        })

    async def test_non_image_inputs_fail_before_submission(self):
        for values in (
            {"videos": ["https://cdn.example.com/reference.mp4"]},
            {"audios": ["https://cdn.example.com/reference.mp3"]},
            {"images": [{"url": "http://cdn.example.com/reference.png"}]},
            {"model": "seedance2.0mini", "duration": 5, "images": [{"url": self.image}] * 10},
        ):
            with self.subTest(values=values), self.assertRaises(HTTPException) as raised:
                await self.generate(self.finished, **values)
            self.assertEqual(raised.exception.status_code, 400)
        self.assertEqual(self.requests, [])

    async def test_muse_is_fixed_ten_seconds_with_its_own_fields(self):
        await self.generate(
            self.finished, model="muse-video", duration=10,
            aspect_ratio="3:2", images=[{"url": self.image}],
        )
        self.assertEqual(json.loads(self.requests[0].content), {
            "model": "muse-video", "prompt": "a product turns", "duration": 10,
            "aspect_ratio": "3:2", "resolution": "720p", "image_urls": [self.image],
        })

    async def test_muse_rejects_other_durations_and_unsupported_ratios(self):
        for values in ({"model": "muse-video", "duration": 5}, {"model": "muse-video", "duration": 10, "aspect_ratio": "21:9"}):
            with self.subTest(values=values), self.assertRaises(HTTPException) as raised:
                await self.generate(self.finished, **values)
            self.assertEqual(raised.exception.status_code, 400)
        self.assertEqual(self.requests, [])

    async def test_seedance_25_lines_all_accept_thirty_reference_images(self):
        for model in ("seedance2.5", "seedance2.5（满血版）线路1", "seedance2.5（满血版）线路3", "seedance2.5（满血版）线路4"):
            with self.subTest(model=model):
                duration = 30 if "线路1" not in model else 10
                images = [{"url": f"https://cdn.example.com/reference-{index}.png"} for index in range(30)]
                await self.generate(self.finished, model=model, duration=duration, images=images)
                submit = [request for request in self.requests if request.method == "POST"][-1]
                body = json.loads(submit.content)
                self.assertEqual(len(body["image_urls"]), 30)
        with self.assertRaises(HTTPException):
            await self.generate(self.finished, model="muse-video", duration=10, images=[{"url": self.image}] * 10)

    async def test_seedance_25_full_variants_send_selected_duration_and_1080p(self):
        variants = (
            ("seedance2.5（满血版）", 10),
            ("seedance2.5（满血版-按秒）", 4),
            ("seedance2.5（满血版）线路1", 4),
            ("seedance2.5（满血版）线路3", 4),
            ("seedance2.5（满血版）线路4", 4),
        )
        for model, minimum in variants:
            with self.subTest(model=model):
                with self.assertRaisesRegex(HTTPException, f"{minimum}–30 秒"):
                    await self.generate(self.finished, model=model, duration=minimum - 1, resolution="1080p")
                with self.assertRaisesRegex(HTTPException, "720P、1080P"):
                    await self.generate(self.finished, model=model, duration=minimum, resolution="4k")
                previous_requests = len(self.requests)
                await self.generate(self.finished, model=model, duration=minimum, resolution="1080p", images=[{"url": self.image}])
                submit, download = self.requests[previous_requests:]
                self.assertEqual((submit.method, download.method), ("POST", "GET"))
                self.assertEqual(json.loads(submit.content), {
                    "model": model, "prompt": "a product turns", "duration": minimum,
                    "ratio": "16:9", "resolution": "1080p", "image_urls": [self.image],
                })

    async def test_h3_uses_size_and_workflow_for_reference_mode(self):
        await self.generate(self.finished, model="MINIMAX-H3", duration=8, resolution="4k", images=[{"url": self.image}])
        self.assertEqual(json.loads(self.requests[0].content), {
            "model": "minimax-h3", "prompt": "a product turns",
            "seconds": 8, "size": "4K", "workflow_id": "cf-multi-reference", "images": [self.image],
        })
        await self.generate(self.finished, model="minimax-h3", duration=5, resolution="1080p", aspect_ratio="2:3")
        self.assertEqual(json.loads(self.requests[2].content)["size"], "1184x1760")
        self.assertEqual(json.loads(self.requests[2].content)["workflow_id"], "text-to-video")

    async def test_retries_only_query_and_waits_on_accepted_response(self):
        def gateway(request):
            if request.method == "POST":
                return httpx.Response(202, json={"id": "receipt", "data": {"task_id": "job-1"}})
            if request.url.path == "/v1/videos/job-1":
                attempt = len(self.requests)
                if attempt == 2:
                    return httpx.Response(503)
                if attempt == 3:
                    return httpx.Response(202, json={"status": "succeeded", "file": self.cdn})
                return httpx.Response(200, json={"status": "succeeded", "file": self.cdn})
            return self.finished(request)

        result = await self.generate(gateway)
        self.assertEqual([request.method for request in self.requests], ["POST", "GET", "GET", "GET", "GET"])
        self.assertEqual(result["task_id"], "job-1")
        self.save.assert_called_once()

    async def test_inline_and_local_images_keep_bytes_and_fallback(self):
        png = b"\x89PNG\r\n\x1a\nfixture"
        data_url = "data:image/png;base64," + base64.b64encode(png).decode("ascii")
        uploaded = []

        async def upload(path, source, mime, host):
            self.assertEqual((Path(path).read_bytes(), mime, host), (png, "image/png", "litterbox"))
            uploaded.append((Path(path), source))
            if source == "data:image":
                return {"url": self.image}
            raise HTTPException(502, "upload unavailable")

        self.patch_attr(api6789_video.media_cloud, "upload", AsyncMock(side_effect=upload))
        self.patch_attr(api6789_video.media_cloud, "select_hosts", return_value=("litterbox",))
        public = "https://proxy.example.com/assets/reference.png?token=fixture"
        with TemporaryDirectory() as folder:
            local = Path(folder) / "商品图.png"
            local.write_bytes(png)
            locate = self.patch_attr(main, "local_media_path_from_url", return_value=local)
            tunnel = self.patch_attr(main, "local_asset_public_url", return_value=public)
            await self.generate(self.finished, images=[
                {"url": data_url}, {"url": "http://127.0.0.1:3000/assets/reference.png"},
            ])
            locate.assert_called_once_with("/assets/reference.png")
            tunnel.assert_called_once_with("/assets/reference.png")
            self.assertFalse(uploaded[0][0].exists())
            self.assertTrue(local.exists())
        self.assertEqual(json.loads(self.requests[0].content)["image_urls"], [self.image, public])

    def test_model_and_duration_are_checked_against_documented_values(self):
        with self.assertRaises(HTTPException):
            api6789_video.video_model("kling-o3")
        with self.assertRaises(HTTPException):
            api6789_video.video_duration("seedance2.5", 5)
        self.assertEqual(api6789_video.catalog_model("Seedance2.5"), "seedance2.5")
        self.assertEqual(api6789_video.video_duration("Seedance2.5 线路1", 4), 4)
        self.assertEqual(api6789_video.video_duration("Seedance2.5（满血版）", 10), 10)
        self.assertEqual(api6789_video.video_model("muse-video"), "muse-video")
        self.assertEqual(api6789_video.video_duration("muse-video", 10), 10)
        with self.assertRaises(HTTPException):
            api6789_video.video_duration("muse-video", 5)
