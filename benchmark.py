#!/usr/bin/env python3
"""pi-mcp 双实现基准测试：Python 版 vs TS 版

对比维度：
  1. 启动开销 (initialize + tools/list 耗时)
  2. 简单任务 (pi_code_run: 1+1)
  3. 中等任务 (pi_code_run: 写 fib 函数)
  4. 连续会话 (定义变量 → 追问)
  5. 输出正确性
  6. 进程残留检查
"""
import json
import os
import subprocess
import sys
import time

PY_SERVER = "/Users/harry/pr/pi-mcp/pi-mcp.py"
TS_SERVER = "/Users/harry/pr/pi-mcp/ts/dist/pi-mcp.js"
PY_CMD = [sys.executable, PY_SERVER]
TS_CMD = ["node", TS_SERVER]

REQUESTS = {
    "init": {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
    "list": {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
    "simple": {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {
        "name": "pi_code_run", "arguments": {"task": "1+1等于几？只回答数字", "cwd": "/tmp"}}},
    "medium": {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {
        "name": "pi_code_run", "arguments": {"task": "写一个python的fib函数，只输出代码", "cwd": "/tmp"}}},
    "ctx1": {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {
        "name": "pi_code_run", "arguments": {"task": "定义一个变量 secret_code=777", "cwd": "/tmp"}}},
    "ctx2": {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {
        "name": "pi_code_run", "arguments": {"task": "secret_code 等于多少？只回答数字", "cwd": "/tmp"}}},
}


def run_server(cmd, requests):
    """起 server，按序发请求，收集每个请求的耗时和结果"""
    env = os.environ.copy()
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, text=True, bufsize=1, env=env)
    results = {}
    for key, req in requests.items():
        t0 = time.time()
        proc.stdin.write(json.dumps(req) + "\n")
        proc.stdin.flush()
        # 读直到拿到对应 id 的 response
        while True:
            line = proc.stdout.readline()
            if not line:
                break
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if msg.get("type") == "response" and msg.get("id") == req["id"]:
                break
            if msg.get("jsonrpc") and msg.get("id") == req["id"]:
                break
        dt = time.time() - t0
        results[key] = {"time": dt, "msg": msg if "msg" in dir() else None}
    proc.kill()
    return results


def extract_text(msg):
    try:
        return msg["result"]["content"][0]["text"]
    except Exception:
        return str(msg)[:100]


def main():
    print("=" * 70)
    print("pi-mcp 双实现基准测试  (模型: deepseek-v4-flash, 同一 pi 后端)")
    print("=" * 70)

    # 预热：两版先各跑一次 simple，避免首次冷启动差异
    for label, cmd in [("Python", PY_CMD), ("TS", TS_CMD)]:
        run_server(cmd, {"init": REQUESTS["init"], "list": REQUESTS["list"],
                         "simple": REQUESTS["simple"]})

    rows = []
    for label, cmd in [("Python", PY_CMD), ("TS", TS_CMD)]:
        r = run_server(cmd, REQUESTS)
        rows.append((label, r))

    print(f"\n{'指标':<28} {'Python 版':>14} {'TS 版':>14} {'差异':>8}")
    print("-" * 70)

    metrics = [
        ("启动开销 (init+list)", "init", "list"),
        ("简单任务 (1+1)", "simple", None),
        ("中等任务 (fib)", "medium", None),
        ("会话上下文 (ctx1)", "ctx1", None),
        ("会话追问 (ctx2)", "ctx2", None),
    ]

    for name, k1, k2 in metrics:
        t_py = rows[0][1][k1]["time"]
        t_ts = rows[1][1][k1]["time"]
        diff = (t_py - t_ts) / max(t_py, t_ts) * 100
        print(f"{name:<28} {t_py:>10.2f}s {t_ts:>10.2f}s {diff:>+7.1f}%")

    # 输出正确性对比
    print("\n--- 输出对比 ---")
    py_simple = extract_text(rows[0][1]["simple"]["msg"])
    ts_simple = extract_text(rows[1][1]["simple"]["msg"])
    print(f"简单任务 Python: {py_simple[:60]}")
    print(f"简单任务 TS:     {ts_simple[:60]}")
    py_ctx = extract_text(rows[0][1]["ctx2"]["msg"])
    ts_ctx = extract_text(rows[1][1]["ctx2"]["msg"])
    print(f"会话追问 Python: {py_ctx[:40]}")
    print(f"会话追问 TS:     {ts_ctx[:40]}")
    print(f"会话保持一致: {'✅' if '777' in str(py_ctx) else '❌'} (Python) / {'✅' if '777' in str(ts_ctx) else '❌'} (TS)")

    # 进程残留
    print("\n--- 进程残留检查 ---")
    py_left = subprocess.run(["pgrep", "-f", "pi-mcp.py"], capture_output=True, text=True).stdout.strip()
    ts_left = subprocess.run(["pgrep", "-f", "dist/pi-mcp.js"], capture_output=True, text=True).stdout.strip()
    print(f"Python server 残留: {'有 ' + py_left if py_left else '无 ✅'}")
    print(f"TS server 残留:     {'有 ' + ts_left if ts_left else '无 ✅'}")

    print("\n" + "=" * 70)
    print("完成")


if __name__ == "__main__":
    main()
