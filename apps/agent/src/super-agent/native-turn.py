#!/usr/bin/python3 -I
"""Single offline turn. Only run inside the isolated Linux worker."""
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
from contextlib import closing
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread


def require(ok):
    if not ok:
        raise ValueError("Unexpected native response")


def text_stream(data):
    # Buffer the complete reply. A late tool event invalidates all earlier text.
    events = []
    for block in data.decode("utf-8").replace("\r\n", "\n").strip().split("\n\n"):
        lines = block.split("\n")
        require(len(lines) in (1, 2) and lines[-1].startswith("data:"))
        event = json.loads(lines[-1][5:])
        if len(lines) == 2:
            require(lines[0].startswith("event:") and lines[0][6:].strip() == event["type"])
        require(len(events) < 8192)
        events.append(event)
    require(events)
    text = []
    if role == "samples":
        for i, event in enumerate(events):
            candidate, = event["candidates"]
            require(candidate.get("finishReason") == ("STOP" if i == len(events) - 1 else None))
            content = candidate["content"]
            require(content["role"] == "model")
            for part in content["parts"]:
                require(set(part) == {"text"})
                text.append(part["text"])
    elif role == "implementation":
        for index, event in enumerate(events):
            kind = event["type"]
            if kind in ("response.created", "response.in_progress", "response.completed"):
                response = event["response"]
                require(response["model"] == model)
                if kind == "response.completed":
                    require(index == len(events) - 1 and response["status"] == "completed")
                    item, = response["output"]
                    require(item["type"] == "message" and item["role"] == "assistant")
                    require(all(p["type"] == "output_text" for p in item["content"]))
                    require("".join(p["text"] for p in item["content"]) == "".join(text))
                else:
                    require(not response.get("output"))
            elif kind in ("response.output_item.added", "response.output_item.done"):
                item = event["item"]
                require(item["type"] == "message" and item["role"] == "assistant")
                require(all(p["type"] == "output_text" for p in item["content"]))
            elif kind in ("response.content_part.added", "response.content_part.done"):
                require(event["part"]["type"] == "output_text")
            elif kind == "response.output_text.delta":
                text.append(event["delta"])
            else:
                require(kind == "response.output_text.done")
        require(events[-1]["type"] == "response.completed")
    else:
        require(events[0]["type"] == "message_start" and events[-1]["type"] == "message_stop")
        require(events[-2]["type"] == "message_delta" and events[-2]["delta"]["stop_reason"] == "end_turn")
        for index, event in enumerate(events):
            kind = event["type"]
            if kind == "message_start":
                require(index == 0)
                require(event["message"]["model"] == model and not event["message"]["content"])
            elif kind == "content_block_start":
                block = event["content_block"]
                require(block["type"] == "text")
                text.append(block["text"])
            elif kind == "content_block_delta":
                require(event["delta"]["type"] == "text_delta")
                text.append(event["delta"]["text"])
            elif kind == "message_delta":
                require(index == len(events) - 2 and event["delta"]["stop_reason"] == "end_turn")
            elif kind == "message_stop":
                require(index == len(events) - 1)
            else:
                require(kind in ("content_block_stop", "ping"))
    answer = "".join(text)
    require(answer.strip() and len(answer.encode("utf-16-le")) <= 16384)
    # Re-encode parsed objects so both consumers see the same keys and framing.
    def frame(event):
        prefix = "" if role == "samples" else "event: " + event["type"] + "\n"
        return prefix + "data: " + json.dumps(event, allow_nan=False) + "\n\n"
    return answer, "".join(map(frame, events)).encode()


