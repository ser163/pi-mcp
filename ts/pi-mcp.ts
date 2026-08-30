#!/usr/bin/env node
/**
 * pi-mcp — Pi Coding Agent 官方 RPC 模式桥接 (TypeScript, 零依赖)
 *
 * 用 pi 的官方 `--mode rpc` (stdin/stdout JSONL) 做 headless 集成，
 * 无需 TTY、无需改源码。长驻进程复用会话，跨任务保持上下文。
 * 手写 stdio JSON-RPC 2.0 MCP server（不依赖任何 npm 包）。
 *
 * 工具:
 *   pi_code_run    — 执行编程任务（复用/新建会话，按 cwd 缓存进程）
 *   pi_code_reset  — 销毁所有子进程（清空会话上下文）
 *   pi_code_health — 检查 pi 可用性（版本/provider/key）
 *
 * 用法: node dist/pi-mcp.js   (stdio JSON-RPC 2.0)
 */
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';

// ===== 常量 =====

const SERVER_NAME = 'pi-mcp';
const SERVER_VERSION = '2.0.0';
const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
    {
        name: 'pi_code_run',
        description: '调用 Pi Coding Agent 执行编程任务（读/写/改/跑命令）。省 token 的编码 agent。可指定 cwd；同 cwd 复用会话保持上下文。返回最终文本。',
        inputSchema: {
            type: 'object',
            properties: {
                task: { type: 'string', description: '编程任务描述，如 \'修复 src/main.py 里的 bug\'' },
                cwd: { type: 'string', description: '工作目录（默认 ~）' },
                timeout: { type: 'integer', description: '超时秒数（默认 300）' },
            },
            required: ['task'],
        },
    },
    {
        name: 'pi_code_reset',
        description: '重置 Pi 会话（销毁所有子进程，下次任务从新会话开始）',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'pi_code_health',
        description: '检查 Pi Coding Agent 可用性（版本/provider/key）',
        inputSchema: { type: 'object', properties: {} },
    },
];

// ===== 工具函数 =====

/** 查找 pi 可执行文件：PI_BIN 覆盖 > PATH 扫描 > 兜底 nvm 路径（与 pi-mcp.py 一致） */
function piBin(): string {
    if (process.env.PI_BIN) return process.env.PI_BIN;
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        try {
            if (fs.existsSync(path.join(dir, 'pi'))) return path.join(dir, 'pi');
        } catch {
            /* ignore */
        }
    }
    return '/Users/harry/.nvm/versions/node/v24.18.0/bin/pi';
}

/** 归一化 cwd：展开 ~ 并解析真实路径（目录不存在时退回 resolve 结果） */
function normCwd(cwd?: string): string {
    const raw = cwd || '~';
    const expanded =
        raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
    const resolved = path.resolve(expanded);
    try {
        return fs.realpathSync(resolved);
    } catch {
        return resolved;
    }
}

// ===== 严格 JSONL 帧解析器 =====
// RPC 文档要求只按 \n 切分（Node readline 会误切 JSON 字符串内合法的 U+2028/U+2029，不合规）。
// 支持带超时的 next()、无限等待的 wait()，EOF 时统一收尾。

interface LineWaiter {
    resolve: (line: string | null) => void;
}

class LineReader {
    private buffer = '';
    private lines: string[] = [];
    private waiters: LineWaiter[] = [];
    private ended = false;

    push(chunk: string): void {
        if (this.ended) return;
        this.buffer += chunk;
        let idx: number;
        while ((idx = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, idx).replace(/\r$/, '');
            this.buffer = this.buffer.slice(idx + 1);
            this._deliver(line);
        }
    }

    /** EOF：冲刷残余内容并唤醒所有等待者（返回 null） */
    end(): void {
        if (this.ended) return;
        this.ended = true;
        if (this.buffer) {
            this._deliver(this.buffer);
            this.buffer = '';
        }
        for (const w of this.waiters.splice(0)) w.resolve(null);
    }

    private _deliver(line: string): void {
        const w = this.waiters.shift();
        if (w) w.resolve(line);
        else this.lines.push(line);
    }

    /** 等待下一行；超时或 EOF 返回 null */
    next(timeoutMs: number): Promise<string | null> {
        if (this.lines.length > 0) return Promise.resolve(this.lines.shift()!);
        if (this.ended) return Promise.resolve(null);
        return new Promise((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const entry: LineWaiter = {
                resolve: (l) => {
                    if (timer) clearTimeout(timer);
                    resolve(l);
                },
            };
            timer = setTimeout(() => {
                const i = this.waiters.indexOf(entry);
                if (i >= 0) this.waiters.splice(i, 1);
                resolve(null);
            }, timeoutMs);
            this.waiters.push(entry);
        });
    }

