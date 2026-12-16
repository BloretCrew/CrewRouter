# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Blora Agent contributors

"""Client for an already-running loopback Blora daemon."""

from __future__ import annotations

import http.client
import json
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Iterator, Optional

from .client import BloraError

_MAX_RESPONSE = 32 * 1024 * 1024
_MAX_FRAME = 8 * 1024 * 1024


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args: Any, **_kwargs: Any) -> None:
        return None


def _http_error(error: urllib.error.HTTPError) -> BloraError:
    error.close()
    return BloraError(f"daemon request failed (HTTP {error.code})", {"status": error.code})


class DaemonAgent:
    """HTTP/SSE client for a local Blora daemon; closing it never stops the daemon."""

    def __init__(self, endpoint: str, token: str) -> None:
        try:
            parsed = urllib.parse.urlsplit(endpoint)
            port = parsed.port
        except (ValueError, TypeError, AttributeError) as error:
            raise BloraError("invalid local daemon loopback endpoint") from error
        if (parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "::1"}
                or not port or parsed.username is not None or parsed.password is not None or parsed.path not in {"", "/"}
                or parsed.query or parsed.fragment):
            raise BloraError("local daemon endpoint must be an HTTP loopback origin with an explicit port")
        if (not isinstance(token, str) or not token or len(token) > 4096
                or any(c.isspace() or ord(c) < 33 or ord(c) > 126 for c in token)):
            raise BloraError("invalid local daemon token")
        host = f"[{parsed.hostname}]" if parsed.hostname and ":" in parsed.hostname else parsed.hostname
        self._origin = f"http://{host}:{port}"
        self._token = token
        self._closed = False
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
        health = self._json("/health", authenticated=False)
        required = {"sessions.read", "sessions.create", "runs.status", "events.history"}
        if not isinstance(health, dict):
            raise BloraError("invalid Blora daemon health response")
        capabilities = health.get("capabilities")
        if (not isinstance(capabilities, list) or not all(isinstance(item, str) for item in capabilities)
                or not required.issubset(capabilities)
                or health.get("service") != "blora-daemon" or health.get("protocol_version") != 1
                or health.get("status") != "ready"):
            raise BloraError("incompatible Blora daemon protocol or capabilities")
        self.capabilities = frozenset(capabilities)
        self.list_sessions()

    @classmethod
    def connect(cls, *, endpoint: str, token: str) -> "DaemonAgent":
        return cls(endpoint, token)

    def _request(self, path: str, method: str = "GET", body: Any = None, timeout: float = 10,
                 authenticated: bool = True) -> bytes:
        if self._closed:
            raise BloraError("daemon connection is closed")
        data = None if body is None else json.dumps(body).encode()
        headers = {"Accept": "application/json, text/event-stream"}
        if authenticated:
            headers["Authorization"] = f"Bearer {self._token}"
        if data is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self._origin + path, data=data, headers=headers, method=method)
        try:
            with self._opener.open(request, timeout=timeout) as response:
                payload = response.read(_MAX_RESPONSE + 1)
                if len(payload) > _MAX_RESPONSE:
                    raise BloraError("daemon response exceeds size limit")
                return payload
        except urllib.error.HTTPError as error:
            raise _http_error(error) from error
        except (OSError, http.client.HTTPException) as error:
            raise BloraError("daemon connection failed") from error

    def _json(self, path: str, method: str = "GET", body: Any = None, authenticated: bool = True) -> Any:
        try:
            return json.loads(self._request(path, method, body, authenticated=authenticated))
        except (json.JSONDecodeError, UnicodeDecodeError) as error:
            raise BloraError("invalid daemon JSON response") from error

    @staticmethod
    def _segment(value: str) -> str:
        if (not isinstance(value, str) or not value or value in {".", ".."}
                or any(ord(char) < 32 or ord(char) == 127 for char in value)
                or "/" in value or "\\" in value):
            raise BloraError("invalid daemon path identifier")
        return urllib.parse.quote(value, safe="")

    def list_sessions(self) -> list[dict[str, Any]]:
        result = self._json("/api/sessions")
        if not isinstance(result, list):
            raise BloraError("invalid daemon session list response")
        return result

    def create_session(self, *, title: Optional[str] = None, workspace: Optional[str] = None,
                       mode: Optional[str] = None) -> "DaemonSession":
        result = self._json("/api/sessions", "POST", {"title": title, "workspace": workspace, "mode": mode})
        if not isinstance(result, dict) or not isinstance(result.get("id"), str):
            raise BloraError("invalid daemon session creation response")
        return DaemonSession(self, result["id"])

    def open_session(self, session_id: str) -> "DaemonSession":
        session = DaemonSession(self, session_id)
        session.snapshot()
        return session

    def list_approvals(self, session_id: str) -> list[dict[str, Any]]:
        return self._json(f"/api/approvals?session={self._segment(session_id)}")

    def resolve_approval(self, approval_id: str, allow: bool) -> dict[str, Any]:
        if type(allow) is not bool:
            raise BloraError("approval decision must be a boolean")
        approval = self._segment(approval_id)
        return self._json(f"/api/approvals/{approval}/resolve", "POST", {"allow": allow})

    def close(self) -> None:
        self._closed = True
        self._token = ""

    def __enter__(self) -> "DaemonAgent":
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()


