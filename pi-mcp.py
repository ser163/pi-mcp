#!/usr/bin/env python3
"""
pi-mcp — Pi Coding Agent 官方 RPC 模式桥接 (v2)

用 pi 的官方 `--mode rpc` (stdin/stdout JSONL) 做 headless 集成，
无需 TTY、无需改源码。长驻进程复用会话，跨任务保持上下文。

工具:
  pi_code_run    — 执行编程任务（复用/新建会话，按 cwd 缓存进程）
  pi_code_reset  — 重置当前会话
  pi_code_health — 检查 pi 可用性

用法: python3 pi-mcp.py  (stdio JSON-RPC 2.0)
"""
import json
import os
import shutil
import subprocess
import sys
import threading

TOOLS = [
    {
        "name": "pi_code_run",
        "description": "调用 Pi Coding Agent 执行编程任务（读/写/改/跑命令）。省 token 的编码 agent。可指定 cwd；同 cwd 复用会话保持上下文。返回最终文本。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {"type": "string", "description": "编程任务描述，如 '修复 src/main.py 里的 bug'"},
                "cwd": {"type": "string", "description": "工作目录（默认 ~）"},
                "timeout": {"type": "integer", "description": "超时秒数（默认 300）"},
            },
            "required": ["task"],
        },
    },
    {
        "name": "pi_code_reset",
        "description": "重置 Pi 会话（清空上下文，下次任务从新会话开始）",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "pi_code_health",
        "description": "检查 Pi Coding Agent 可用性（版本/provider/key）",
        "inputSchema": {"type": "object", "properties": {}},
    },
]


def pi_bin():
    return shutil.which("pi") or "/Users/harry/.nvm/versions/node/v24.18.0/bin/pi"


# ===== RPC 客户端（长驻进程，按 cwd 缓存） =====

class PiRpc:
    def __init__(self, cwd):
        self.cwd = cwd
        self.next_id = 1
        self.task_lock = threading.Lock()  # 任务级锁：run_task 整体持锁执行
        self.proc = subprocess.Popen(
            [pi_bin(), "--mode", "rpc"],
            cwd=cwd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )

    def send(self, cmd: dict):
        self.proc.stdin.write(json.dumps(cmd) + "\n")
        self.proc.stdin.flush()

    def rpc(self, cmd_type: str, **fields) -> dict:
        """发送命令并等对应 response（带 id 关联）"""
        cmd = {"type": cmd_type, "id": f"req-{self.next_id}"}
        cmd.update(fields)
        self.next_id += 1
        self.send(cmd)
        rid = cmd["id"]
        while True:
            line = self.proc.stdout.readline()
            if not line:
                raise RuntimeError(f"pi RPC 进程退出 (cwd={self.cwd})")
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if msg.get("type") == "response" and msg.get("id") == rid:
                if msg.get("error"):
                    raise RuntimeError(f"pi RPC 错误: {msg['error']}")
                return msg

    def run_task(self, task: str, timeout: int = 300) -> str:
        """发 prompt，收集事件直到 agent_settled；整体持任务锁。
        超时或异常时 abort 并销毁本实例（从 _procs 移除），下次强制新建。"""
        import select
        import time
        with self.task_lock:
            if self.proc.poll() is not None:
                raise RuntimeError("pi 进程已销毁，请重试")
            try:
                self.send({"type": "prompt", "message": task})
                texts = []
                end_time = time.time() + timeout
                while True:
                    remaining = end_time - time.time()
                    if remaining <= 0:
                        raise TimeoutError(f"pi 任务超时 ({timeout}s)")
                    r, _, _ = select.select([self.proc.stdout], [], [], min(5, remaining))
                    if not r:
                        continue
                    line = self.proc.stdout.readline()
                    if not line:
                        raise RuntimeError("pi 进程提前退出")
                    try:
                        evt = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    et = evt.get("type")
                    if et == "message_end" and evt.get("message", {}).get("role") == "assistant":
                        # 只取 agent_settled 前最后一个 assistant 文本作为结果
                        content = evt["message"].get("content", [])
                        text = "\n".join(
                            c.get("text", "")
                            for c in content
                            if isinstance(c, dict) and c.get("type") == "text"
                        )
                        if text:
                            texts = [text]
                    elif et == "agent_settled":
                        break
                if not texts:
                    return "(no assistant text)"
                return texts[-1].strip()
            except Exception:
                self.close()      # abort + kill
                _drop_pi(self)    # 从 _procs 移除，下次强制新建
                raise

    def close(self):
        try:
            self.send({"type": "abort"})
        except Exception:
            pass
        try:
            self.proc.kill()
        except Exception:
            pass

    def is_alive(self):
        return self.proc.poll() is None


# 进程缓存: cwd -> PiRpc
_procs: dict = {}
_lock = threading.Lock()


def _drop_pi(pi: PiRpc):
    """从进程缓存移除指定实例（若仍缓存着）"""
    with _lock:
        if _procs.get(pi.cwd) is pi:
            del _procs[pi.cwd]


def get_pi(cwd: str) -> PiRpc:
    cwd = os.path.expanduser(cwd or "~")
    cwd = os.path.realpath(cwd)
    with _lock:
        p = _procs.get(cwd)
        if p and p.is_alive():
            return p
        p = PiRpc(cwd)
        _procs[cwd] = p
        return p


def reset_pi():
    with _lock:
        for p in _procs.values():
            p.close()
        _procs.clear()


# ===== MCP handlers =====

def call_tool(name, args):
    args = args or {}
    if name == "pi_code_run":
        task = args.get("task", "")
        if not task:
            return json.dumps({"error": "task 必填"})
        cwd = args.get("cwd")
        timeout = int(args.get("timeout", 300))
        try:
            pi = get_pi(cwd)
            result = pi.run_task(task, timeout)
            return result
        except Exception as e:
            return json.dumps({"error": f"pi 执行失败: {e}"}, ensure_ascii=False)
    if name == "pi_code_reset":
        reset_pi()
        return json.dumps({"status": "reset ok"})
    if name == "pi_code_health":
        v = subprocess.run([pi_bin(), "--version"], capture_output=True, text=True, timeout=10)
        key_ok = bool(os.environ.get("DEEPSEEK_API_KEY"))
        return json.dumps({
            "pi": pi_bin(),
            "version": (v.stdout or v.stderr or "").strip(),
            "deepseek_key": "configured" if key_ok else "MISSING",
            "active_sessions": len(_procs),
        }, ensure_ascii=False)
    return json.dumps({"error": f"unknown tool: {name}"})


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        rid = req.get("id")
        method = req.get("method")

        if method == "initialize":
            resp = {"jsonrpc": "2.0", "id": rid, "result": {
                "protocolVersion": "2024-11-05",
                "serverInfo": {"name": "pi-mcp", "version": "2.0.0"},
                "capabilities": {"tools": {}},
            }}
        elif method == "tools/list":
            resp = {"jsonrpc": "2.0", "id": rid, "result": {"tools": TOOLS}}
        elif method == "tools/call":
            params = req.get("params", {})
            name = params.get("name", "")
            result = call_tool(name, params.get("arguments", {}))
            resp = {"jsonrpc": "2.0", "id": rid, "result": {
                "content": [{"type": "text", "text": str(result)}],
            }}
        elif method == "notifications/initialized":
            continue
        else:
            resp = {"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"Method not found: {method}"}}

        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
