import { describe, test, after, beforeEach, afterEach } from 'node:test';
import { expect, jest } from './support/harness.mjs';
globalThis.__MOCK_BASE__ = import.meta.url;
/**
 * 用量缓存管理 (Usage Cache) - SQLite 行级存储测试
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

jest.mock('../src/utils/logger.ts', () => ({
    __esModule: true,
    default: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
}));

const ORIGINAL_CWD = process.cwd();
let sandbox;

beforeEach(() => {
    sandbox = mkdtempSync(path.join(tmpdir(), 'usage-cache-sqlite-'));
    process.chdir(sandbox);
});

afterEach(async () => {
    try {
        const usageCache = await import('../src/ui-modules/usage-cache.ts');
        usageCache.closeDatabase();
    } catch { /* noop */ }

    process.chdir(ORIGINAL_CWD);
    if (sandbox) {
        rmSync(sandbox, { recursive: true, force: true });
        sandbox = null;
    }
});

after(() => {
    process.chdir(ORIGINAL_CWD);
});

describe('usage-cache sqlite storage', () => {
    test('初始为空时读取返回 null', async () => {
        const usageCache = await import('../src/ui-modules/usage-cache.ts');
        usageCache.setDatabaseDir(sandbox);

        const all = await usageCache.readUsageCache();
        expect(all).toBeNull();

        const provider = await usageCache.readProviderUsageCache('gemini-antigravity');
        expect(provider).toBeNull();
    });

    test('单 Provider 行级写入与读取', async () => {
        const usageCache = await import('../src/ui-modules/usage-cache.ts');
        usageCache.setDatabaseDir(sandbox);

        const geminiData = {
            providerType: 'gemini-antigravity',
            instances: [{ uuid: 'u1', name: 'acc-1', usage: { summary: { remainingPercent: 95 } } }]
        };

        await usageCache.updateProviderUsageCache('gemini-antigravity', geminiData);

        const readBack = await usageCache.readProviderUsageCache('gemini-antigravity');
        expect(readBack).toBeDefined();
        expect(readBack.providerType).toBe('gemini-antigravity');
        expect(readBack.instances[0].name).toBe('acc-1');
        expect(readBack.fromCache).toBe(true);
        expect(readBack.cachedAt).toBeDefined();

        // 另一 provider 应仍为 null
        const other = await usageCache.readProviderUsageCache('trae');
        expect(other).toBeNull();
    });

    test('全量读取与全量写入兼容性', async () => {
        const usageCache = await import('../src/ui-modules/usage-cache.ts');
        usageCache.setDatabaseDir(sandbox);

        const fullData = {
            timestamp: '2026-11-11T09:00:00.000Z',
            providers: {
                zed: { providerType: 'zed', quota: 100 },
                trae: { providerType: 'trae', quota: 200 }
            }
        };

        await usageCache.writeUsageCache(fullData);

        const all = await usageCache.readUsageCache();
        expect(all).toBeDefined();
        expect(all.timestamp).toBe('2026-11-11T09:00:00.000Z');
        expect(Object.keys(all.providers).sort()).toEqual(['trae', 'zed']);
        expect(all.providers.zed.quota).toBe(100);

        // 单 Provider 读取也是一致的
        const zed = await usageCache.readProviderUsageCache('zed');
        expect(zed.quota).toBe(100);
        expect(zed.cachedAt).toBe('2026-11-11T09:00:00.000Z');
    });

    test('初始化配置 busy_timeout=5000 且 PRAGMA/SCHEMA 失败时关闭连接不泄漏', async () => {
        const usageCache = await import('../src/ui-modules/usage-cache.ts');
        usageCache.setDatabaseDir(sandbox);

        // 先构造损坏的 db 文件，触发 SCHEMA/PRAGMA 执行异常
        writeFileSync(path.join(sandbox, 'usage-cache.db'), 'not-a-valid-sqlite-database');
        const closeSpy = jest.spyOn(DatabaseSync.prototype, 'close');
        try {
            // readUsageCache 内部捕获并日志，但 ensureInitialized 必须已关闭损坏句柄
            const res = await usageCache.readUsageCache();
            expect(res).toBeNull();
            expect(closeSpy).toHaveBeenCalled();
        } finally {
            closeSpy.mockRestore();
        }

        // 删除损坏文件后应可重新正常初始化并写入（验证 PRAGMA busy_timeout=5000 且 db 未卡在半初始化状态）
        rmSync(path.join(sandbox, 'usage-cache.db'), { force: true });
        const origExec = DatabaseSync.prototype.exec;
        const execSpy = jest.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (sql) {
            return origExec.call(this, sql);
        });
        try {
            await usageCache.updateProviderUsageCache('zed', { ok: true });
            const sqlCalls = execSpy.mock.calls.map(([sql]) => String(sql));
            expect(sqlCalls.some((s) => s.includes('PRAGMA busy_timeout = 5000'))).toBe(true);
        } finally {
            execSpy.mockRestore();
        }
        const verify = await usageCache.readProviderUsageCache('zed');
        expect(verify.ok).toBe(true);
        usageCache.closeDatabase();

        // 直接打开验证 busy_timeout（在新建库上触发初始化后检查）
        const checkDb = new DatabaseSync(path.join(sandbox, 'usage-cache.db'));
        try {
            const tables = checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='provider_usage_cache'").all();
            expect(tables).toHaveLength(1);
        } finally {
            checkDb.close();
        }
    });

    test('事务失败且 ROLLBACK 本身抛错时不覆盖原错误处理流程', async () => {
        const usageCache = await import('../src/ui-modules/usage-cache.ts');
        usageCache.setDatabaseDir(sandbox);
        await usageCache.updateProviderUsageCache('zed', { seed: 1 });

        const origExec = DatabaseSync.prototype.exec;
        const execSpy = jest.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (sql) {
            if (String(sql).trim().toUpperCase() === 'ROLLBACK') {
                throw new Error('rollback failed');
            }
            return origExec.call(this, sql);
        });
        const origPrepare = DatabaseSync.prototype.prepare;
        const prepareSpy = jest.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (sql) {
            if (String(sql).includes('INSERT INTO provider_usage_cache')) {
                return {
                    run() {
                        throw new Error('insert failed');
                    }
                };
            }
            return origPrepare.call(this, sql);
        });

        try {
            // 不应因 ROLLBACK 抛错而引发 unhandledRejection
            await expect(usageCache.updateProviderUsageCache('zed', { seed: 2 })).resolves.toBeUndefined();
            await expect(usageCache.writeUsageCache({ providers: { zed: { seed: 3 } } })).resolves.toBeUndefined();
        } finally {
            prepareSpy.mockRestore();
            execSpy.mockRestore();
        }
    });

});
