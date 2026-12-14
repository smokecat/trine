#!/usr/bin/python3 -I
"""Single offline turn. Only run inside the isolated Linux worker."""
import hashlib
import json
import os
import socket
import subprocess
import sys
from pathlib import Path


def require(ok):
    if not ok:
        raise ValueError("Unexpected native response")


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
            require(item["type"] in ("userMessage", "agentMessage", "reasoning"))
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
                and reply["is_error"] is False and reply["num_turns"] == 1)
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
        answer = run("http://127.0.0.1:" + str(port))
        require(isinstance(answer, str) and answer.strip() and len(answer) <= 8192)
        # ACP can finish normally even on an HTTP failure. Require independent
        # confirmation from the pinned provider for the actual returned bytes.
        expected = hashlib.sha256(answer.encode()).hexdigest().encode() + b"\n"
        require(provider.stdout.readline(66) == expected)
    finally:
        provider.kill()
sys.stdout.write(answer)
