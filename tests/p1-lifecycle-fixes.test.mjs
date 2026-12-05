import { describe, test, beforeEach, afterEach, after } from 'node:test';
import { expect, jest } from './support/harness.mjs';
globalThis.__MOCK_BASE__ = import.meta.url;

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

jest.mock('../src/utils/logger.ts', () => ({
    __esModule: true,
    default: {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
        initialize: () => {},
        cleanupOldLogs: () => {}
    }
}));

const ORIGINAL_CWD = process.cwd();
let sandbox = null;

beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-lifecycle-'));
    fs.mkdirSync(path.join(sandbox, 'configs'), { recursive: true });
    process.chdir(sandbox);
});

afterEach(async () => {
    jest.restoreAllMocks();
    try {
        const { serviceInstances } = await import('../src/providers/adapter.ts');
        for (const k of Object.keys(serviceInstances)) {
            delete serviceInstances[k];
        }
    } catch { /* noop */ }
    try {
        const { setProviderPoolManager } = await import('../src/providers/pool-context.ts');
        setProviderPoolManager(null);
    } catch { /* noop */ }
    try {
        const keyDb = await import('../src/services/api-keys/key-db.ts');
        keyDb.setDatabaseDir(null);
    } catch { /* noop */ }
    try {
        const statsDb = await import('../src/services/usage-stats/stats-db.ts');
        statsDb.setDatabaseDir(null);
    } catch { /* noop */ }

    process.chdir(ORIGINAL_CWD);
    if (sandbox) {
        fs.rmSync(sandbox, { recursive: true, force: true });
        sandbox = null;
    }
});

after(() => {
    process.chdir(ORIGINAL_CWD);
});

describe('P1: 池节点驱逐、reloadConfig 释放与心跳刷新过滤', () => {
    test('config-api reloadConfig 调用 invalidateServiceAdapter/dispose() 而不是裸 delete', async () => {
        fs.writeFileSync(path.join(sandbox, 'configs', 'config.json'), JSON.stringify({
            REQUIRED_API_KEY: 'test-key',
            MODEL_PROVIDER: 'openai-custom'
        }));

        const { serviceInstances } = await import('../src/providers/adapter.ts');
        const { reloadConfig } = await import('../src/ui-modules/config-api.ts');

        const disposePool = jest.fn();
        const disposeSingleton = jest.fn();
        serviceInstances['openai-codex-oauthstale-1'] = { dispose: disposePool };
        serviceInstances['zednode-1'] = {
            config: { MODEL_PROVIDER: 'zed', uuid: 'node-1' },
            dispose: disposeSingleton
        };

        await reloadConfig(null);

        expect(disposePool).toHaveBeenCalledTimes(1);
        expect(disposeSingleton).toHaveBeenCalledTimes(1);
        expect(serviceInstances['openai-codex-oauthstale-1']).toBeUndefined();
        expect(serviceInstances['zednode-1']).toBeUndefined();
    });

    test('initApiService 仅驱逐被移除的 <provider><uuid> 池节点，保留非池单例适配器', async () => {
        const { serviceInstances } = await import('../src/providers/adapter.ts');
        const { initApiService } = await import('../src/services/service-manager.ts');
        const { setProviderPoolManager } = await import('../src/providers/pool-context.ts');

        const disposeRemoved = jest.fn();
        const disposeActive = jest.fn();
        const disposeSingletonBase = jest.fn();
        const disposeSingletonVariant = jest.fn();

        // 模拟已有池节点和两个非池单例（含自定义后缀变体 openai-custom-1）
        serviceInstances['openai-codex-oauthremoved-uuid'] = { dispose: disposeRemoved };
        serviceInstances['openai-codex-oauthkept-uuid'] = {
            config: { MODEL_PROVIDER: 'openai-codex-oauth', uuid: 'kept-uuid' },
            dispose: disposeActive,
            initialize: async () => {}
        };
        serviceInstances['openai-custom'] = { dispose: disposeSingletonBase };
        serviceInstances['openai-custom-1'] = { dispose: disposeSingletonVariant };

        const fakePoolManager = {
            providerPools: {
                'openai-codex-oauth': [
                    { uuid: 'removed-uuid', OPENAI_API_KEY: 'k1' },
                    { uuid: 'kept-uuid', OPENAI_API_KEY: 'k2' }
                ]
            },
            initializeProviderStatus: jest.fn()
        };
        setProviderPoolManager(fakePoolManager);

        await initApiService({
            MODEL_PROVIDER: 'openai-custom',
            providerPools: {
                'openai-codex-oauth': [
                    { uuid: 'kept-uuid', isDisabled: true }
                ]
            }
        });

        expect(disposeRemoved).toHaveBeenCalledTimes(1);
        expect(serviceInstances['openai-codex-oauthremoved-uuid']).toBeUndefined();

        expect(disposeActive).not.toHaveBeenCalled();
        expect(serviceInstances['openai-codex-oauthkept-uuid']).toBeDefined();

        // 非池单例不能被误删
        expect(disposeSingletonBase).not.toHaveBeenCalled();
        expect(serviceInstances['openai-custom']).toBeDefined();
        expect(disposeSingletonVariant).not.toHaveBeenCalled();
        expect(serviceInstances['openai-custom-1']).toBeDefined();
    });

    test('initializeAPIManagement 每轮动态获取 poolManager 且跳过已从 providerStatus 移除的节点', async () => {
        const { initializeAPIManagement } = await import('../src/services/api-manager.ts');
        const { setProviderPoolManager } = await import('../src/providers/pool-context.ts');

        const enqueueRefresh = jest.fn();
        const singletonRefresh = jest.fn().mockResolvedValue(true);

        const services = {
            'zedactive-1': {
                config: { MODEL_PROVIDER: 'zed', uuid: 'active-1' }
            },
            'zeddeleted-2': {
                config: { MODEL_PROVIDER: 'zed', uuid: 'deleted-2' }
            },
            'openai-custom': {
                refreshToken: singletonRefresh
            }
        };

        // 构造时 poolManager 尚未设置，验证每轮 tick 动态读取
        setProviderPoolManager(null);
        const tick = initializeAPIManagement(services);

        setProviderPoolManager({
            providerStatus: {
                zed: [
                    { uuid: 'active-1', type: 'zed', config: { uuid: 'active-1' } }
                ]
            },
            _enqueueRefresh: enqueueRefresh
        });

        await tick();

        // 仅对仍在 providerStatus 中的 active-1 入队刷新，不给 deleted-2 捏造伪 ProviderStatus
        expect(enqueueRefresh).toHaveBeenCalledTimes(1);
        expect(enqueueRefresh).toHaveBeenCalledWith('zed', expect.objectContaining({ uuid: 'active-1' }));
        expect(singletonRefresh).toHaveBeenCalledTimes(1);
    });
});

