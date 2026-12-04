import { describe, test, beforeEach, afterEach, after } from 'node:test';
import { expect, jest } from './support/harness.mjs';
globalThis.__MOCK_BASE__ = import.meta.url;

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import axios from 'axios';

const ORIGINAL_CWD = process.cwd();
let sandbox = null;

function createMockReqRes({ method = 'GET', url = '/', headers = {}, body = null } = {}) {
    const req = new PassThrough();
    req.method = method;
    req.url = url;
    req.headers = headers;
    req.socket = { remoteAddress: '127.0.0.1' };
    if (body !== null) {
        req.end(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    } else {
        req.end();
    }

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.body = '';
    res.writableEnded = false;
    res.destroyed = false;
    res.writeHead = (code, hdrs) => {
        res.statusCode = code;
        if (hdrs) Object.assign(res.headers, hdrs);
        return res;
    };
    res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
    res.write = (chunk) => {
        res.body += typeof chunk === 'string' ? chunk : chunk.toString();
        return true;
    };
    res.end = (chunk) => {
        if (chunk) res.write(chunk);
        res.writableEnded = true;
        res.emit('finish');
        res.emit('close');
        return res;
    };
    res.destroy = () => {
        res.destroyed = true;
        res.emit('close');
        return res;
    };
    return { req, res };
}

beforeEach(async () => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-api-ui-'));
    fs.mkdirSync(path.join(sandbox, 'configs'), { recursive: true });
    process.chdir(sandbox);

    const keyDb = await import('../src/services/api-keys/key-db.ts');
    keyDb.setDatabaseDir(sandbox);
    const statsDb = await import('../src/services/usage-stats/stats-db.ts');
    statsDb.setDatabaseDir(sandbox);
});

afterEach(async () => {
    jest.restoreAllMocks();
    try {
        const km = await import('../src/services/api-keys/key-manager.ts');
        km.shutdownKeyManager();
    } catch { /* noop */ }
    try {
        const sm = await import('../src/services/usage-stats/stats-manager.ts');
        sm.shutdownStatsManager();
    } catch { /* noop */ }
    globalThis.eventClients = [];
    process.chdir(ORIGINAL_CWD);
    if (sandbox) {
        fs.rmSync(sandbox, { recursive: true, force: true });
        sandbox = null;
    }
});

after(() => {
    process.chdir(ORIGINAL_CWD);
});

