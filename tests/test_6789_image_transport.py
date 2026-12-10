import asyncio
import json
import os
from pathlib import Path
import ssl
import tempfile
import unittest
from unittest.mock import patch

import httpx

import image_request_transport as transport
import main


class Image6789TransportTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = root.name
        self.calls = []

    def records(self):
        path = Path(self.root) / "logs" / "6789-image-requests.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]

    async def fake_server(self, respond):
        handlers = set()
        connection_count = 0

        async def serve(reader, writer):
            nonlocal connection_count
            connection_count += 1
            connection_id = connection_count
            task = asyncio.current_task()
            handlers.add(task)
            try:
                while header := await reader.readline():
                    method, path, version = header.decode().split()
                    headers = {}
                    while (line := await reader.readline()) not in {b"\r\n", b""}:
                        key, value = line.decode().split(":", 1)
                        headers[key.lower()] = value.strip()
                    await reader.readexactly(int(headers.get("content-length", 0)))
                    self.calls.append((connection_id, method, path, version, headers))
                    if await respond(writer, path):
                        break
            except (ConnectionError, asyncio.IncompleteReadError):
                pass
            finally:
                writer.close()
                handlers.discard(task)

        server = await asyncio.start_server(serve, "127.0.0.1", 0)

        async def cleanup():
            server.close()
            await server.wait_closed()
            pending = list(handlers)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)

        self.addAsyncCleanup(cleanup)
        return f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"

    async def test_http11_delayed_response_with_and_without_keepalive(self):
        async def respond(writer, _):
            await asyncio.sleep(0.2)
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")

        server = await self.fake_server(respond)
        for reuse, connections in (("0", 2), ("1", 1)):
            self.calls.clear()
            with patch.dict(os.environ, {"API_PROVIDER_API_6789_IMAGE_PROXY_MODE": "direct",
                                         "API6789_IMAGE_KEEPALIVE": reuse}):
                async with transport.image_client("api-6789", paid_6789=True, runtime_root=self.root) as client:
                    for _ in range(2):
                        res = await client.post(server, json={})
                        self.assertEqual(res.http_version, "HTTP/1.1")
                        self.assertEqual(res.json(), {})
            self.assertEqual(len({call[0] for call in self.calls}), connections)
        self.assertIn("await_headers", {row["phase"] for row in self.records()})
        self.assertEqual(sum(row["event"] == "completed" for row in self.records()), 4)

    async def test_disconnect_after_submission_and_truncated_body_do_not_repeat(self):
        async def respond(writer, path):
            if path.startswith("/partial"):
                writer.write(b"HTTP/1.1 200 OK\r\nX-Request-Id: provider-42\r\nContent-Length: 15\r\n\r\n{")
                await writer.drain()
            return True

        server = await self.fake_server(respond)
        sent = []
        with patch.dict(os.environ, {"API_PROVIDER_API_6789_IMAGE_PROXY_MODE": "direct"}):
            async with transport.image_client("api-6789", paid_6789=True, runtime_root=self.root, on_send=sent.append) as client:
                for path, phase in (("/disconnected", "await_headers"), ("/partial", "read_body")):
                    with self.assertRaises(transport.SubmissionError) as result:
                        await client.post(server + path + "?secret=private-query",
                                          headers={"Authorization": "Bearer private-key", "Idempotency-Key": "unused"},
                                          json={"prompt": "private-prompt"})
                    self.assertEqual(result.exception.submission_outcome, "UNKNOWN")
                    self.assertEqual(result.exception.phase, phase)
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(sent, [call[4]["x-xiaomei-request-id"] for call in self.calls])
        self.assertTrue(all("idempotency-key" not in call[4] for call in self.calls))
        log = self.records()
        self.assertNotIn("private-", str(log))
        self.assertEqual(log[-1]["http_status"], 200)
        self.assertEqual(log[-1]["upstream_request_id"], "provider-42")
        self.assertIn("RemoteProtocolError", log[-1]["exception_chain"])

    async def test_read_inactivity_is_distinct_from_total_timeout(self):
        async def respond(writer, path):
            if path == "/drip":
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n")
                for byte in b"1234":
                    await asyncio.sleep(0.4)
                    writer.write(bytes([byte]))
                    await writer.drain()
            else:
                await asyncio.sleep(1.4)
            return True

        server = await self.fake_server(respond)
        for path, read, total, text in (("/silent", "1", "3", "等待响应数据超时"),
                                         ("/drip", "2", "1", "单次请求总时限")):
            with patch.dict(os.environ, {"API_PROVIDER_API_6789_IMAGE_PROXY_MODE": "direct",
                                         "API6789_IMAGE_READ_TIMEOUT": read, "API6789_IMAGE_TOTAL_TIMEOUT": total}):
                async with transport.image_client("api-6789", paid_6789=True, runtime_root=self.root) as client:
                    with self.assertRaises(transport.SubmissionError) as result:
                        await client.post(server + path, json={})
                    self.assertEqual(result.exception.status_code, 504)
                    self.assertEqual(result.exception.submission_outcome, "UNKNOWN")
                    self.assertIn(text, result.exception.detail)
        self.assertEqual(len(self.calls), 2)

    async def test_connect_failure_and_ssl_read_are_distinct(self):
        for kind, expected in ((httpx.ConnectError, "NOT_SUBMITTED"), (httpx.ReadError, "UNKNOWN")):
            async def respond(request):
                raise kind("private-secret") from ssl.SSLError("[SSL: RECORD_LAYER_FAILURE] private-secret")
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as bare:
                client = transport.Image6789Client(bare, "api-6789", "inherit", self.root, "", None)
                with self.assertRaises(transport.SubmissionError) as result:
                    await client.post("https://fake.invalid", json={})
                self.assertEqual(result.exception.submission_outcome, expected)
        self.assertIn("[SSL: RECORD_LAYER_FAILURE]", str(self.records()))
        self.assertNotIn("private-secret", str(self.records()))

    async def test_route_is_per_provider_and_ignores_env_for_overrides(self):
        settings = {
            "HTTPS_PROXY": "http://environment.invalid:3210", "NO_PROXY": "",
            "API_PROVIDER_API_6789_IMAGE_PROXY_MODE": "direct",
            "API_PROVIDER_OTHER_IMAGE_PROXY_MODE": "proxy",
            "API_PROVIDER_OTHER_IMAGE_PROXY_URL": "http://another.invalid:3211",
        }
        with patch.dict(os.environ, settings):
            for provider, mode, expected in (("api-6789", "direct", "direct"), ("other", "proxy", "proxy"),
                                             ("comfly", "inherit", "proxy")):
                actual, options = transport.proxy_options(provider)
                self.assertEqual(actual, mode)
                async with httpx.AsyncClient(**options) as client:
                    self.assertEqual(transport.network_diagnostics.request_proxy(client, "https://fixture.invalid"), expected)

    async def test_default_slot_is_shared_between_clients_and_released_on_timeout(self):
        entered = asyncio.Event()
        release = asyncio.Event()
        calls = []

        async def handle(request):
            calls.append(request.url.path)
            entered.set()
            await release.wait()
            return httpx.Response(200, json={})

        with patch.dict(os.environ, {"API6789_IMAGE_CONCURRENCY": "1", "API6789_IMAGE_QUEUE_TIMEOUT": "1"}):
            async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as bare:
                one = transport.Image6789Client(bare, "api-6789", "inherit", self.root, "", None)
                two = transport.Image6789Client(bare, "api-6789-copy", "inherit", self.root, "", None)
                first = asyncio.create_task(one.post("https://fake.invalid/first"))
                await entered.wait()
                try:
                    with self.assertRaises(transport.SubmissionError) as result:
                        await two.post("https://fake.invalid/queue-timeout")
                    self.assertEqual(result.exception.submission_outcome, "NOT_SUBMITTED")
                    self.assertEqual(result.exception.phase, "queue")
                finally:
                    release.set()
                    await first
                await two.post("https://fake.invalid/after-slot")
        self.assertEqual(calls, ["/first", "/after-slot"])

    async def test_existing_submit_then_use_documented_get_receipt(self):
        provider = {"id": "api-6789", "base_url": "https://www.6789api.top", "protocol": "openai"}
        calls = []

        async def handle(request):
            calls.append((request.method, request.url.path))
            if request.method == "POST":
                return httpx.Response(202, json={"id": "task-6789", "status": "queued"})
            return httpx.Response(200, json={"status": "completed", "data": [{"url": "https://img.invalid/result.png"}]})

        original_client = httpx.AsyncClient
        with patch.object(main, "get_api_provider", return_value=provider), \
             patch.object(main, "api_headers", return_value={}), patch.object(main, "RUNTIME_ROOT", self.root), \
             patch.object(main.httpx, "AsyncClient", side_effect=lambda **kwargs: original_client(
                 transport=httpx.MockTransport(handle), **kwargs)):
            image, _ = await main.generate_ai_image("test", "1024x1024", "", "gpt-image-2", provider_id=provider["id"])
        self.assertEqual(image["value"], "https://img.invalid/result.png")
        self.assertEqual(calls, [("POST", "/v1/images/generations"), ("GET", "/v1/images/generations/task-6789")])

    async def test_gemini_transport_retries_cannot_repeat_a_6789_post(self):
        provider = {"id": "api-6789", "base_url": "https://www.6789api.top", "protocol": "gemini"}
        calls = []

        async def handle(request):
            calls.append(request.method)
            raise httpx.ReadTimeout("timed out")

        original_client = httpx.AsyncClient
        with patch.object(main, "get_api_provider", return_value=provider), \
             patch.object(main, "api_headers", return_value={}), patch.object(main, "RUNTIME_ROOT", self.root), \
             patch.object(main, "GEMINI_IMAGE_TRANSPORT_RETRIES", 2), \
             patch.object(main.httpx, "AsyncClient", side_effect=lambda **kwargs: original_client(
                 transport=httpx.MockTransport(handle), **kwargs)):
            with self.assertRaises(transport.SubmissionError) as result:
                await main.generate_ai_image("test", "1024x1024", "", "nano-banana-2.1", provider_id=provider["id"])
        self.assertEqual(result.exception.submission_outcome, "UNKNOWN")
        self.assertEqual(calls, ["POST"])

    async def test_restart_preserves_dispatched_request_without_resubmitting(self):
        task_store = Path(self.root) / "tasks.json"
        records = {
            "queued": {"id": "queued", "status": "queued", "image_submission_request_id": ""},
            "sent": {"id": "sent", "status": "running", "image_submission_request_id": "xiaomei-before-restart"},
            "legacy": {"id": "legacy", "status": "running", "provider_id": "api-6789", "type": "online-image"},
        }
        with patch.multiple(main, CANVAS_TASKS={}, CANVAS_TASKS_FILE=str(task_store)), \
             patch.object(main, "_read_canvas_task_store_entries", return_value=records):
            task_store.touch()
            main.load_canvas_task_store()
            sent = await main.get_canvas_image_task("sent")
            queued = await main.get_canvas_image_task("queued")
            legacy = await main.get_canvas_image_task("legacy")
        self.assertEqual(sent["status"], "unknown")
        self.assertEqual(sent["request_id"], "xiaomei-before-restart")
        self.assertIn("可能已处理并扣费", sent["error"])
        self.assertEqual(queued["status"], "failed")
        self.assertEqual(legacy["submission_outcome"], "UNKNOWN")
