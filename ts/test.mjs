#!/usr/bin/env node
/**
 * pi-mcp 冒烟测试（零依赖）
 *
 * 启动 server（优先编译产物 dist/pi-mcp.js，否则用 tsx 直跑 pi-mcp.ts），
 * 依次发送 initialize / notifications/initialized / tools/list / tools/call(pi_code_health)，
 * 校验响应结构。
 *
 * 用法: npm test        (先 npm run build，或已全局/本地安装 tsx)
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function pickServer() {
    const dist = join(here, 'dist', 'pi-mcp.js');
    if (existsSync(dist)) return { cmd: process.execPath, args: [dist] };
    console.warn('[test] 未找到 dist/pi-mcp.js，尝试用 tsx 直跑 pi-mcp.ts（需已安装 tsx）');
    return { cmd: 'npx', args: ['--no-install', 'tsx', join(here, 'pi-mcp.ts')] };
}

const { cmd, args } = pickServer();
console.log(`[test] 启动 server: ${cmd} ${args.join(' ')}`);

const server = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
server.on('error', (e) => {
    console.error(`[test] 无法启动 server: ${e.message}`);
    process.exit(1);
});

// ---- 行帧 + 请求/响应关联（手写，避免 readline 误切 U+2028/U+2029） ----
let buf = '';
let nextId = 0;
const pending = new Map();

function deliver(msg) {
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(`JSON-RPC error: ${JSON.stringify(msg.error)}`));
        else resolve(msg);
    }
}

server.stdout.setEncoding('utf8');
server.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            continue;
        }
        deliver(msg);
    }
});

server.stderr.setEncoding('utf8');
server.stderr.on('data', (d) => process.stderr.write(`[server-stderr] ${d}`));

server.on('exit', (code) => {
    const err = new Error(`server 提前退出 (code=${code})`);
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
});

function request(method, params) {
    const id = ++nextId;
    const msg = { jsonrpc: '2.0', id, method };
    if (params !== undefined) msg.params = params;
    const p = new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        // 单请求看门狗：30s 无响应即失败
        setTimeout(() => {
            if (pending.has(id)) {
                pending.delete(id);
                reject(new Error(`请求超时: ${method}`));
            }
        }, 30_000);
    });
    server.stdin.write(JSON.stringify(msg) + '\n');
    return p;
}

function assert(cond, label) {
    if (!cond) throw new Error(`断言失败: ${label}`);
    console.log(`  ✓ ${label}`);
}

async function main() {
    // 1. initialize
    const init = await request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'pi-mcp-test', version: '0.0.0' },
    });
    assert(init.result?.protocolVersion === '2024-11-05', 'initialize 返回 protocolVersion=2024-11-05');
    assert(init.result?.serverInfo?.name === 'pi-mcp', 'serverInfo.name=pi-mcp');
    assert(init.result?.capabilities?.tools !== undefined, 'capabilities.tools 存在');

    // 2. initialized 通知（不应有响应）
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    await new Promise((r) => setTimeout(r, 200));

    // 3. tools/list
    const tools = await request('tools/list');
    const names = (tools.result.tools || []).map((t) => t.name).sort();
    assert(
        JSON.stringify(names) === JSON.stringify(['pi_code_health', 'pi_code_reset', 'pi_code_run']),
        `tools/list 返回 3 个工具: ${names.join(', ')}`
    );

    // 4. tools/call(pi_code_health)
    const health = await request('tools/call', { name: 'pi_code_health', arguments: {} });
    assert(Array.isArray(health.result?.content) && health.result.content.length > 0, 'tools/call 返回 content 数组');
    const text = health.result.content[0].text;
    assert(typeof text === 'string' && text.length > 0, 'health 返回非空文本');
    let parsed = null;
    try {
        parsed = JSON.parse(text);
    } catch {
        /* keep null */
    }
    assert(
        parsed !== null && typeof parsed.pi === 'string' && typeof parsed.version === 'string',
        `health JSON 含 pi/version 字段 (version=${parsed?.version ?? '?'})`
    );
    console.log(`\n[test] health = ${text}`);
    console.log('\n[test] 全部通过 ✔');
}

const watchdog = setTimeout(() => {
    console.error('\n[test] 整体超时 60s ✘');
    server.kill();
    process.exit(1);
}, 60_000);

main()
    .catch((e) => {
        console.error(`\n[test] 失败 ✘: ${e.message}`);
        process.exitCode = 1;
    })
    .finally(() => {
        clearTimeout(watchdog);
        server.stdin.end();
        setTimeout(() => server.kill(), 500); // 兜底清理
    });