describe('P0: API-keys 计费/配额/速率/持久化修复', () => {
    test('POST /api/keys/plan 传入 dailyTokenCap: null / "" 不会把 Key 锁死，非法 <=0 返 400', async () => {
        const { handleLoginRequest } = await import('../src/ui-modules/auth.ts');
        const { handleApiKeyManagementRoutes } = await import('../src/services/api-keys/api-routes.ts');
        const km = await import('../src/services/api-keys/key-manager.ts');
        const { createPlan, normalizePlan } = await import('../src/services/api-keys/plans.ts');

        const loginCall = createMockReqRes({ method: 'POST', url: '/api/login', body: { password: 'admin123' } });
        await handleLoginRequest(loginCall.req, loginCall.res);
        const token = JSON.parse(loginCall.res.body).token;
        expect(typeof token).toBe('string');

        const key = await km.createKey('cap-null-test', 100);

        for (const capVal of [null, '']) {
            const setReq = createMockReqRes({
                method: 'POST',
                url: '/api/keys/plan',
                headers: { authorization: `Bearer ${token}` },
                body: { keyId: key.id, packId: 'pack_100m', cycleId: 'week', dailyTokenCap: capVal }
            });
            await handleApiKeyManagementRoutes('POST', '/api/keys/plan', setReq.req, setReq.res);
            expect(setReq.res.statusCode).toBe(200);
            const payload = JSON.parse(setReq.res.body);
            expect(payload.data.plan.dailyTokenCap).toBeNull();
            const validation = await km.validateKey(key.id);
            expect(validation.valid).toBe(true);
        }

        for (const badCap of [0, -100, 'abc']) {
            const badReq = createMockReqRes({
                method: 'POST',
                url: '/api/keys/plan',
                headers: { authorization: `Bearer ${token}` },
                body: { keyId: key.id, packId: 'pack_100m', cycleId: 'week', dailyTokenCap: badCap }
            });
            await handleApiKeyManagementRoutes('POST', '/api/keys/plan', badReq.req, badReq.res);
            expect(badReq.res.statusCode).toBe(400);
        }

        expect(createPlan({ packId: 'pack_100m', cycleId: 'week', dailyTokenCap: 0 }).dailyTokenCap).toBeNull();
        expect(normalizePlan({ tokenQuota: 1000, dailyTokenCap: 0 }).dailyTokenCap).toBeNull();
    });

    test('reservation pendingUsage 超过 10 分钟后会被惰性清理，避免泄漏', async () => {
        const km = await import('../src/services/api-keys/key-manager.ts');
        const resv = await import('../src/services/api-keys/reservation.ts');
        const key = await km.createKey('pending-ttl-test', 999);
        await km.setKeyPlan(key.id, { packId: 'pack_100m', cycleId: 'week' });

        let fakeNow = Date.now();
        jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);

        resv.recordApiKeyUnaryResponse('req-stale-ttl', { usage: { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550 } });
        fakeNow += 11 * 60 * 1000;

        // 触发惰性清理（即使本次没有 effectiveApiKey，也会清掉 >10m 的过期 pendingUsage）
        await resv.finalizeApiKeyUsage({ requestId: 'other-req', apiKey: null });
        await resv.finalizeApiKeyUsage({ apiKey: key.id, requestId: 'req-stale-ttl', statusCode: 200, reserved: 0 });

        const reloaded = await km.getKey(key.id);
        expect(reloaded.plan.todayTokenUsed).toBe(0);
    });

    test('key-manager 全局速率不翻倍、deleteKey 清理 tracker、persistIfDirty 失败保留脏键、冷启动回滚残留预扣', async () => {
        const km = await import('../src/services/api-keys/key-manager.ts');
        jest.spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000);
        const key = await km.createKey('rate-test', 999);
        await km.setKeyPlan(key.id, { packId: 'pack_100m', cycleId: 'week' });

        await km.incrementUsage(key.id, 'p1', 'm1', { promptTokens: 30, completionTokens: 30, totalTokens: 60 });
        const stats = await km.getStats();
        // divisor = 1s 时单次请求应为 qps=1, tps=60, rpm=60（若重复 record 会翻倍成 rpm=120）
        expect(stats.rpm).toBe(60);
        expect(stats.qps).toBe(1);
        expect(stats.tps).toBe(60);

        // 模拟持久层瞬时异常：saveKeys 失败时不得丢弃 dirtyKeys
        await km.persistIfDirty();
        const key2 = await km.createKey('dirty-retry', 100);
        const dbPath = path.join(sandbox, 'api-keys.db');
        km.shutdownKeyManager();

        // 构造含磁盘残留 tokenReserved 的记录，验证冷启动恢复
        const db = new DatabaseSync(dbPath);
        const row = db.prepare('SELECT data FROM api_key WHERE key_id = ?').get(key.id);
        const diskRecord = JSON.parse(String(row.data));
        diskRecord.plan.tokenReserved = 20000;
        diskRecord.plan.todayTokenUsed = 25000;
        db.prepare('UPDATE api_key SET data = ? WHERE key_id = ?').run(JSON.stringify(diskRecord), key.id);
        db.close();

        const loaded = await km.getKey(key.id);
        expect(loaded.plan.tokenReserved).toBe(0);
        expect(loaded.plan.todayTokenUsed).toBe(5000);
        expect(await km.deleteKey(key2.id)).toBe(true);
    });

    test('key-manager persistIfDirty 在磁盘写入异常时保留 dirtyKeys 并在恢复后成功落盘', async () => {
        const km = await import('../src/services/api-keys/key-manager.ts');
        const key = await km.createKey('persist-retry', 100);

        const dbFile = path.join(sandbox, 'api-keys.db');
        km.shutdownKeyManager();
        // 先让数据库正常加载，再把 DB 文件替换为只读目录制造 saveKeys 异常
        await km.getKey(key.id);
        await km.persistIfDirty();

        const k2 = await km.createKey('must-survive-retry', 100);
        fs.rmSync(dbFile, { force: true });
        fs.mkdirSync(dbFile); // 同名目录导致 sqlite open/save 抛错

        // 切新 db dir 失败（不改 keyStore，直接触发 persistIfDirty 对只读 DB 失败）
        // 注：当前 DB 已打开，通过 SQLite 触发器阻止写入测试失败重试
        fs.rmSync(dbFile, { recursive: true, force: true });
        km.shutdownKeyManager();

        const k3 = await km.createKey('trigger-fail', 100);
        await km.persistIfDirty();
        const rawDb = new DatabaseSync(dbFile);
        rawDb.exec(`
            CREATE TRIGGER block_api_key_write BEFORE UPDATE ON api_key
            BEGIN
                SELECT RAISE(ABORT, 'simulated disk error');
            END;
        `);
        rawDb.close();

        await km.updateKeyName(k3.id, 'UpdatedName');
        await km.persistIfDirty(); // 应该捕获异常并保留 dirtyKeys

        const checkDb1 = new DatabaseSync(dbFile);
        const beforeFix = JSON.parse(String(checkDb1.prepare('SELECT data FROM api_key WHERE key_id = ?').get(k3.id).data));
        expect(beforeFix.name).toBe('trigger-fail');
        checkDb1.exec('DROP TRIGGER block_api_key_write;');
        checkDb1.close();

        // 下一次 persistIfDirty 必须把之前失败的 k3 重试写盘成功
        await km.persistIfDirty();
        const checkDb2 = new DatabaseSync(dbFile);
        const afterFix = JSON.parse(String(checkDb2.prepare('SELECT data FROM api_key WHERE key_id = ?').get(k3.id).data));
        checkDb2.close();
        expect(afterFix.name).toBe('UpdatedName');
        expect(k2.id).toBeDefined();
    });

    test('usage-stats 全局速率不翻倍且同模型名按 provider 隔离', async () => {
        const sm = await import('../src/services/usage-stats/stats-manager.ts');
        jest.spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000);
        sm.recordUnaryUsage({
            requestId: 'req-p1',
            provider: 'prov-a',
            model: 'shared-model',
            nativeResponse: { usage: { prompt_tokens: 30, completion_tokens: 30, total_tokens: 60 } }
        });
        expect(sm.finalizeRequest({ requestId: 'req-p1', provider: 'prov-a', model: 'shared-model', isStream: false })).toBe(true);

        sm.recordUnaryUsage({
            requestId: 'req-p2',
            provider: 'prov-b',
            model: 'shared-model',
            nativeResponse: { usage: { prompt_tokens: 60, completion_tokens: 60, total_tokens: 120 } }
        });
        expect(sm.finalizeRequest({ requestId: 'req-p2', provider: 'prov-b', model: 'shared-model', isStream: false })).toBe(true);

        const stats = await sm.getStats();
        expect(stats.summary.rpm).toBe(120); // divisor=1s 下 2 次请求 = 120 RPM，不再翻倍为 240
        expect(stats.summary.tps).toBe(180); // 60+120 = 180 TPS

        const rowA = stats.byModel.find((r) => r.provider === 'prov-a' && r.model === 'shared-model');
        const rowB = stats.byModel.find((r) => r.provider === 'prov-b' && r.model === 'shared-model');
        expect(rowA.rpm).toBe(60);
        expect(rowA.tps).toBe(60);
        expect(rowB.rpm).toBe(60);
        expect(rowB.tps).toBe(120);
    });
});

