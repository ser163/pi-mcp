# Pi MCP — Pi Coding Agent 桥接

将 [Pi Coding Agent](https://pi.dev/)（省 token 的终端编码 agent）封装为 MCP server，任何 MCP 客户端（Hermes / OpenClaw）可直接调用 pi 编程。

## 双实现

| 实现 | 文件 | 说明 |
|------|------|------|
| **TypeScript**（pi 自举） | `ts/pi-mcp.ts` | 官方推荐方向，零依赖手写 JSON-RPC，`tsc` 编译，测试通过 |
| **Python**（参考） | `pi-mcp.py` | 同一协议的 Python 版，零依赖 |

两版行为一致：spawn `pi --mode rpc` 长驻进程、同 cwd 会话复用、任务级锁、超时自毁。

## 工具

- `pi_code_run(task, cwd, timeout)` — 执行编程任务，返回最终文本
- `pi_code_reset()` — 重置会话
- `pi_code_health()` — 检查 pi 可用性

## 快速开始（TS 版）

```bash
cd ts
npm install            # typescript + @types/node
npm run build          # tsc → dist/pi-mcp.js
npm test               # 协议测试

# 手动调用
echo '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"pi_code_run","arguments":{"task":"写个fib函数","cwd":"/tmp"}}}' \
  | DEEPSEEK_API_KEY=sk-... node dist/pi-mcp.js
```

## 接入 Hermes

```yaml
mcp_servers:
  pi:
    command: "node"
    args: ["/Users/harry/pr/pi-mcp/ts/dist/pi-mcp.js"]
```

## 依赖

- pi >= 0.84 (`npm i -g @earendil-works/pi-coding-agent`)
- provider API key（默认读 `DEEPSEEK_API_KEY`）
- 协议：pi 官方 `--mode rpc`（stdin/stdout JSONL，`agent_settled` = 任务完成）

## 架构

```
MCP 客户端 → pi-mcp.js (JSON-RPC stdio) → spawn → pi --mode rpc (长驻, 按 cwd 缓存)
                                                    ↓
                                          Pi Coding Agent (read/write/edit/bash)
```
