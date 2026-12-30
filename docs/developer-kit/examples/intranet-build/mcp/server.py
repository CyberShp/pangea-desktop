"""Minimal stdio MCP server for the offline PANGEA build adapter demo."""
import argparse
import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skill/company-build/scripts"))
from backend import ACTIONS, COMMIT, ID, MAX_BYTES, Rejected, dispatch

VERSIONS = ("2025-11-25", "2025-06-18")


def record(**properties):
    return {"type": "object", "properties": properties,
            "required": list(properties), "additionalProperties": False}


identifier = {"type": "string", "pattern": ID}
identity = record(build_id=identifier, request_id=identifier, job_id=identifier)
repos = {"type": "array", "minItems": 1, "maxItems": 256, "items": record(
    repo_id=identifier, branch={"type": "string", "minLength": 1, "maxLength": 512},
    commit={"type": "string", "pattern": COMMIT})}
start = record(version={"type": "integer", "const": 1}, build_id=identifier,
               request_id=identifier, repositories=repos)
states = {"type": "string", "enum": ["queued", "running", "succeeded", "failed", "cancelled"]}
status = record(**identity["properties"], state=states, progress={"type": "integer", "minimum": 0, "maximum": 100})
outputs = {
    "start": record(**identity["properties"], state={"type": "string", "const": "queued"}),
    "status": status,
    "artifacts": record(**identity["properties"], repositories=repos, artifacts={
        "type": "array", "minItems": 1, "items": record(
            package_id=identifier, artifact_ref=identifier,
            package_sha256={"type": "string", "pattern": "^[0-9a-f]{64}$"})}),
    "cancel": status,
}
descriptions = {
    "start": "按唯一请求编号提交模拟构建，重复提交同一清单会返回原流水线编号。",
    "status": "查询模拟构建进度。演示平台每次查询推进一个阶段。",
    "artifacts": "读取已完成的模拟任务的仓库版本、包编号和摘要。演示包不可部署。",
    "cancel": "取消尚未结束的模拟构建。已结束的任务保持原状态。",
}
tools = {f"build_{action}": {
    "name": f"build_{action}", "description": descriptions[action],
    "inputSchema": start if action == "start" else identity, "outputSchema": outputs[action],
} for action in ACTIONS}


def error(code, message):
    return {"error": {"code": code, "message": message}}


def request(root, method, params):
    if method == "initialize":
        version = params.get("protocolVersion")
        return {"result": {
            "protocolVersion": version if version in VERSIONS else VERSIONS[0],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "company-build-demo", "version": "1.0.0"}
        }}
    if method == "ping":
        return {"result": {}}
    if method == "tools/list":
        return {"result": {"tools": list(tools.values())}}
    if method != "tools/call":
        return error(-32601, "Method not found")
    name = params.get("name")
    if not isinstance(name, str) or name not in tools:
        return error(-32602, "Unknown tool")
    try:
        receipt = dispatch(root, name.removeprefix("build_"), params.get("arguments"))
        return {"result": {
            "content": [{"type": "text", "text": json.dumps(receipt)}],
            "structuredContent": receipt,
        }}
    except Rejected as exc:
        message = str(exc)
    except Exception:
        message = "BUILD_ADAPTER_ERROR"
    return {"result": {"isError": True, "content": [{"type": "text", "text": message}]}}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--state-dir", type=Path, default=Path.home() / ".pangea-build-demo")
    root = parser.parse_args().state_dir
    if not root.is_absolute():
        parser.error("--state-dir must be absolute")
    stream = sys.stdin.buffer
    while line := stream.readline(MAX_BYTES + 1):
        rpc_id = None
        try:
            if len(line) > MAX_BYTES:
                while line and not line.endswith(b"\n"):
                    line = stream.readline(MAX_BYTES + 1)
                raise ValueError()
            msg = json.loads(line.decode("utf-8"))
            if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
                response = error(-32600, "Invalid Request")
            elif "id" not in msg:
                continue  # Notifications do not trigger builds or elicit replies.
            elif type(msg["id"]) not in (int, str):
                response = error(-32600, "Invalid Request")
            else:
                rpc_id, params = msg["id"], msg.get("params", {})
                response = request(root, msg["method"], params) if isinstance(params, dict) else error(-32602, "Invalid params")
        except (ValueError, RecursionError):
            response = error(-32700, "Parse error")
        print(json.dumps({"jsonrpc": "2.0", "id": rpc_id, **response}), flush=True)


if __name__ == "__main__":
    main()
