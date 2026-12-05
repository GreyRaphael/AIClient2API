import { describe, test, afterEach } from 'node:test';
import { expect, jest } from './support/harness.mjs';

import { ProviderPoolManager } from '../src/providers/provider-pool-manager.ts';

function makeNode(uuid, overrides = {}) {
    return {
        uuid,
        checkModelName: 'test-model',
        isHealthy: true,
        isDisabled: false,
        usageCount: 0,
        lastUsed: null,
        ...overrides
    };
}

function createManagerForPools(providerPools, options = {}) {
    return new ProviderPoolManager(providerPools, {
        logLevel: 'error',
        saveDebounceTime: 10,
        ...options
    });
}

function createManager(nodes, options = {}) {
    return createManagerForPools({ 'openai-custom': nodes }, options);
}

function stopSaveTimer(manager) {
    manager?.persistence?.dispose();
    for (const timer of Object.values(manager?.refreshBufferTimers || {})) {
        clearTimeout(timer);
    }
}

describe('ProviderPoolManager selection characterization', () => {
    let manager;

    afterEach(() => {
        if (manager) stopSaveTimer(manager);
        manager = null;
    });

    test('returns null for invalid or unknown provider types', async () => {
        manager = createManager([makeNode('a')]);

        expect(await manager.selectProvider('')).toBeNull();
        expect(await manager.selectProvider('not-registered')).toBeNull();
        stopSaveTimer(manager);
    });

    test('returns null when every node is unhealthy or disabled', async () => {
        manager = createManager([
            makeNode('a', { isHealthy: false }),
            makeNode('b', { isDisabled: true })
        ]);

        expect(await manager.selectProvider('openai-custom')).toBeNull();
        stopSaveTimer(manager);
    });

    test('selects the least recently used healthy node', async () => {
        manager = createManager([
            makeNode('a', { lastUsed: '2020-01-01T00:00:00.000Z' }),
            makeNode('b', { lastUsed: '2021-01-01T00:00:00.000Z' })
        ]);

        const selected = await manager.selectProvider('openai-custom');
        expect(selected.uuid).toBe('a');
        expect(selected.usageCount).toBe(1);
        stopSaveTimer(manager);
    });

    test('rotates between equally fresh nodes', async () => {
        manager = createManager([makeNode('a'), makeNode('b')]);

        const first = await manager.selectProvider('openai-custom');
        const second = await manager.selectProvider('openai-custom');

        expect(first.uuid).not.toBe(second.uuid);
        stopSaveTimer(manager);
    });

    test('avoids nodes whose concurrency queue is full', async () => {
        manager = createManager([makeNode('a'), makeNode('b')]);
        const [a, b] = manager.providerStatus['openai-custom'];
        a.config.concurrencyLimit = 1;
        a.config.queueLimit = 1;
        a.state.activeCount = 1;
        a.state.waitingCount = 1;

        const selected = await manager.selectProvider('openai-custom');
        expect(selected.uuid).toBe(b.config.uuid);
        stopSaveTimer(manager);
    });

    test('scores unhealthy nodes last', () => {
        manager = createManager([makeNode('a'), makeNode('b')]);
        const [a] = manager.providerStatus['openai-custom'];

        expect(manager._calculateNodeScore(a)).toBeLessThan(1e18);
        a.config.isHealthy = false;
        expect(manager._calculateNodeScore(a)).toBe(1e18);
        stopSaveTimer(manager);
    });

    test('skips usage count when requested', async () => {
        manager = createManager([makeNode('a')]);

        await manager.selectProvider('openai-custom', null, { skipUsageCount: true });
        expect(manager.providerStatus['openai-custom'][0].config.usageCount).toBe(0);
        stopSaveTimer(manager);
    });

    test('serializes concurrent selections so equally fresh nodes are not both selected first', async () => {
        manager = createManager([makeNode('a'), makeNode('b')]);

        const [first, second] = await Promise.all([
            manager.selectProvider('openai-custom'),
            manager.selectProvider('openai-custom')
        ]);

        expect(first.uuid).not.toBe(second.uuid);
        expect(manager._selectionSequence).toBe(2);
        stopSaveTimer(manager);
    });

    test('uses the latest provider status after pool reinitialization', async () => {
        manager = createManager([makeNode('a')]);
        expect((await manager.selectProvider('openai-custom')).uuid).toBe('a');

        manager.providerPools = { 'openai-custom': [makeNode('b')] };
        manager.initializeProviderStatus();

        expect((await manager.selectProvider('openai-custom')).uuid).toBe('b');
        stopSaveTimer(manager);
    });
});