describe('P1: key-db / stats-db ensureDb 异常时关闭 SQLite 句柄', () => {
    test('key-db ensureDb 在 PRAGMA/SCHEMA 抛错时调用 database.close() 并允许后续正常建库', async () => {
        const keyDb = await import('../src/services/api-keys/key-db.ts');
        keyDb.setDatabaseDir(sandbox);
        fs.writeFileSync(path.join(sandbox, 'api-keys.db'), 'corrupt-sqlite-header');

        const closeSpy = jest.spyOn(DatabaseSync.prototype, 'close');
        expect(() => keyDb.loadAllKeys()).toThrow();
        expect(closeSpy).toHaveBeenCalledTimes(1);
        closeSpy.mockRestore();

        // 清理坏文件后应能正常重新打开（db 与 initialized 均未卡死）
        fs.rmSync(path.join(sandbox, 'api-keys.db'), { force: true });
        expect(keyDb.loadAllKeys()).toEqual({});
        keyDb.shutdown();
    });

    test('stats-db ensureDb 在 PRAGMA/SCHEMA 抛错时调用 database.close() 并允许后续正常建库', async () => {
        const statsDb = await import('../src/services/usage-stats/stats-db.ts');
        statsDb.setDatabaseDir(sandbox);
        fs.writeFileSync(path.join(sandbox, 'model-usage-stats.db'), 'corrupt-sqlite-header');

        const closeSpy = jest.spyOn(DatabaseSync.prototype, 'close');
        expect(() => statsDb.queryDates()).toThrow();
        expect(closeSpy).toHaveBeenCalledTimes(1);
        closeSpy.mockRestore();

        fs.rmSync(path.join(sandbox, 'model-usage-stats.db'), { force: true });
        expect(statsDb.queryDates()).toEqual([]);
        statsDb.shutdown();
    });
});
