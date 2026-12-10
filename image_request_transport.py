"""Network route selection and paid image POST handling for 6789API."""

import asyncio
from contextlib import asynccontextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
import re
from threading import Lock
from time import monotonic
from urllib.parse import urlsplit
from uuid import uuid4
from weakref import WeakValueDictionary

import anyio
from fastapi import HTTPException
import httpx

import network_diagnostics


def proxy_options(provider_id):
    prefix = "API_PROVIDER_" + re.sub(r"[^A-Z0-9]", "_", str(provider_id or "").upper())
    mode = os.getenv(f"{prefix}_IMAGE_PROXY_MODE", "inherit").strip().lower() or "inherit"
    if mode == "inherit":
        return mode, {}
    if mode not in {"proxy", "direct"}:
        raise HTTPException(400, f"{prefix}_IMAGE_PROXY_MODE 只接受 inherit、direct 或 proxy。")
    try:
        verify = httpx.create_ssl_context(trust_env=True)
    except (OSError, ValueError) as exc:
        network_diagnostics.log_net_error("生图证书初始化失败", exc)
        raise HTTPException(500, "无法初始化生图证书，请核对 SSL_CERT_FILE 和 SSL_CERT_DIR。") from None
    options = {"trust_env": False, "verify": verify}
    if mode == "proxy":
        value = os.getenv(f"{prefix}_IMAGE_PROXY_URL", "").strip()
        try:
            proxy = urlsplit(value)
            if proxy.scheme not in {"http", "https"} or not proxy.hostname or proxy.port == 0:
                raise ValueError
            if proxy.path not in {"", "/"} or proxy.query or proxy.fragment:
                raise ValueError
            options["proxy"] = httpx.Proxy(value)
        except (ValueError, httpx.InvalidURL):
            raise HTTPException(400, f"请为 {prefix}_IMAGE_PROXY_URL 填写有效的 HTTP 或 HTTPS 代理地址。") from None
    return mode, options


def _setting(name, default, minimum, maximum, convert=float):
    try:
        return max(minimum, min(maximum, convert(os.getenv("API6789_IMAGE_" + name, "") or default)))
    except (TypeError, ValueError):
        return default


def _connection_settings():
    return (
        httpx.Timeout(
            connect=_setting("CONNECT_TIMEOUT", 20, 1, 120),
            read=_setting("READ_TIMEOUT", 1800, 1, 1800),
            write=_setting("WRITE_TIMEOUT", 120, 1, 600),
            pool=_setting("POOL_TIMEOUT", 20, 1, 120),
        ),
        _setting("TOTAL_TIMEOUT", 2100, 1, 2100),
        _setting("QUEUE_TIMEOUT", 1800, 1, 1800),
        _setting("CONCURRENCY", 1, 1, 8, int),
        os.getenv("API6789_IMAGE_KEEPALIVE", "").strip().lower() in {"1", "true", "yes", "on"},
    )


_SLOTS = WeakValueDictionary()
_LOG_LOCK = Lock()
_PAID_POST = ContextVar("6789_image_post", default=False)
logging.getLogger("httpx").addFilter(lambda _: not _PAID_POST.get())
# Exception strings may contain an entire URL, credentials, or server input.
_SAFE_MESSAGES = (
    "All connection attempts failed",
    "Server disconnected without sending a response.",
    "peer closed connection without sending complete message body",
    "Connection reset by peer",
    "Connection refused",
    "timed out",
)
_SSL_REASON = re.compile(r"^\[SSL: ([A-Z0-9_]{1,64})\]")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}\Z")


def safe_request_id(value, credentials=()):
    value = str(value or "").strip()
    if _ID.fullmatch(value) and not value.lower().startswith(("sk-", "bearer")):
        if not any(secret and secret in value for secret in credentials):
            return value
    return ""


def _log(path, **fields):
    entry = {"timestamp": datetime.now(timezone.utc).isoformat(), **fields}
    try:
        with _LOG_LOCK:
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(entry, ensure_ascii=False, separators=(",", ":")) + "\n")
    except OSError as exc:
        network_diagnostics.log_net_error("6789API 生图诊断日志写入失败", exc)


class SubmissionError(HTTPException):
    def __init__(self, request_id, upstream_id, phase, reason, *, unknown, status_code=502):
        self.request_id = request_id
        self.upstream_request_id = upstream_id
        self.submission_outcome = "UNKNOWN" if unknown else "NOT_SUBMITTED"
        reference = f"请求编号 {request_id}。" + (f"平台请求编号 {upstream_id}。" if upstream_id else "")
        if unknown:
            detail = f"6789API 生图结果未知（UNKNOWN）。{reason}。平台可能已处理并扣费，请先在平台后台核对。{reference}"
        else:
            detail = f"6789API 生图请求未提交。{reason}。{reference}"
        self.phase = phase
        super().__init__(status_code=status_code, detail=detail, headers={
            "X-Xiaomei-Submission-Outcome": self.submission_outcome,
            "X-Xiaomei-Request-ID": request_id,
        })