describe('ProviderPoolManager fallback and refresh characterization', () => {
    let manager;

    afterEach(() => {
        if (manager) stopSaveTimer(manager);
        manager = null;
    });

    test('does not cross provider types when the primary pool is unavailable', async () => {
        // 跨类型 fallback 链已移除：主池不可用时不再回退到同协议的其他 provider 类型
        manager = createManagerForPools({
            'claude-custom': [makeNode('primary', { isHealthy: false })],
            'zed': [makeNode('fallback')]
        });

        const selected = await manager.selectProviderWithFallback('claude-custom');

        expect(selected).toBeNull();
    });

    test('deduplicates buffered refreshes and preserves an upgraded force flag', () => {
        manager = createManager(Array.from({ length: 5 }, (_, index) => makeNode(`node-${index}`)), {
            globalConfig: { REFRESH_BUFFER_DELAY: 10000 }
        });
        manager._enqueueRefreshImmediate = jest.fn();
        const status = manager.providerStatus['openai-custom'][0];

        manager._enqueueRefresh('openai-custom', status, false);
        manager._enqueueRefresh('openai-custom', status, true);

        const buffered = manager.refreshBufferQueues['openai-custom'];
        expect(buffered.size).toBe(1);
        expect(buffered.get(status.uuid).force).toBe(true);
        clearTimeout(manager.refreshBufferTimers['openai-custom']);
        manager._flushRefreshBuffer('openai-custom');

        expect(manager._enqueueRefreshImmediate).toHaveBeenCalledTimes(1);
        expect(manager._enqueueRefreshImmediate).toHaveBeenCalledWith('openai-custom', status, true);
        expect(buffered.size).toBe(0);
    });

    test('drains per-provider work before releasing the global refresh slot', async () => {
        manager = createManagerForPools({
            'openai-custom': [makeNode('a1'), makeNode('a2')],
            'claude-custom': [makeNode('b1')]
        }, {
            globalConfig: {
                REFRESH_CONCURRENCY_GLOBAL: 1,
                REFRESH_CONCURRENCY_PER_PROVIDER: 1
            }
        });
        const pending = [];
        const calls = [];
        manager._refreshNodeToken = jest.fn((providerType, status) => {
            calls.push(`${providerType}:${status.uuid}`);
            return new Promise((resolve) => pending.push(resolve));
        });
        const settle = async () => {
            for (let index = 0; index < 4; index++) {
                await new Promise((resolve) => setImmediate(resolve));
            }
        };
        const completeNext = async () => {
            expect(pending).toHaveLength(1);
            pending.shift()();
            await settle();
        };

        manager._enqueueRefreshImmediate('openai-custom', manager.providerStatus['openai-custom'][0]);
        manager._enqueueRefreshImmediate('openai-custom', manager.providerStatus['openai-custom'][1]);
        manager._enqueueRefreshImmediate('claude-custom', manager.providerStatus['claude-custom'][0]);
        expect(calls).toEqual(['openai-custom:a1']);
        expect(manager.activeProviderRefreshes).toBe(1);

        await completeNext();
        expect(calls).toEqual(['openai-custom:a1', 'openai-custom:a2']);
        expect(manager.activeProviderRefreshes).toBe(1);

        await completeNext();
        expect(calls).toEqual(['openai-custom:a1', 'openai-custom:a2', 'claude-custom:b1']);
        expect(manager.activeProviderRefreshes).toBe(1);

        await completeNext();
        expect(manager.activeProviderRefreshes).toBe(0);
        expect(manager.globalRefreshWaiters).toHaveLength(0);
        expect(manager.refreshingUuids.size).toBe(0);
        expect(manager.refreshQueues).toEqual({});
    });
});

