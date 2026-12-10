import asyncio
import json
import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

import httpx
from websockets.asyncio.client import connect

import main


class CanvasShareGatewayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        root = Path(workspace.name)
        (root / "canvases").mkdir()
        paths = patch.multiple(
            main,
            DATA_DIR=str(root),
            CANVAS_DIR=str(root / "canvases"),
            CANVAS_SHARES_FILE=str(root / "canvas_shares.json"),
            CANVAS_SHARE_GATEWAYS={},
        )
        paths.start()
        self.addCleanup(paths.stop)
        self.addAsyncCleanup(main.stop_canvas_share_services)
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.addCleanup(listener.close)
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        self.port = listener.getsockname()[1]
        self.host = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=main.app),
            base_url=f"http://127.0.0.1:{self.port}",
        )
        self.addAsyncCleanup(self.host.aclose)
        self.canvas = main.new_canvas("共享画布", kind="smart")
        self.share_path = f"/api/canvases/{self.canvas['id']}/shares"

    async def test_lan_invite_uses_a_restricted_listener_on_the_app_port(self):
        with patch.object(main, "_share_local_lan_host", return_value="127.0.0.2"):
            result = await self.host.post(self.share_path, json={"mode": "lan"})
        self.assertEqual(result.status_code, 200, result.text)
        share = result.json()["share"]
        self.assertEqual(urlsplit(share["url"]).netloc, f"127.0.0.2:{self.port}")

        await main._start_canvas_share_gateway()
        await main._stop_canvas_share_tunnel()
        async with httpx.AsyncClient(follow_redirects=True, trust_env=False) as guest:
            page = await guest.get(share["url"])
            self.assertEqual(page.status_code, 200)
            self.assertEqual(page.url.path, "/static/smart-canvas.html")
            canvas = await guest.get(page.url.join(f"/api/canvases/{self.canvas['id']}"))
            self.assertEqual(canvas.json()["canvas"]["title"], "共享画布")
            self.assertEqual((await guest.get(page.url.join("/api/providers"))).status_code, 404)

            socket_url = f"ws://127.0.0.2:{self.port}/ws/canvas-collab/{self.canvas['id']}?client_id=lan-test"
            cookie = guest.cookies[main.CANVAS_SHARE_COOKIE]
            desktop_agent = "小美画布".encode("utf-8").decode("latin-1")
            async with connect(
                socket_url, additional_headers={"Cookie": f"{main.CANVAS_SHARE_COOKIE}={cookie}"},
                user_agent_header=desktop_agent, proxy=None,
            ) as connection:
                presence = json.loads(await asyncio.wait_for(connection.recv(), 2))
                self.assertEqual(presence["type"], "collab_snapshot")
                self.assertEqual(presence["self_id"], "lan-test")

            revoked = await self.host.post(f"/api/canvas-shares/{share['share_id']}/revoke")
            self.assertEqual(revoked.status_code, 200)
            self.assertEqual((await guest.get(share["url"])).status_code, 404)

    async def test_lan_invite_is_not_created_without_a_lan_address(self):
        with patch.object(main, "_share_local_lan_host", return_value=""):
            result = await self.host.post(self.share_path, json={"mode": "lan"})
        self.assertEqual(result.status_code, 503)
        self.assertIn("找不到可用的局域网地址", result.json()["detail"])
        self.assertEqual((await self.host.get(self.share_path)).json()["shares"], [])