    /** 无限等待下一行；EOF 返回 null */
    wait(): Promise<string | null> {
        if (this.lines.length > 0) return Promise.resolve(this.lines.shift()!);
        if (this.ended) return Promise.resolve(null);
        return new Promise((resolve) => this.waiters.push({ resolve }));
    }
}

// ===== pi RPC 客户端（长驻进程，按 cwd 缓存） =====

interface RpcEvent {
    type?: string;
    id?: string;
    command?: string;
    success?: boolean;
    message?: { role?: string; content?: unknown };
    [key: string]: unknown;
}

class PiRpc {
    readonly cwd: string;
    private proc: ChildProcessWithoutNullStreams;
    private reader = new LineReader();
    private spawnError: Error | null = null;
    /** 任务级锁：promise 链串行化同一实例上的任务，异常不破坏锁链 */
    private chain: Promise<unknown> = Promise.resolve();

    constructor(cwd: string) {
        this.cwd = cwd;
        this.proc = spawn(piBin(), ['--mode', 'rpc'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
        this.proc.stdout.on('data', (d: Buffer) => this.reader.push(d.toString('utf8')));
        this.proc.stdout.on('end', () => this.reader.end());
        this.proc.on('exit', () => this.reader.end());
        this.proc.on('error', (e) => {
            this.spawnError = e;
            this.reader.end();
        });
    }

    get alive(): boolean {
        return this.spawnError === null && this.proc.exitCode === null && !this.proc.killed;
    }

    private send(cmd: Record<string, unknown>): void {
        if (this.proc.stdin.destroyed) throw new Error('pi stdin 已关闭');
        this.proc.stdin.write(JSON.stringify(cmd) + '\n');
    }

    /** 任务级锁入口：同一 cwd 的任务串行执行 */
    runTask(task: string, timeout: number): Promise<string> {
        const run = this.chain.then(() => this._runTask(task, timeout));
        this.chain = run.catch(() => undefined);
        return run;
    }

    /**
     * 发 prompt，收集事件直到 agent_settled；整体持任务锁。
     * 超时或异常时 abort 并销毁本实例（从 _procs 移除），下次强制新建。
     */
    private async _runTask(task: string, timeout: number): Promise<string> {
        if (this.spawnError) throw new Error(`pi 进程启动失败: ${this.spawnError.message}`);
        if (!this.alive) throw new Error('pi 进程已销毁，请重试');
        try {
            this.send({ type: 'prompt', message: task });
            let texts: string[] = [];
            const deadline = Date.now() + Math.max(1, timeout) * 1000;
            for (;;) {
                const remaining = deadline - Date.now();
                if (remaining <= 0) throw new Error(`pi 任务超时 (${timeout}s)`);
                const line = await this.reader.next(Math.min(5000, remaining));
                if (line === null) {
                    if (Date.now() >= deadline) throw new Error(`pi 任务超时 (${timeout}s)`);
                    throw new Error('pi 进程提前退出');
                }
                let evt: RpcEvent;
                try {
                    evt = JSON.parse(line) as RpcEvent;
                } catch {
                    continue;
                }
                const et = evt.type;
                if (et === 'response' && evt.command === 'prompt' && evt.success === false) {
                    throw new Error('pi 拒绝了 prompt');
                } else if (et === 'message_end' && evt.message?.role === 'assistant') {
                    // 只取 agent_settled 前最后一个 assistant 文本作为结果
                    const content: unknown = evt.message.content;
                    const blocks: unknown[] = Array.isArray(content)
                        ? content
                        : content !== undefined
                          ? [content]
                          : [];
                    const text = blocks
                        .filter(
                            (b): b is { type?: unknown; text?: unknown } =>
                                typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text'
                        )
                        .map((b) => (typeof b.text === 'string' ? b.text : ''))
                        .join('\n');
                    if (text) texts = [text];
                } else if (et === 'agent_settled') {
                    break;
                }
            }
            if (texts.length === 0) return '(no assistant text)';
            return texts[texts.length - 1].trim();
        } catch (err) {
            this.close(); // abort + kill
            dropPi(this); // 从缓存移除，下次强制新建
            throw err;
        }
    }

    close(): void {
        try {
            this.send({ type: 'abort' });
        } catch {
            /* ignore */
        }
        try {
            this.proc.kill();
        } catch {
            /* ignore */
        }
        this.reader.end();
    }
}

// ===== 进程缓存: cwd -> PiRpc =====
// JS 单线程，无需互斥锁（pi-mcp.py 里 threading.Lock 在 JS 中不必要）。

const _procs = new Map<string, PiRpc>();

function dropPi(pi: PiRpc): void {
    if (_procs.get(pi.cwd) === pi) _procs.delete(pi.cwd);
}

function getPi(cwd?: string): PiRpc {
    const dir = normCwd(cwd);
    const p = _procs.get(dir);
    if (p && p.alive) return p;
    const np = new PiRpc(dir);
    _procs.set(dir, np);
    return np;
}

function resetPi(): void {
    for (const p of _procs.values()) p.close();
    _procs.clear();
}

// ===== MCP tool handlers =====

async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
    args = args ?? {};
    if (name === 'pi_code_run') {
        const task = typeof args.task === 'string' ? args.task : '';
        if (!task) return JSON.stringify({ error: 'task 必填' });
        const cwd = typeof args.cwd === 'string' ? args.cwd : undefined;
        const t = Number(args.timeout ?? 300);
        const timeout = Number.isFinite(t) ? Math.max(1, Math.floor(t)) : 300;
        try {
            const pi = getPi(cwd);
            const result = await pi.runTask(task, timeout);
            return result;
        } catch (e) {
            return JSON.stringify({ error: `pi 执行失败: ${(e as Error).message}` }, null, 0);
        }
    }
    if (name === 'pi_code_reset') {
        resetPi();
        return JSON.stringify({ status: 'reset ok' });
    }
    if (name === 'pi_code_health') {
        return health();
    }
    return JSON.stringify({ error: `unknown tool: ${name}` });
}

async function health(): Promise<string> {
    const bin = piBin();
    let version = '';
    try {
        const out = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
            execFile(bin, ['--version'], { timeout: 10_000 }, (err, stdout, stderr) => {
                if (err) reject(err);
                else resolve({ stdout, stderr });
            });
        });
        version = (out.stdout || out.stderr || '').trim();
    } catch (e) {
        version = `error: ${(e as Error).message}`;
    }
    const keyOk = Boolean(process.env.DEEPSEEK_API_KEY);
    return JSON.stringify({
        pi: bin,
        version,
        deepseek_key: keyOk ? 'configured' : 'MISSING',
        active_sessions: _procs.size,
    });
}