_ERROR_REASONS = {
    httpx.ConnectTimeout: "建立连接超时",
    httpx.ConnectError: "建立连接失败",
    httpx.ProxyError: "代理连接失败",
    httpx.PoolTimeout: "等待 HTTP 连接池超时",
    httpx.ReadTimeout: "等待响应数据超时",
    httpx.WriteTimeout: "发送请求数据超时",
    httpx.RemoteProtocolError: "连接在返回完整响应前中断",
    httpx.ReadError: "读取响应时连接中断",
    httpx.WriteError: "发送请求时连接中断",
    httpx.DecodingError: "响应数据损坏",
    TimeoutError: "达到单次请求总时限",
}


class Image6789Client:
    def __init__(self, client, provider_id, proxy_mode, runtime_root, binding_id, on_send):
        self.client = client
        self.provider_id = provider_id
        self.proxy_mode = proxy_mode
        self.log_path = Path(runtime_root) / "logs" / "6789-image-requests.jsonl"
        self.binding_id = safe_request_id(binding_id)
        self.on_send = on_send
        self.timeout, self.total, self.queue, limit, self.keepalive = _connection_settings()
        loop = asyncio.get_running_loop()
        self.slot = _SLOTS.setdefault((loop, limit), asyncio.Semaphore(limit))
        self.limit = limit
        self.last_request = None

    def __getattr__(self, name):
        return getattr(self.client, name)

    async def request(self, method, url, **kwargs):
        if method.upper() == "POST":
            return await self.post(url, **kwargs)
        return await self.client.request(method, url, **kwargs)

    async def post(self, url, **kwargs):
        async with self.stream("POST", url, **kwargs) as response:
            await response.aread()
        return response

    @asynccontextmanager
    async def stream(self, method, url, **kwargs):
        headers = httpx.Headers(kwargs.pop("headers", None))
        headers.pop("Idempotency-Key", None)
        request_id = f"xiaomei-{uuid4().hex}"
        headers["X-Xiaomei-Request-ID"] = request_id
        credentials = tuple(value.split()[-1] for key in ("Authorization", "X-API-Key", "X-Goog-Api-Key", "Api-Key")
                            if (value := headers.get(key, "").strip()))
        route = "proxy" if self.proxy_mode == "proxy" else network_diagnostics.request_proxy(self.client, url)
        phase, upstream_id, sent = "queue", "", False
        status, version = None, ""
        started = monotonic()
        request_started = None

        def log(event, **extra):
            _log(self.log_path, request_id=request_id, upstream_request_id=upstream_id,
                 client_request_id=self.binding_id, provider_id=self.provider_id,
                 origin=network_diagnostics.http_origin(url), proxy_mode=self.proxy_mode,
                 proxy_route=route, phase=phase, event=event, http_status=status, http_version=version,
                 elapsed_ms=round((monotonic() - started) * 1000),
                 request_elapsed_ms=round((monotonic() - request_started) * 1000) if request_started is not None else None,
                 **extra)

        def fail(reason, unknown, *, timeout=False):
            return SubmissionError(request_id, upstream_id, phase, reason, unknown=unknown,
                                   status_code=504 if timeout else 502)

        trace_phases = {
            "connect_tcp": "connect", "start_tls": "tls",
            "send_request_headers": "send_headers", "send_request_body": "send_body",
            "receive_response_headers": "await_headers",
        }
        proxy_tunnel = False

        async def trace(name, info):
            nonlocal phase, sent, proxy_tunnel
            _, operation, state = name.rsplit(".", 2)
            if operation == "send_request_headers" and state == "started":
                proxy_tunnel = getattr(info.get("request"), "method", None) == b"CONNECT"
                if not proxy_tunnel and not sent:
                    sent = True
                    if self.on_send:
                        self.on_send(request_id)
            if operation == "start_tls" and state == "started":
                proxy_tunnel = False
            if state == "started" and operation in trace_phases:
                phase = "proxy_tunnel" if proxy_tunnel else trace_phases[operation]
                log("started")

        log("queued", timeout={**self.timeout.as_dict(), "total": self.total, "queue": self.queue},
            concurrency=self.limit, keepalive=self.keepalive)
        acquired = False
        log_token = _PAID_POST.set(True)
        try:
            with anyio.fail_after(self.queue):
                await self.slot.acquire()
                acquired = True
            phase = "open_connection"
            request_started = monotonic()
            log("started")
            with anyio.fail_after(self.total):
                async with self.client.stream(
                    method, url, **kwargs, headers=headers, timeout=self.timeout,
                    extensions={"trace": trace}, follow_redirects=False,
                ) as response:
                    phase = "read_body"
                    status = response.status_code
                    version = response.http_version
                    upstream_id = next((identifier for key in ("x-request-id", "x-upstream-request-id",
                                        "x-6789-request-id", "request-id", "openai-request-id")
                                        if (identifier := safe_request_id(response.headers.get(key), credentials))), "")
                    self.last_request = (request_id, upstream_id, route, url, started, status, version)
                    log("response_headers")
                    if status >= 500 or status in {408, 499} or 300 <= status < 400:
                        raise fail(f"平台返回 HTTP {status}，无法确认执行结果", True)
                    yield response
                    phase = "response_complete"
                    log("completed")
                    network_diagnostics.record_image_check(
                        self.provider_id, "provider", "ok" if response.is_success else "error",
                        "generation_response" if response.is_success else f"http_{status}",
                        url=url, started=started, proxy_route=route,
                    )
        except SubmissionError as exc:
            log("unknown", outcome=exc.submission_outcome)
            network_diagnostics.record_image_check(self.provider_id, "provider", "error",
                f"http_{status}", url=url, started=started, proxy_route=route)
            raise
        except (httpx.RequestError, TimeoutError, OSError) as exc:
            pre_submit = isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout,
                                         httpx.ProxyError, httpx.LocalProtocolError, httpx.UnsupportedProtocol))
            unknown = sent or status is not None or (not pre_submit and phase not in {
                "queue", "connect", "tls", "proxy_tunnel",
            })
            chain, messages = network_diagnostics.safe_exception_details(exc, _SAFE_MESSAGES, _SSL_REASON)
            code = network_diagnostics.error_code(exc)
            if phase == "queue":
                reason = "等待 6789API 生图并发名额超时"
            elif code == "tls" or any(message.startswith("[SSL:") for message in messages):
                reason = "收发请求时 TLS 连接中断" if unknown else "建立 TLS 安全连接失败"
                code = "tls"
            else:
                reason = next((label for error_type, label in _ERROR_REASONS.items() if isinstance(exc, error_type)),
                              "连接未返回完整响应" if unknown else "建立请求连接时发生错误")
            error = fail(reason, unknown, timeout=isinstance(exc, (TimeoutError, httpx.TimeoutException)))
            log("error", exception_chain=chain, exception_messages=messages, outcome=error.submission_outcome)
            network_diagnostics.record_image_check(self.provider_id, "provider", "error",
                code, url=url, started=started, proxy_route=route)
            raise error from exc
        except asyncio.CancelledError:
            log("cancelled", outcome="UNKNOWN" if sent or status is not None else "NOT_SUBMITTED")
            raise
        finally:
            _PAID_POST.reset(log_token)
            if acquired:
                self.slot.release()

    def response_error(self, phase, reason, cause):
        request_id, upstream_id, route, url, started, status, version = self.last_request
        chain, messages = network_diagnostics.safe_exception_details(cause, _SAFE_MESSAGES, _SSL_REASON)
        _log(self.log_path, request_id=request_id, upstream_request_id=upstream_id,
             client_request_id=self.binding_id, provider_id=self.provider_id, proxy_mode=self.proxy_mode,
             proxy_route=route, origin=network_diagnostics.http_origin(url), phase=phase, event="error",
             http_status=status, http_version=version, elapsed_ms=round((monotonic() - started) * 1000),
             outcome="UNKNOWN", exception_chain=chain, exception_messages=messages)
        if phase == "decode":
            network_diagnostics.record_image_check(
                self.provider_id, "provider", "error", "invalid_generation_response",
                url=url, started=started, proxy_route=route,
            )
        return SubmissionError(request_id, upstream_id, phase, reason, unknown=True)


@asynccontextmanager
async def image_client(provider_id, *, paid_6789=False, runtime_root=None, binding_id="", on_send=None, **options):
    mode, proxy = proxy_options(provider_id)
    if paid_6789:
        _, _, _, limit, keepalive = _connection_settings()
        options.update(http1=True, http2=False, follow_redirects=False, limits=httpx.Limits(
            max_connections=limit, max_keepalive_connections=limit if keepalive else 0,
        ))
    try:
        client = httpx.AsyncClient(**options, **proxy)
    except (ValueError, OSError, ImportError) as exc:
        if not paid_6789 and mode == "inherit":
            raise
        network_diagnostics.log_net_error("生图 HTTP 客户端配置失败", exc)
        raise HTTPException(500, "无法初始化生图连接，请核对配置的代理地址和证书路径。") from None
    async with client:
        if paid_6789:
            yield Image6789Client(client, provider_id, mode, runtime_root, binding_id, on_send)
        else:
            yield client