describe('ProviderPoolManager health check requests', () => {
    let manager;

    afterEach(() => {
        if (manager) stopSaveTimer(manager);
        manager = null;
    });

    test('Zed health check uses a minimum output budget of 16', () => {
        manager = createManagerForPools({ zed: [makeNode('zed-node')] });

        expect(manager._buildHealthCheckRequests('zed', 'gpt-5-nano')).toEqual([{
            messages: [{ role: 'user', content: 'Hi' }],
            model: 'gpt-5-nano',
            max_tokens: 16
        }]);
    });

    test('resetProviderRefreshStatus restores healthy status and resets errorCount', () => {
        manager = createManager([
            makeNode('unhealthy-node', {
                isHealthy: false,
                needsRefresh: true,
                errorCount: 3,
                lastErrorMessage: 'token expired'
            })
        ]);
        manager._debouncedSave = jest.fn();

        manager.resetProviderRefreshStatus('openai-custom', 'unhealthy-node');

        expect(manager._debouncedSave).toHaveBeenCalledWith('openai-custom');
        const node = manager.providerStatus['openai-custom'][0].config;
        expect(node.needsRefresh).toBe(false);
        expect(node.isHealthy).toBe(true);
        expect(node.errorCount).toBe(0);
        expect(node.lastErrorMessage).toBeNull();
    });
});

describe('ProviderPoolManager 身份同步（syncProviderIdentity）', () => {
    let manager;

    afterEach(() => {
        stopSaveTimer(manager);
        manager = null;
    });

    /**
     * 回归守护：落盘必须带上真实的 providerType。
     *
     * 旧实现三处调用点是 `_debouncedSave?.()`（漏传 providerType），
     * 于是 `undefined` 入队、真正的 providerType 从不入队 → flush 时匹配不到、
     * 文件根本不写，「以账号邮箱命名」只在内存生效，重启即丢。
     */
    test('补写账号标识时会带上正确的 providerType 落盘', () => {
        manager = createManager([makeNode('n1')]);
        manager._debouncedSave = jest.fn();

        const changed = manager.syncProviderIdentity('openai-custom', 'n1', 'user@example.com');

        expect(changed).toBe(true);
        expect(manager.providerStatus['openai-custom'][0].config.customName).toBe('user@example.com');
        expect(manager._debouncedSave).toHaveBeenCalledWith('openai-custom');
    });

    /**
     * 回归守护：同步身份不得影响 LRU 选点语义。
     *
     * 旧实现复用 markProviderHealthy（默认 resetUsageCount=false），
     * 会走 usageCount++ 分支，于是每次凭据加载/模型刷新都给用量 +1
     * 并刷新 lastUsed，污染仪表盘统计与 LRU 排序。
     */
    test('不污染 usageCount 与 lastUsed', () => {
        manager = createManager([makeNode('n1')]);
        manager._debouncedSave = jest.fn();

        // 冷启动会统一清零统计数据，这里在构造之后再设初始值，
        // 以隔离出「syncProviderIdentity 是否改动计数」这一件事。
        const config = manager.providerStatus['openai-custom'][0].config;
        config.usageCount = 7;
        config.lastUsed = '2026-01-01T00:00:00.000Z';

        manager.syncProviderIdentity('openai-custom', 'n1', 'user@example.com');

        expect(manager.providerStatus['openai-custom'][0].config.usageCount).toBe(7);
        expect(manager.providerStatus['openai-custom'][0].config.lastUsed).toBe('2026-01-01T00:00:00.000Z');
    });

    /** 不覆盖用户在控制台手工设置过的名字 */
    test('节点已有 customName 时不覆盖', () => {
        manager = createManager([makeNode('n1', { customName: '手工命名' })]);
        manager._debouncedSave = jest.fn();

        manager.syncProviderIdentity('openai-custom', 'n1', 'user@example.com');

        expect(manager.providerStatus['openai-custom'][0].config.customName).toBe('手工命名');
    });

    /** 清掉红色警示条（鉴权失败残留） */
    test('清除上次鉴权失败的健康状态与错误信息', () => {
        manager = createManager([
            makeNode('n1', { isHealthy: false, errorCount: 3, lastErrorMessage: 'token expired' })
        ]);
        manager._debouncedSave = jest.fn();

        manager.syncProviderIdentity('openai-custom', 'n1', 'user@example.com');

        const node = manager.providerStatus['openai-custom'][0].config;
        expect(node.isHealthy).toBe(true);
        expect(node.errorCount).toBe(0);
        expect(node.lastErrorMessage).toBeNull();
    });

    /** 无需改动时不应触发多余落盘 */
    test('没有实际改动时不落盘', () => {
        manager = createManager([makeNode('n1', { customName: '已命名', isHealthy: true })]);
        manager._debouncedSave = jest.fn();

        const changed = manager.syncProviderIdentity('openai-custom', 'n1', 'user@example.com');

        expect(changed).toBe(false);
        expect(manager._debouncedSave).not.toHaveBeenCalled();
    });
});

