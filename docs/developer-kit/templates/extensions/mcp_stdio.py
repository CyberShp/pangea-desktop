"""Read-only MCP stdio starter. Replace lookup() with your authorized data source."""
import json
import re
import sys

VERSIONS = ("2025-11-25", "2025-06-18")
PATTERN = r"^DTS[0-9]{8}$"
TOOL = {
    "name": "read_ticket",
    "description": "Read a synthetic ticket by its exact identifier, offline.",
    "inputSchema": {"type": "object", "required": ["id"], "additionalProperties": False,
                    "properties": {"id": {"type": "string", "pattern": PATTERN}}},
    "outputSchema": {"type": "object", "required": ["id", "found", "summary"],
                     "properties": {"id": {"type": "string"}, "found": {"type": "boolean"},
                                    "summary": {"type": "string"}}},
}


def lookup(ticket_id):
    tickets = {"DTS00000001": "Synthetic example: one port reports DOWN after reboot."}
    return {"id": ticket_id, "found": ticket_id in tickets, "summary": tickets.get(ticket_id, "")}


def error(code, message):
    return {"error": {"code": code, "message": message}}


def dispatch(method, params):
    if not isinstance(params, dict):
        return error(-32602, "expected object params")
    if method == "initialize":
        version = params.get("protocolVersion")
        return {"result": {"protocolVersion": version if version in VERSIONS else VERSIONS[0],
                           "serverInfo": {"name": "ticket-demo", "version": "1.0.0"},
                           "capabilities": {"tools": {}}}}
    if method == "ping":
        return {"result": {}}
    if method == "tools/list":
        return {"result": {"tools": [TOOL]}}
    if method != "tools/call":
        return error(-32601, "unsupported method")
    args = params.get("arguments")
    if (params.get("name") != TOOL["name"] or not isinstance(args, dict)
            or set(args) != {"id"} or not isinstance(args["id"], str)
            or not re.fullmatch(PATTERN, args["id"])):
        return error(-32602, "expected read_ticket with a demo ticket id")
    try:
        record = lookup(args["id"])
    except (OSError, ValueError):
        return {"result": {"isError": True, "content": [{"type": "text", "text": "lookup failed"}]}}
    return {"result": {"structuredContent": record,
                       "content": [{"type": "text", "text": json.dumps(record)}]}}


def reply(line):
    base = {"jsonrpc": "2.0", "id": None}
    try:
        msg = json.loads(line)
    except ValueError:
        return {**base, **error(-32700, "invalid JSON")}
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
        return {**base, **error(-32600, "invalid request")}
    if "id" not in msg:
        return None
    return {**base, "id": msg["id"], **dispatch(msg["method"], msg.get("params", {}))}


if __name__ == "__main__":
    for raw in sys.stdin.buffer:
        response = reply(raw)
        if response is not None:
            print(json.dumps(response, separators=(",", ":")), flush=True)