class Gate(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        path = self.path.split("?")[0]
        count = role == "integration" and path == "/v1/messages/count_tokens"
        # agy can ask for a separate Flash Lite generation before its main turn.
        samples = (role == "samples" and "flash-lite:" not in path and
                   re.fullmatch(r"/v1beta/models/[a-zA-Z0-9._-]+:streamGenerateContent", path))
        if not (count or samples or (role == "integration" and path == "/v1/messages")
                or (role == "implementation" and path == "/v1/responses")):
            self.send_error(404)
            return
        try:
            require(not self.server.failed)
            if not count:
                require(self.server.answer is None)
            size = int(self.headers["Content-Length"])
            require(0 < size <= 1024 * 1024)
            payload = self.rfile.read(size)
            require(len(payload) == size)
            with closing(HTTPConnection("127.0.0.1", port, timeout=46)) as conn:
                conn.request("POST", self.path, payload, {"Content-Type": "application/json"})
                response = conn.getresponse()
                require(response.status == 200)
                data = response.read(1048577)
                require(len(data) <= 1048576)
            if count:
                tokens = json.loads(data)["input_tokens"]
                require(type(tokens) is int and tokens >= 0)
                data = json.dumps({"input_tokens": tokens}).encode()
            else:
                self.server.answer, data = text_stream(data)
            self.send_response(200)
            self.send_header("Content-Type", "application/json" if count else "text/event-stream")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except Exception:
            self.server.failed = True
            self.send_error(400)


class Rpc:
    def __init__(self, process):
        self.process = process
        self.serial = 0
        self.chunks = []
        self.session = None

    def send(self, method, params, **extra):
        payload = dict(jsonrpc="2.0", method=method, params=params, **extra)
        print(json.dumps(payload), file=self.process.stdin, flush=True)

    def receive(self):
        line = self.process.stdout.readline(1048577)
        require(line.endswith("\n") and len(line) <= 1048576)
        msg = json.loads(line)
        # Never service a native permission, credential, tool or filesystem request.
        require("error" not in msg and not ("method" in msg and "id" in msg))
        if msg.get("method") in ("item/started", "item/completed"):
            require(msg["params"]["item"]["type"] in ("userMessage", "agentMessage", "reasoning"))
        if msg.get("method") == "session/update":
            require(msg["params"]["sessionId"] == self.session)
            update = msg["params"]["update"]
            kind = update["sessionUpdate"]
            require(kind not in ("tool_call", "tool_call_update"))
            if kind == "agent_message_chunk":
                require(update["content"]["type"] == "text")
                self.chunks.append(update["content"]["text"])
        return msg

    def call(self, method, **params):
        self.serial += 1
        self.send(method, params, id=self.serial)
        for _ in range(500):
            msg = self.receive()
            if msg.get("id") == self.serial:
                return msg["result"]
        raise ValueError("No response")


def codex(rpc):
    rpc.call("initialize", clientInfo={"name": "trine", "version": "1.0.0"})
    rpc.send("initialized", {})
    thread = rpc.call("thread/start", ephemeral=True, cwd=work, sandbox="read-only",
                      approvalPolicy="never", model=model)["thread"]["id"]
    turn = rpc.call("turn/start", threadId=thread,
                    input=[{"type": "text", "text": body, "text_elements": []}])["turn"]["id"]
    for _ in range(500):
        msg = rpc.receive()
        params = msg.get("params", {})
        if msg.get("method") in ("item/started", "item/completed"):
            require(params["threadId"] == thread and params["turnId"] == turn)
            item = params["item"]
            if msg["method"] == "item/completed" and item["type"] == "agentMessage":
                rpc.chunks.append(item["text"])
        if msg.get("method") == "turn/completed":
            require(params["threadId"] == thread and params["turn"]["id"] == turn
                    and params["turn"]["status"] == "completed")
            return "".join(rpc.chunks)
    raise ValueError("Incomplete turn")


def agy(rpc):
    rpc.call("initialize", protocolVersion=1, clientCapabilities={})
    rpc.call("authenticate", methodId="gemini-api-key")
    sid = rpc.call("session/new", cwd=work, mcpServers=[])["sessionId"]
    rpc.session = sid
    result = rpc.call("session/prompt", sessionId=sid, prompt=[{"type": "text", "text": body}])
    require(result["stopReason"] == "end_turn")
    return "".join(rpc.chunks)


def run(url):
    env = dict(PATH="/tools:/usr/bin", HOME="/tmp/home", CODEX_HOME="/tmp/codex",
               CLAUDE_CONFIG_DIR="/tmp/claude", DISABLE_AUTOUPDATER="1",
               CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", AGY_CLI_DISABLE_AUTO_UPDATE="true")
    if role == "integration":
        env.update(ANTHROPIC_BASE_URL=url, ANTHROPIC_API_KEY="offline")
        command = ["/tools/claude", "-p", "--no-session-persistence", "--tools", "",
                   "--strict-mcp-config", "--setting-sources", "", "--max-turns", "1",
                   "--model", model, "--output-format", "json"]
        result = subprocess.run(command, cwd=work, env=env, input=body, text=True, check=True,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
        reply = json.loads(result.stdout)
        require(reply["type"] == "result" and reply["subtype"] == "success"
                and reply["is_error"] is False and reply["num_turns"] == 1
                and not reply.get("permission_denials") and reply.get("stop_reason", "end_turn") == "end_turn")
        return reply["result"]
    if role == "implementation":
        Path(env["CODEX_HOME"]).mkdir()
        command = ["/tools/codex", "app-server", "-c", 'model_provider="offline"', "-c",
                   'model_providers.offline={name="Offline",base_url="' + url +
                   '/v1",wire_api="responses",supports_websockets=false}', "-c", "analytics.enabled=false"]
    else:
        env.update(GOOGLE_GEMINI_BASE_URL=url, GEMINI_API_KEY="offline")
        command = ["/tools/agy", "acp", "--disable-telemetry", "--app-data-dir", "trine",
                   "--process-per-session", "--cloud_code_endpoint", url]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, cwd=work, env=env, text=True) as process:
        try:
            return (codex if role == "implementation" else agy)(Rpc(process))
        finally:
            process.stdin.close()
            try:
                process.wait(3)
            except subprocess.TimeoutExpired:
                process.kill()


role, model = sys.argv[1:]
require(socket.if_nameindex() == [(1, "lo")] and not Path("/home").exists())
body = sys.stdin.read()
request = json.loads(body)
require(role in ("implementation", "samples", "integration") and request["role"] == role)
work = "/tmp/work"
Path(work).mkdir()
# A machine-pinned provider runs inside this turn's namespace. No host endpoint.
with subprocess.Popen(["/usr/bin/python3", "-I", "/tools/provider.py", role, model],
                      stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as provider:
    try:
        port = int(provider.stdout.readline(8))
        require(0 < port < 65536)
        # Serial handling keeps the single generation allowance atomic.
        with HTTPServer(("127.0.0.1", 0), Gate) as gate:
            gate.answer = None
            gate.failed = False
            Thread(target=gate.serve_forever, daemon=True).start()
            answer = run("http://127.0.0.1:" + str(gate.server_port))
            require(not gate.failed and gate.answer == answer)
        require(isinstance(answer, str) and answer.strip() and len(answer) <= 8192)
        # ACP can finish normally even on an HTTP failure. Require independent
        # confirmation from the pinned provider for the actual returned bytes.
        expected = hashlib.sha256(answer.encode()).hexdigest().encode() + b"\n"
        require(provider.stdout.readline(66) == expected)
    finally:
        provider.kill()
sys.stdout.write(answer)