describe('ProviderPoolManager P1 health check and lifecycle disposal fixes', () => {
    let manager;

    afterEach(() => {
        manager?.dispose();
        manager = null;
    });

    test('DEFAULT_HEALTH_CHECK_MODELS includes trae and trae-chat_v3', () => {
        expect(ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS['trae']).toBe('glm-5.2');
        expect(ProviderPoolManager.DEFAULT_HEALTH_CHECK_MODELS['trae-chat_v3']).toBe('glm-5.2');
    });

    test('performInitialHealthChecks preserves usageCount (resetUsageCount = false)', async () => {
        manager = createManager([
            makeNode('healthy-1', { checkHealth: true, isHealthy: true }),
            makeNode('recover-2', { checkHealth: true, isHealthy: false })
        ], {
            globalConfig: { SCHEDULED_HEALTH_CHECK: { providerTypes: ['openai-custom'] } }
        });
        manager._debouncedSave = jest.fn();
        manager.providerStatus['openai-custom'][0].config.usageCount = 12;
        manager.providerStatus['openai-custom'][1].config.usageCount = 9;
        manager._checkProviderHealth = jest.fn(async () => ({
            success: true,
            modelName: 'test-model',
            errorMessage: null
        }));
        const markSpy = jest.spyOn(manager, 'markProviderHealthy');

        await manager.performInitialHealthChecks();

        expect(markSpy).toHaveBeenCalledWith('openai-custom', expect.any(Object), false, 'test-model');
        expect(manager.providerStatus['openai-custom'][0].config.usageCount).toBe(13);
        expect(manager.providerStatus['openai-custom'][1].config.usageCount).toBe(10);
        expect(manager.providerStatus['openai-custom'][1].config.isHealthy).toBe(true);
    });

    test('initializeProviderStatus rejects queued acquireSlot waiters on removed nodes', async () => {
        manager = createManager([
            makeNode('slot-node', { concurrencyLimit: 1, queueLimit: 2 })
        ]);
        manager._debouncedSave = jest.fn();

        await manager.acquireSlot('openai-custom');
        const waiterPromise = manager.acquireSlot('openai-custom', null, { queueTimeout: 60000 });
        await new Promise((r) => setImmediate(r));
        expect(manager.providerStatus['openai-custom'][0].state.waitingCount).toBe(1);

        const oldQueueState = manager.providerStatus['openai-custom'][0].state;
        manager.providerPools = { 'openai-custom': [] };
        manager.initializeProviderStatus();

        await expect(waiterPromise).rejects.toThrow(/removed from pool/);
        expect(oldQueueState.waitingCount).toBe(0);
        expect(oldQueueState.queue).toHaveLength(0);
    });

    test('dispose clears timers and rejects pending acquireSlot waiters', async () => {
        manager = createManager([
            makeNode('n1', { concurrencyLimit: 1, queueLimit: 2 }),
            makeNode('n2'),
            makeNode('n3'),
            makeNode('n4'),
            makeNode('n5')
        ]);
        manager._debouncedSave('openai-custom');
        manager._enqueueRefresh('openai-custom', manager.providerStatus['openai-custom'][0]);
        expect(manager.persistence.saveTimer).not.toBeNull();
        expect(Object.keys(manager.refreshBufferTimers)).toHaveLength(1);

        await manager.acquireSlot('openai-custom');
        // Select n1 or fill n1: acquireSlot until n1 hits queue or enqueue waiter directly on n1's queue
        const n1Status = manager.providerStatus['openai-custom'][0];
        n1Status.state.activeCount = 1;
        manager.selectProvider = jest.fn(async () => n1Status.config);
        const waiterPromise = manager.acquireSlot('openai-custom', null, { queueTimeout: 60000 });
        await new Promise((r) => setImmediate(r));
        expect(n1Status.state.waitingCount).toBe(1);

        manager.dispose();

        expect(manager.persistence.saveTimer).toBeNull();
        expect(Object.keys(manager.refreshBufferTimers)).toHaveLength(0);
        await expect(waiterPromise).rejects.toThrow(/disposed/);
        expect(n1Status.state.waitingCount).toBe(0);
    });
});
