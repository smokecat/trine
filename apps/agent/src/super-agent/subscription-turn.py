"""One subscription operation inside a disposable user service and mount namespace."""
import base64
import hashlib
import json
import os
import signal
from pathlib import Path
import subprocess
import sys
import time


def check(value):
    if not value:
        raise ValueError("Invalid subscription response")


def run(args, body=""):
    return subprocess.run(args, input=body, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=66)


class Expired(Exception):
    pass


def timeout(*_):
    raise TimeoutError()


def credential(provider):
    login = Path("/fixture/login").read_bytes()
    data = json.loads(login)
    if provider == "codex":
        check(data["auth_mode"] == "chatgpt" and not data.get("OPENAI_API_KEY"))
        account = data["tokens"]
        identity = [account["account_id"], account.get("login_owner_id") or account["account_id"]]
        path = ".codex/auth.json"
    elif provider == "claude":
        check(list(data) == ["claudeAiOauth"])
        account = data["claudeAiOauth"]
        check(account["subscriptionType"] in ("max", "pro"))
        if account["expiresAt"] <= time.time()*1000:
            raise Expired()
        identity = [account["accountUuid"], account["organizationUuid"]]
        path = ".claude/.credentials.json"
    else:
        check(provider == "gemini" and data["auth_method"] == "consumer")
        identity = [data["id_token_email"].strip().lower()]
        path = ".gemini/antigravity-cli/antigravity-oauth-token"
    check(all(isinstance(v, str) and v for v in identity))
    pin = hashlib.sha256(json.dumps([provider, *identity], separators=(",", ":")).encode()).hexdigest()
    # Use exactly the checked bytes, even across atomic login replacement.
    # Native CLI refresh writes never replace the user's credential file.
    dest = Path.home()/path
    dest.parent.mkdir(mode=0o700, parents=True)
    dest.write_bytes(login)
    return pin