// ===== MCP stdio 服务器（JSON-RPC 2.0） =====

interface JsonRpcRequest {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
}

function respond(msg: unknown): void {
    process.stdout.write(JSON.stringify(msg) + '\n');
}

async function main(): Promise<void> {
    const stdinReader = new LineReader();
    process.stdin.on('data', (d: Buffer) => stdinReader.push(d.toString('utf8')));
    process.stdin.on('end', () => stdinReader.end());

    for (;;) {
        const line = await stdinReader.wait();
        if (line === null) break; // 客户端关闭 stdin，退出
        if (!line.trim()) continue;
        let req: JsonRpcRequest;
        try {
            req = JSON.parse(line) as JsonRpcRequest;
        } catch {
            continue;
        }
        const rid = req.id;
        const method = req.method;

        if (method === 'initialize') {
            respond({
                jsonrpc: '2.0',
                id: rid,
                result: {
                    protocolVersion: PROTOCOL_VERSION,
                    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
                    capabilities: { tools: {} },
                },
            });
        } else if (method === 'tools/list') {
            respond({ jsonrpc: '2.0', id: rid, result: { tools: TOOLS } });
        } else if (method === 'tools/call') {
            const params = req.params ?? {};
            const name = typeof params.name === 'string' ? params.name : '';
            const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
            const text = await callTool(name, args);
            respond({
                jsonrpc: '2.0',
                id: rid,
                result: { content: [{ type: 'text', text }] },
            });
        } else if (method && method.startsWith('notifications/')) {
            continue; // 通知不需要响应
        } else if (method === 'ping') {
            respond({ jsonrpc: '2.0', id: rid, result: {} });
        } else {
            respond({
                jsonrpc: '2.0',
                id: rid,
                error: { code: -32601, message: `Method not found: ${method}` },
            });
        }
    }
}

// 退出时清理所有子进程，避免孤儿进程
process.on('exit', () => resetPi());
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
        resetPi();
        process.exit(0);
    });
}

main().catch((e) => {
    process.stderr.write(`pi-mcp 致命错误: ${(e as Error).stack || e}\n`);
    process.exit(1);
});