class DaemonSession:
    def __init__(self, agent: DaemonAgent, session_id: str) -> None:
        self.agent = agent
        self.id = session_id
        self._path = f"/api/sessions/{agent._segment(session_id)}"

    def snapshot(self) -> dict[str, Any]:
        return self.agent._json(self._path)

    def run(self, prompt: str, *, request_id: Optional[str] = None) -> "DaemonRun":
        request_id = request_id or str(uuid.uuid4())
        self.agent._segment(request_id)
        run = DaemonRun(self, request_id)
        self.agent._json(self._path + "/runs", "POST", {"request_id": request_id, "prompt": prompt})
        return run

    def run_by_request_id(self, request_id: str) -> "DaemonRun":
        return DaemonRun(self, request_id)

    def cancel_active_run(self) -> dict[str, Any]:
        return self.agent._json(self._path + "/cancel", "POST", {})

    def answer_input(self, request_id: str, answer: Optional[str]) -> dict[str, Any]:
        return self.agent._json(self._path + "/input", "POST", {"request_id": request_id, "answer": answer})

    def list_inputs(self) -> list[dict[str, Any]]:
        snapshot = self.snapshot()
        if not isinstance(snapshot, dict) or "pending_input" not in snapshot:
            raise BloraError("daemon did not provide input state")
        pending = snapshot["pending_input"]
        if pending is None:
            return []
        if not isinstance(pending, dict) or not isinstance(pending.get("request_id"), str):
            raise BloraError("invalid daemon input state")
        return [pending]

    def events(self, *, after: int = 0) -> Iterator[dict[str, Any]]:
        if type(after) is not int or not 0 <= after < 2**64:
            raise BloraError("invalid daemon event cursor")
        cursor = after
        failures = 0
        while not self.agent._closed:
            try:
                request = urllib.request.Request(
                    self.agent._origin + f"{self._path}/events?after={cursor}",
                    headers={"Accept": "text/event-stream", "Authorization": f"Bearer {self.agent._token}"},
                )
                with self.agent._opener.open(request, timeout=10) as response:
                    if response.headers.get_content_type() != "text/event-stream":
                        raise BloraError("expected daemon SSE stream")
                    frame: list[str] = []
                    size = 0
                    while not self.agent._closed:
                        raw = response.readline(_MAX_FRAME + 1)
                        if not raw:
                            break
                        size += len(raw)
                        if size > _MAX_FRAME:
                            raise BloraError("daemon SSE frame exceeds size limit")
                        line = raw.decode("utf-8").rstrip("\r\n")
                        if line:
                            if line.startswith("data:"):
                                value = line[5:]
                                frame.append(value[1:] if value.startswith(" ") else value)
                            continue
                        data = "\n".join(frame)
                        frame.clear()
                        size = 0
                        if not data:
                            continue
                        event = json.loads(data)
                        if not isinstance(event, dict):
                            raise BloraError("invalid daemon SSE event")
                        if event.get("type") == "snapshot":
                            if isinstance(event.get("payload"), dict) and event["payload"].get("cursor_reset"):
                                raise BloraError("daemon no longer recognizes the event cursor")
                            continue
                        if event.get("type") == "heartbeat":
                            failures = 0
                            continue
                        if event.get("type") == "resync_required":
                            break
                        sequence = event.get("sequence")
                        if type(sequence) is not int or sequence != cursor + 1:
                            break
                        cursor = sequence
                        failures = 0
                        yield event
            except urllib.error.HTTPError as error:
                raise _http_error(error) from error
            except (ValueError, UnicodeError) as error:
                raise BloraError("invalid daemon SSE frame") from error
            except (OSError, http.client.HTTPException):
                if self.agent._closed:
                    return
            while not self.agent._closed:
                try:
                    page = self._history(cursor)
                except BloraError as error:
                    if not isinstance(error.__cause__, (OSError, http.client.HTTPException)) or error.data:
                        raise
                    break
                if (not isinstance(page, dict) or page.get("after") != cursor or type(page.get("has_more")) is not bool
                        or not isinstance(page.get("events"), list) or len(page["events"]) > 100
                        or page.get("next_after") != cursor + len(page["events"]) or (page["has_more"] and not page["events"])):
                    raise BloraError("invalid daemon event history page")
                for event in page["events"]:
                    if not isinstance(event, dict) or type(event.get("sequence")) is not int or event["sequence"] != cursor + 1:
                        raise BloraError("gap in daemon event history")
                    if self.agent._closed:
                        return
                    cursor = event["sequence"]
                    failures = 0
                    yield event
                if not page["has_more"]:
                    break
            if self.agent._closed:
                return
            failures += 1
            if failures > 5:
                raise BloraError("unable to resume daemon event stream")
            time.sleep(0.25 * failures)

    def _history(self, after: int) -> dict[str, Any]:
        return self.agent._json(f"{self._path}/events/history?after={after}&limit=100")


class DaemonRun:
    TERMINAL = {"succeeded", "failed", "cancelled", "interrupted"}

    def __init__(self, session: DaemonSession, request_id: str) -> None:
        self.session = session
        self.request_id = request_id

    def status(self) -> dict[str, Any]:
        result = self.session.agent._json(f"{self.session._path}/runs/{self.session.agent._segment(self.request_id)}")
        if not isinstance(result, dict) or not isinstance(result.get("status"), str):
            raise BloraError("invalid daemon run status")
        return result

    def wait(self, timeout: float = 300) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            result = self.status()
            if result.get("status") in self.TERMINAL:
                return result
            if result.get("status") != "running":
                raise BloraError("unknown daemon run status")
            if time.monotonic() >= deadline:
                raise BloraError("daemon run wait timed out")
            time.sleep(0.25)