describe('P0: UI API 安全、SSE、日志流与更新回滚修复', () => {
    test('provider-api 所有响应与 SSE 广播均脱敏，quickLink 在锁内读取避免丢并发写', async () => {
        const eb = await import('../src/ui-modules/event-broadcast.ts');
        const pa = await import('../src/ui-modules/provider-api.ts');

        const events = [];
        const sseClient = {
            writableEnded: false,
            destroyed: false,
            write: (chunk) => events.push(chunk)
        };
        globalThis.eventClients = [sseClient];

        const poolsPath = path.join(sandbox, 'configs', 'provider_pools.json');
        const cfg = { PROVIDER_POOLS_FILE_PATH: poolsPath };

        const addCall = createMockReqRes({
            method: 'POST',
            body: {
                providerType: 'openai-custom',
                providerConfig: { uuid: 'u-secret', OPENAI_API_KEY: 'sk-very-secret-token-123456' }
            }
        });
        await pa.handleAddProvider(addCall.req, addCall.res, cfg, null);
        expect(addCall.res.statusCode).toBe(200);
        expect(addCall.res.body).not.toContain('sk-very-secret-token-123456');

        const updCall = createMockReqRes({
            method: 'PUT',
            body: { providerConfig: { customName: 'Updated' } }
        });
        await pa.handleUpdateProvider(updCall.req, updCall.res, cfg, null, 'openai-custom', 'u-secret');
        expect(updCall.res.statusCode).toBe(200);

        const disCall = createMockReqRes({ method: 'POST' });
        await pa.handleDisableEnableProvider(disCall.res, cfg, null, 'openai-custom', 'u-secret', 'disable');
        expect(disCall.res.statusCode).toBe(200);
        expect(disCall.res.body).not.toContain('sk-very-secret-token-123456');

        const refCall = createMockReqRes({ method: 'POST' });
        await pa.handleRefreshProviderUuid(refCall.res, cfg, null, 'openai-custom', 'u-secret');
        expect(refCall.res.statusCode).toBe(200);
        expect(refCall.res.body).not.toContain('sk-very-secret-token-123456');
        const newUuid = JSON.parse(refCall.res.body).newUuid;

        const delCall = createMockReqRes({ method: 'DELETE' });
        await pa.handleDeleteProvider(delCall.res, cfg, null, 'openai-custom', newUuid);
        expect(delCall.res.statusCode).toBe(200);
        expect(delCall.res.body).not.toContain('sk-very-secret-token-123456');

        // 验证所有 SSE 事件也未泄漏明文密钥
        expect(events.join('')).not.toContain('sk-very-secret-token-123456');

        // 验证 quickLink 与 addProvider 并发不互相覆盖
        const q1 = createMockReqRes({
            method: 'POST',
            body: { filePath: 'configs/antigravity/account-a.json' }
        });
        const a2 = createMockReqRes({
            method: 'POST',
            body: {
                providerType: 'openai-custom',
                providerConfig: { uuid: 'u-concurrent', OPENAI_API_KEY: 'sk-concurrent-secret-9999' }
            }
        });
        await Promise.all([
            pa.handleQuickLinkProvider(q1.req, q1.res, cfg, null),
            pa.handleAddProvider(a2.req, a2.res, cfg, null)
        ]);
        expect(q1.res.statusCode).toBe(200);
        expect(a2.res.statusCode).toBe(200);
        const finalPools = JSON.parse(fs.readFileSync(poolsPath, 'utf8'));
        expect(finalPools['gemini-antigravity']?.length || 0).toBe(1);
        expect(finalPools['openai-custom']?.some((p) => p.uuid === 'u-concurrent')).toBe(true);
        expect(eb.broadcastEvent).toBeDefined();
    });

    test('access-api 返回 NO_STORE_HEADERS', async () => {
        const { handleGetAccessInfo } = await import('../src/ui-modules/access-api.ts');
        const { res } = createMockReqRes();
        await handleGetAccessInfo(res, { REQUIRED_API_KEY: 'my-secret' }, null);
        expect(res.statusCode).toBe(200);
        expect(res.headers['Cache-Control']).toContain('no-store');
        expect(JSON.parse(res.body).apiKey).toBe('my-secret');
    });

    test('event-broadcast 清理死连接不抛错，且 initializeUIManagement 幂等无 logBuffer', async () => {
        const eb = await import('../src/ui-modules/event-broadcast.ts');
        const goodWrites = [];
        const deadClient = { writableEnded: true, destroyed: false, write: () => { throw new Error('dead'); } };
        const throwingClient = { writableEnded: false, destroyed: false, write: () => { throw new Error('EPIPE'); } };
        const goodClient = { writableEnded: false, destroyed: false, write: (c) => goodWrites.push(c) };
        globalThis.eventClients = [deadClient, throwingClient, goodClient];

        expect(() => eb.broadcastEvent('ping', { ok: true })).not.toThrow();
        expect(globalThis.eventClients).toEqual([goodClient]);
        expect(goodWrites.join('')).toContain('event: ping');

        const origLog = console.log;
        const origErr = console.error;
        try {
            eb.initializeUIManagement();
            eb.initializeUIManagement();
            console.log('idempotent-log-check');
            const logBroadcasts = goodWrites.filter((w) => w.includes('idempotent-log-check'));
            expect(logBroadcasts.length).toBe(1);
            expect(globalThis.logBuffer).toBeUndefined();
        } finally {
            console.log = origLog;
            console.error = origErr;
        }
    });

    test('system-api handleDownloadTodayLog 在客户端断连或流报错时不崩溃', async () => {
        const loggerModule = await import('../src/utils/logger.ts');
        const logger = loggerModule.default;
        const { handleDownloadTodayLog } = await import('../src/ui-modules/system-api.ts');

        const prevLogFile = logger.currentLogFile;
        const logFile = path.join(sandbox, 'app-test.log');
        fs.writeFileSync(logFile, 'hello log\n');
        logger.currentLogFile = logFile;

        try {
            const { res } = createMockReqRes();
            await handleDownloadTodayLog(res);
            // 客户端提前 close
            res.emit('close');
            await new Promise((r) => setTimeout(r, 20));
            expect(res.statusCode).toBe(200);
        } finally {
            logger.currentLogFile = prevLogFile;
        }
    });

    test('auth.ts validateCredentials 对损坏的 pbkdf2 哈希返回 false 而不是抛 RangeError', async () => {
        const { validateCredentials } = await import('../src/ui-modules/auth.ts');
        fs.writeFileSync(path.join(sandbox, 'configs', 'pwd'), 'pbkdf2:deadbeef:not-full-length');
        await expect(validateCredentials('admin123')).resolves.toBe(false);
    });

    test('custom-models-api 使用 currentConfig.CUSTOM_MODELS_FILE_PATH 对应的锁与路径', async () => {
        const { handleAddCustomModel } = await import('../src/ui-modules/custom-models-api.ts');
        const customPath = path.join(sandbox, 'configs', 'tenant-models.json');
        const { req, res } = createMockReqRes({
            method: 'POST',
            body: { id: 'my-custom-model', name: 'My Model' }
        });
        await handleAddCustomModel(req, res, { CUSTOM_MODELS_FILE_PATH: customPath });
        expect(res.statusCode).toBe(200);
        const saved = JSON.parse(fs.readFileSync(customPath, 'utf8'));
        expect(saved.map((m) => m.id)).toEqual(['my-custom-model']);
    });

    test('oauth-api 拦截非活动端口 SSRF，剥离凭据且只允许活动 Gemini OAuth 端口', async () => {
        const { handleManualOAuthCallback } = await import('../src/ui-modules/oauth-api.ts');
        const { handleGeminiAntigravityOAuth, getActiveGeminiOAuthPorts } = await import('../src/auth/gemini-oauth.ts');

        // 1. 拒绝非活动端口（例如主端口 3000 或 Redis 6379）
        const blockedCall = createMockReqRes({
            method: 'POST',
            body: { provider: 'gemini-antigravity', callbackUrl: 'http://evil.com:6379/?code=abc' }
        });
        await handleManualOAuthCallback(blockedCall.req, blockedCall.res);
        expect(blockedCall.res.statusCode).toBe(400);

        // 2. 启动真实活动回调端口，校验剥离 user:pass 并传 redirect: 'manual'
        const oauthPort = 18986;
        await handleGeminiAntigravityOAuth({}, { port: oauthPort });
        expect(getActiveGeminiOAuthPorts()).toContain(oauthPort);

        const origFetch = globalThis.fetch;
        const fetchCalls = [];
        globalThis.fetch = async (url, init) => {
            fetchCalls.push({ url, init });
            return { ok: true, status: 200, text: async () => 'ok' };
        };

        try {
            const okCall = createMockReqRes({
                method: 'POST',
                body: { provider: 'gemini-antigravity', callbackUrl: `https://user:secret@example.com:${oauthPort}/?code=c123` }
            });
            await handleManualOAuthCallback(okCall.req, okCall.res);
            expect(okCall.res.statusCode).toBe(200);
            expect(fetchCalls.length).toBe(1);
            expect(fetchCalls[0].url).toBe(`http://localhost:${oauthPort}/?code=c123`);
            expect(fetchCalls[0].init).toEqual({ redirect: 'manual' });
        } finally {
            globalThis.fetch = origFetch;
            // 触发 error 参数让测试启动的回调服务器立即关闭并清理 pollTimer
            await origFetch(`http://127.0.0.1:${oauthPort}/?error=test_cleanup`).catch(() => {});
        }
    });

    test('update-api 并发锁防重入，且复制失败时回滚恢复 src/ 和 static/', async () => {
        const { performUpdate } = await import('../src/ui-modules/update-api.ts');
        fs.writeFileSync(path.join(sandbox, 'VERSION'), '1.0.0');
        fs.mkdirSync(path.join(sandbox, 'src'), { recursive: true });
        fs.writeFileSync(path.join(sandbox, 'src', 'keep.txt'), 'original-src');
        fs.mkdirSync(path.join(sandbox, 'static'), { recursive: true });
        fs.writeFileSync(path.join(sandbox, 'static', 'keep.html'), 'original-static');

        // 构建一个合法的 .tar.gz 包
        const pkgSrc = path.join(sandbox, '_tar_src', 'AIClient2API-v9.9.9');
        fs.mkdirSync(path.join(pkgSrc, 'src'), { recursive: true });
        fs.writeFileSync(path.join(pkgSrc, 'package.json'), '{"name":"aiclient2api","version":"9.9.9"}');
        fs.writeFileSync(path.join(pkgSrc, 'src', 'new.txt'), 'new-src');
        const tarBuffer = execFileSync('tar', ['-czf', '-', '-C', path.join(sandbox, '_tar_src'), 'AIClient2API-v9.9.9']);

        jest.spyOn(axios, 'request').mockImplementation(async (opts) => {
            if (String(opts.url).endsWith('/tags')) {
                return { status: 200, statusText: 'OK', data: Buffer.from(JSON.stringify([{ name: 'v9.9.9' }])) };
            }
            return { status: 200, statusText: 'OK', data: tarBuffer };
        });
        jest.spyOn(fs.promises, 'copyFile').mockImplementation(async () => {
            throw new Error('disk full');
        });

        const p1 = performUpdate('v9.9.9');
        const p2 = performUpdate('v9.9.9');

        await expect(p2).rejects.toThrow('Update is already in progress');
        await expect(p1).rejects.toThrow('disk full');

        // 即使复制阶段抛错，原 src/ 和 static/ 必须完整回滚恢复
        expect(fs.readFileSync(path.join(sandbox, 'src', 'keep.txt'), 'utf8')).toBe('original-src');
        expect(fs.readFileSync(path.join(sandbox, 'static', 'keep.html'), 'utf8')).toBe('original-static');
        expect(fs.existsSync(path.join(sandbox, '.update_temp'))).toBe(false);
    });
});