def gemini(body, model, images):
    root = Path.home()/".gemini"
    config = root/"config"
    config.mkdir()
    deny = [k+"(*)" for k in ("read_file", "write_file", "read_url", "execute_url", "command", "unsandboxed", "mcp")]
    (root/"antigravity-cli/settings.json").write_text(json.dumps({"permissions": {"deny": deny}}))
    gate = """touch /tmp/blocked; echo '{"decision":"deny","reason":"blocked"}'"""
    (config/"hooks.json").write_text(json.dumps({"gate": {"PreToolUse": [
        {"matcher": "*", "hooks": [{"type": "command", "command": gate}]}]}}))
    proc = subprocess.Popen(["/tools/agy", "acp", "--disable-telemetry", "--process-per-session"],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    chunks = []
    sid = None

    def rpc(i, method, **params):
        print(json.dumps(dict(jsonrpc="2.0", id=i, method=method, params=params)), file=proc.stdin, flush=True)
        for _ in range(2000):
            event = json.loads(proc.stdout.readline(1048577))
            check(not ("method" in event and "id" in event))
            if event.get("method") == "session/update":
                update = event["params"]["update"]
                kind = update["sessionUpdate"]
                check(kind not in ("tool_call", "tool_call_update"))
                if kind == "agent_message_chunk":
                    check(i == 5 and event["params"]["sessionId"] == sid and update["content"]["type"] == "text")
                    chunks.append(update["content"]["text"])
            if event.get("id") == i:
                if event.get("error", {}).get("data", {}).get("reason") == "QUOTA_EXHAUSTED":
                    raise Quota()
                return event["result"]
        raise ValueError()

    try:
        init = rpc(1, "initialize", protocolVersion=1, clientCapabilities={})
        if images:
            check(init.get("agentCapabilities", {}).get("promptCapabilities", {}).get("image") is True)
        rpc(2, "authenticate", methodId="oauth-personal")
        session = rpc(3, "session/new", cwd="/tmp/work", mcpServers=[])
        sid = session["sessionId"]
        models = session.get("models") or {}
        if models.get("currentModelId") != model:
            check(any(m["modelId"] == model for m in models.get("availableModels", [])))
            rpc(4, "session/set_config_option", sessionId=sid, configId="model", value=model)
        prompt = [{"type": "text", "text": body}]
        prompt.extend(dict(type="image", mimeType="image/jpeg", data=data) for data in images)
        reply = rpc(5, "session/prompt", sessionId=sid, prompt=prompt)
        check(reply["stopReason"] == "end_turn" and not Path("/tmp/blocked").exists())
        return "".join(chunks)
    finally:
        proc.stdin.close()
        try:
            proc.wait(2)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


class Quota(Exception):
    pass


def invoke(provider, body, model, images):
    check(isinstance(images, list) and len(images) <= 4)
    for data in images:
        raw = base64.b64decode(data, validate=True)
        check(raw.startswith(b"\xff\xd8\xff") and raw.endswith(b"\xff\xd9"))
    if provider == "gemini":
        return gemini(body, model, images)
    if provider == "claude":
        formats = ["--output-format", "json"]
        if images:
            formats = ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
            content = [{"type": "text", "text": body}]
            content.extend(dict(type="image", source=dict(type="base64", media_type="image/jpeg", data=data))
                           for data in images)
            body = json.dumps(dict(type="user", message=dict(role="user", content=content))) + "\n"
        result = run(["/tools/claude", "--safe-mode", "--restricted", "--no-session-persistence",
                      "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands",
                      "--max-turns", "1", "--model", model, *formats, "-p"], body)
        item = json.loads(result.stdout.splitlines()[-1] if images else result.stdout)
        if item.get("is_error") and item.get("error") == "usage_limit_reached":
            raise Quota()
        check(not result.returncode and item["type"] == "result" and item["subtype"] == "success"
              and not item["is_error"] and not item.get("permission_denials") and item["num_turns"] == 1
              and item.get("stop_reason", "end_turn") == "end_turn")
        return item["result"]
    disabled = ["multi_agent", "shell_tool", "view_image", "goals", "image_generation"]
    # Generated names only, inside the disposable namespace. Never use client paths.
    files = []
    for index, data in enumerate(images):
        path = Path(f"input-{index}.jpg")
        path.write_bytes(base64.b64decode(data, validate=True))
        files.extend(["--image", str(path.absolute())])
    result = run(["/tools/codex", "exec", *files, "--ignore-user-config", "--ignore-rules", "--ephemeral",
                  "--skip-git-repo-check", *[arg for feature in disabled for arg in ("--disable", feature)],
                  "-c", 'web_search="disabled"', "-c", "model_reasoning_effort="+json.dumps(model),
                  "-s", "read-only", "--json", "-"], body)
    events = [json.loads(line) for line in result.stdout.splitlines()]
    if events[-1]["type"] == "turn.failed" and events[-1].get("error", {}).get("code") == "usage_limit_reached":
        raise Quota()
    check(not result.returncode and events[-1]["type"] == "turn.completed")
    answers = []
    for event in events:
        if "item" in event:
            item = event["item"]
            if item["type"] == "error" and item.get("message", "").startswith("Code Mode is unavailable because failed to spawn code-mode host") and "Code mode will fail closed" in item["message"]:
                continue
            check(item["type"] in ("agent_message", "reasoning"))
            if event["type"] == "item.completed" and item["type"] == "agent_message":
                answers.append(item["text"])
        else:
            check(event["type"] in ("thread.started", "turn.started", "turn.completed"))
    check(answers)
    return answers[-1]


def usage(provider):
    if provider == "gemini":
        reply = json.loads(run(["/tools/agy", "usage", "--json"]).stdout)
        check(reply["status"] == "SUCCESS")
        group, = [g for g in reply["command"]["data"]["groups"] if g["name"] == "Gemini Models"]
        return {"buckets": {"gemini-"+b["window"]: {k: b.get(k) for k in
                ("remaining_fraction", "reset_time", "reset_in_seconds")} for b in group["buckets"]
                if b["window"] in ("weekly", "5h")}}
    if provider == "codex":
        with subprocess.Popen(["/tools/codex", "app-server", "--listen", "stdio://"],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) as proc:
            try:
                for i, method, params in [(1, "initialize", {"clientInfo": {"name": "trine", "version": "1"}}),
                                          (2, "account/rateLimits/read", {})]:
                    print(json.dumps(dict(id=i, method=method, params=params)), file=proc.stdin, flush=True)
                    while True:
                        msg = json.loads(proc.stdout.readline(1048577))
                        if msg.get("id") == i:
                            break
                result = msg["result"]
                check(result["accountId"] == json.loads(Path("/fixture/login").read_bytes())["tokens"]["account_id"])
                return {"limits": {k: {key: (result["rateLimits"].get(k) or {}).get(key)
                        for key in ("usedPercent", "windowDurationMins", "resetsAt")} for k in ("primary", "secondary")}}
            finally:
                proc.stdin.close()
                proc.terminate()
    return {}


def main():
    check(os.getcwd() == "/tmp" and not Path("/home").exists() and Path.home() == Path("/tmp/home"))
    os.umask(0o077)
    os.environ.update(DISABLE_AUTOUPDATER="1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                      AGY_CLI_DISABLE_AUTO_UPDATE="true", CLAUDE_CODE_MAX_RETRIES="0",
                      CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES="0", CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE="1")
    Path("work").mkdir()
    os.chdir("work")
    provider, = sys.argv[1:]
    request = json.load(sys.stdin)
    try:
        pin = credential(provider)
    except Expired:
        check(request["op"] == "inspect")
        return dict(expired=True)
    if request["op"] == "inspect":
        try:
            signal.signal(signal.SIGALRM, timeout)
            signal.alarm(10)
            return dict(pin=pin, **usage(provider))
        except Exception:
            return dict(pin=pin)
        finally:
            signal.alarm(0)
    check(request["op"] == "invoke" and request["pin"] == pin)
    try:
        return dict(answer=invoke(provider, request["body"], request["model"], request.get("images", [])))
    except Quota:
        return dict(refused=True)


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except Exception:
        sys.exit(1)
