import { describe, test, beforeEach, afterEach } from 'node:test';
import { expect, jest } from './support/harness.mjs';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import {
    CAPABILITY_SOURCE,
    FileCapabilityStore,
    MemoryCapabilityStore,
    capabilityKey,
    ensureProviderCapability,
    isCredentialFailure,
    nodeSupportsModel,
    refreshNodeCapability,
    resetCapabilityStore,
    resolveNodeCapability,
    resolveProviderCapability,
    setCapabilityStore,
    startCapabilityRefreshLoop,
    stopCapabilityRefreshLoop,
    syncSavedNodeCapability,
    warmProviderCapabilities
} from '../src/providers/model-capability.ts';
import { CONFIG } from '../src/core/config-manager.ts';
import { PROVIDER_MODELS } from '../src/providers/provider-models.ts';

function liveEntry(models, extra = {}) {
    return {
        models,
        fetchedAt: Date.now(),
        source: CAPABILITY_SOURCE.LIVE,
        lastError: null,
        consecutiveFailures: 0,
        ...extra
    };
}

function setNodeModels(providerType, uuid, models) {
    setCapabilityStoreEntry(capabilityKey(providerType, { uuid }), liveEntry(models));
}

let activeStore;

function setCapabilityStoreEntry(key, entry) {
    activeStore.setEntry(key, entry);
}

describe('Model Capability', () => {
    beforeEach(() => {
        activeStore = new MemoryCapabilityStore();
        setCapabilityStore(activeStore);
    });

    afterEach(() => {
        resetCapabilityStore();
        delete CONFIG.customModels;
    });

    test('动态提供商无发现记录时候选集为空，并标记 known=false', () => {
        const capability = resolveNodeCapability('trae', { uuid: 'node-1' });

        expect(capability.source).toBe(CAPABILITY_SOURCE.BASELINE);
        expect(capability.known).toBe(false);
        expect(capability.stale).toBe(true);
        expect(capability.candidateModels).toEqual([]);
        expect(capability.selectedModels).toEqual([]);
        expect(capability.selectionMode).toBe('all');
    });

    test('live 发现结果优先于静态基线与旧快照字段', () => {
        setNodeModels('trae', 'node-1', ['new-model']);

        const capability = resolveNodeCapability('trae', {
            uuid: 'node-1',
            availableModels: ['legacy-model']
        });

        expect(capability.source).toBe(CAPABILITY_SOURCE.LIVE);
        expect(capability.known).toBe(true);
        expect(capability.candidateModels).toEqual(['new-model']);
        expect(capability.selectedModels).toEqual(['new-model']);
        expect(capability.selectedModels).not.toContain('legacy-model');
    });

    /**
     * 回归守护：缓存里只有「空模型列表」时不得当成可靠发现。
     *
     * 历史实现把 fetchedAt>0 当成可靠性的唯一判据，于是上游失败返回的空数组
     * 会得到 known=true + candidateModels=[]，路由守卫随之拒绝一切模型。
     * 现在空列表一律回退到「未知」，known=false 让守卫放行。
     */
    test('缓存中只有空模型列表时不算可靠发现', () => {
        setNodeModels('trae', 'node-1', []);

        const capability = resolveNodeCapability('trae', { uuid: 'node-1' });

        expect(capability.known).toBe(false);
        expect(capability.candidateModels).toEqual([]);
        expect(capability.selectedModels).toEqual([]);
    });

    test('supportedModels 缺失表示跟随上游全选', () => {
        setNodeModels('trae', 'node-1', ['model-b', 'model-a']);

        const capability = resolveNodeCapability('trae', { uuid: 'node-1' });

        expect(capability.selectionMode).toBe('all');
        expect(capability.selectedModels).toEqual(['model-a', 'model-b']);
    });

    test('supportedModels 显式子集只保留勾选项', () => {
        setNodeModels('trae', 'node-1', ['model-a', 'model-b', 'model-c']);

        const capability = resolveNodeCapability('trae', {
            uuid: 'node-1',
            supportedModels: ['model-a', 'model-c'],
            supportedModelsBaseline: ['model-a', 'model-b', 'model-c']
        });

        expect(capability.selectionMode).toBe('explicit');
        expect(capability.candidateModels).toEqual(['model-a', 'model-b', 'model-c']);
        expect(capability.selectedModels).toEqual(['model-a', 'model-c']);
    });

    test('上游新增模型在显式选择下默认选中', () => {
        setNodeModels('trae', 'node-1', ['model-a', 'model-b', 'model-new']);

        const capability = resolveNodeCapability('trae', {
            uuid: 'node-1',
            supportedModels: ['model-a'],
            supportedModelsBaseline: ['model-a', 'model-b']
        });

        expect(capability.selectedModels).toEqual(['model-a', 'model-new']);
    });

    test('上游删除模型后从选择集消失', () => {
        setNodeModels('trae', 'node-1', ['model-a']);

        const capability = resolveNodeCapability('trae', {
            uuid: 'node-1',
            supportedModels: ['model-a', 'model-b'],
            supportedModelsBaseline: ['model-a', 'model-b']
        });

        expect(capability.selectedModels).toEqual(['model-a']);
    });

    test('model_id 大小写敏感', () => {
        setNodeModels('trae', 'node-1', ['Model', 'model']);

        const capability = resolveNodeCapability('trae', {
            uuid: 'node-1',
            supportedModels: ['Model', 'model'],
            supportedModelsBaseline: ['Model', 'model']
        });

        expect(capability.candidateModels).toHaveLength(2);
        expect(capability.candidateModels).toEqual(expect.arrayContaining(['Model', 'model']));
        expect(capability.selectedModels).toHaveLength(2);
        expect(capability.selectedModels).toEqual(expect.arrayContaining(['Model', 'model']));
    });

    test('节点候选集不注入自定义模型，分组最终集才并入', () => {
        CONFIG.customModels = [
            { id: 'custom-trae-model', provider: 'trae', enabled: true }
        ];
        setNodeModels('trae', 'node-1', ['live-model']);

        const nodeCapability = resolveNodeCapability('trae', { uuid: 'node-1' });
        expect(nodeCapability.candidateModels).toEqual(['live-model']);
        expect(nodeCapability.selectedModels).not.toContain('custom-trae-model');

        const groupCapability = resolveProviderCapability('trae', [
            { uuid: 'node-1', isDisabled: false, isHealthy: true }
        ]);
        expect(groupCapability.customModels).toEqual(['custom-trae-model']);
        expect(groupCapability.models).toContain('live-model');
        expect(groupCapability.models).toContain('custom-trae-model');
    });

    test('TTL 过期后标记 stale，但保留 last-known 模型', () => {
        setNodeModels('trae', 'node-1', ['model-a']);
        activeStore.setEntry(capabilityKey('trae', { uuid: 'node-1' }), liveEntry(['model-a'], { fetchedAt: 0 }));

        const capability = resolveNodeCapability('trae', { uuid: 'node-1' });

        expect(capability.stale).toBe(true);
        expect(capability.selectedModels).toEqual(['model-a']);
    });

    test('providerType 聚合为活跃节点选择集并集，排除 disabled / unhealthy 节点', () => {
        setNodeModels('gemini-antigravity', 'a', ['m1', 'm2']);
        setNodeModels('gemini-antigravity', 'b', ['m2', 'm3']);
        setNodeModels('gemini-antigravity', 'c', ['m4']);
        setNodeModels('gemini-antigravity', 'd', ['m5']);
        const nodes = [
            { config: { uuid: 'a', isDisabled: false, isHealthy: true } },
            { config: { uuid: 'b', isDisabled: false, isHealthy: true } },
            { config: { uuid: 'c', isDisabled: true, isHealthy: true } },
            { config: { uuid: 'd', isDisabled: false, isHealthy: false } }
        ];

        const capability = resolveProviderCapability('gemini-antigravity', nodes);

        expect(capability.known).toBe(true);
        expect(capability.models).toEqual(['m1', 'm2', 'm3']);
        expect(capability.nodes.map(node => node.uuid)).toEqual(['a', 'b']);
    });

    test('节点无可靠发现结果时不阻断路由；有发现结果时按模型过滤', () => {
        const unknown = resolveNodeCapability('trae', { uuid: 'node-1' });
        expect(nodeSupportsModel(unknown, 'any-new-model')).toBe(true);

        setNodeModels('trae', 'node-2', ['model-a-high']);
        const known = resolveNodeCapability('trae', { uuid: 'node-2' });

        expect(nodeSupportsModel(known, 'model-a-high')).toBe(true);
        expect(nodeSupportsModel(known, 'model-a')).toBe(true);
        expect(nodeSupportsModel(known, 'model-b')).toBe(false);
    });

    test('托管 provider 的正向选择只作用于发现结果', () => {
        setNodeModels('openai-custom', 'managed-1', ['configured-model', 'other-model']);

        const configured = resolveNodeCapability('openai-custom', {
            uuid: 'managed-1',
            supportedModels: ['configured-model'],
            supportedModelsBaseline: ['configured-model', 'other-model']
        });
        expect(configured.source).toBe(CAPABILITY_SOURCE.LIVE);
        expect(configured.selectedModels).toEqual(['configured-model']);

        const fallback = resolveNodeCapability('openai-custom', {
            uuid: 'managed-2',
            checkModelName: 'glm-5.2'
        });
        expect(fallback.candidateModels).not.toContain('glm-5.2');
        expect(fallback.selectedModels).toEqual(fallback.candidateModels);
    });

    test('缓存序列化只持久化成功发现结果', () => {
        activeStore.setEntry('a', liveEntry(['x']));
        activeStore.setEntry('b', { models: ['y'], source: CAPABILITY_SOURCE.PERSISTED, fetchedAt: 0 });
        activeStore.setEntry('c', liveEntry(['z'], { lastError: 'boom' }));

        expect(Object.keys(activeStore.toJSON().nodes)).toEqual(['a']);
    });

    test('FileCapabilityStore 对损坏文件容错', () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'model-capability-'));
        const filePath = path.join(dir, 'cache.json');
        try {
            writeFileSync(filePath, 'not-json', 'utf-8');
            const fileStore = new FileCapabilityStore(filePath);
            expect(fileStore.allEntries()).toEqual([]);
            expect(fileStore.getEntry('missing')).toBeNull();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('refreshNodeCapability 成功写入能力缓存', async () => {
        const adapter = {
            getNodeAvailableModels: jest.fn().mockResolvedValue(['model-b', 'model-a'])
        };

        const entry = await refreshNodeCapability('trae', { uuid: 'node-1' }, { adapter });

        expect(entry.source).toBe(CAPABILITY_SOURCE.LIVE);
        expect(entry.models).toEqual(['model-a', 'model-b']);

        const capability = resolveNodeCapability('trae', { uuid: 'node-1' });
        expect(capability.selectedModels).toEqual(['model-a', 'model-b']);
    });

    test('refreshNodeCapability 失败时保留 last-known 并退避', async () => {
        setNodeModels('trae', 'node-1', ['last-known']);
        const adapter = {
            getNodeAvailableModels: jest.fn().mockRejectedValue(new Error('boom'))
        };

        const entry = await refreshNodeCapability('trae', { uuid: 'node-1' }, { adapter });

        expect(entry.models).toEqual(['last-known']);
        expect(entry.lastError).toBe('boom');
        expect(entry.consecutiveFailures).toBe(1);
        expect(entry.nextRefreshAt).toBeGreaterThan(Date.now());

        const capability = resolveNodeCapability('trae', { uuid: 'node-1' });
        expect(capability.selectedModels).toEqual(['last-known']);
        expect(capability.stale).toBe(true);
    });

    test('冷启动刷新失败时不把失败空结果当成可靠发现', async () => {
        const adapter = {
            getNodeAvailableModels: jest.fn().mockRejectedValue(new Error('auth failed'))
        };

        await refreshNodeCapability('trae', { uuid: 'cold-node' }, { adapter });

        const capability = resolveNodeCapability('trae', { uuid: 'cold-node' });
        expect(capability.known).toBe(false);
        expect(capability.source).toBe(CAPABILITY_SOURCE.BASELINE);
        expect(capability.candidateModels).toEqual([]);
        expect(capability.selectedModels).toEqual([]);
    });

    /**
     * 回归守护：上游「返回空数组」不得被当成成功发现。
     *
     * 四个动态 provider（antigravity / codex / trae / zed）在上游失败时都不抛异常，
     * 而是返回各自已空的 fallback 数组。若把「空数组 + fetchedAt>0」记成 source=LIVE、
     * lastError=null 的成功发现，就会得到 known=true / candidateModels=[]，
     * 于是 nodeSupportsModel 开始拒绝**一切**模型，整组节点不可用。
     */
    test('上游返回空数组时不算可靠发现，且路由守卫不拦截', async () => {
        const adapter = { getNodeAvailableModels: jest.fn().mockResolvedValue([]) };

        await refreshNodeCapability('trae', { uuid: 'empty-node' }, { adapter });

        const capability = resolveNodeCapability('trae', { uuid: 'empty-node' });
        expect(capability.known).toBe(false);
        expect(capability.candidateModels).toEqual([]);
        // 关键：known=false 时守卫放行，而不是把模型全拒掉
        expect(nodeSupportsModel(capability, 'glm-5.2')).toBe(true);
    });

    /**
     * 回归守护：退避期内常规刷新不得再打上游。
     *
     * 这是 v8.9.3 的 Blocker：`nextRefreshAt` 退避的唯一消费点写成 `if (!force && ...)`，
     * 而三个真实读路径都传 `force: true`，于是退避**从未生效**。失败节点因
     * `stale` 含 `Boolean(lastError)` 而永远 stale，每次读模型列表都强制重刷，
     * 被控制台与 SDK 轮询线性放大成「上游被自己打爆」。
     *
     * 断言的是**上游调用次数**而非字段值 —— 这正是原测试的盲区：
     * `consecutiveFailures` / `nextRefreshAt` / 「next in 60s」日志当时都是对的。
     */
    test('退避期内 respect-backoff 刷新不再触发上游调用', async () => {
        const calls = [];
        const adapter = {
            getNodeAvailableModels: jest.fn().mockImplementation(async () => {
                calls.push(Date.now());
                return [];
            })
        };

        // 第 1 次：真实失败，写入 60s 退避
        const first = await refreshNodeCapability('trae', { uuid: 'backoff-node' }, { adapter, intent: 'force' });
        expect(first.consecutiveFailures).toBe(1);
        expect(first.nextRefreshAt).toBeGreaterThan(Date.now());
        expect(calls.length).toBe(1);

        // 退避期内连续常规刷新：一律直接返回既有条目，不得打上游
        await refreshNodeCapability('trae', { uuid: 'backoff-node' }, { adapter });
        await refreshNodeCapability('trae', { uuid: 'backoff-node' }, { adapter });
        expect(calls.length).toBe(1);

        // 而 force 仍应穿透退避（用户显式「刷新上游模型」）
        await refreshNodeCapability('trae', { uuid: 'backoff-node' }, { adapter, intent: 'force' });
        expect(calls.length).toBe(2);
    });

    /** 回归守护：一次瞬时失败不得抹掉已有的良好发现（否则会被缓存成永久不可用） */
    test('瞬时失败保留已有良好发现，只叠加失败元数据', async () => {
        await refreshNodeCapability('trae', { uuid: 'good-node' }, {
            adapter: { getNodeAvailableModels: jest.fn().mockResolvedValue(['glm-5.2', 'DeepSeek-V4.1']) }
        });

        const before = resolveNodeCapability('trae', { uuid: 'good-node' });
        expect(before.known).toBe(true);
        expect(before.models).toEqual(['DeepSeek-V4.1', 'glm-5.2']);

        await refreshNodeCapability('trae', { uuid: 'good-node' }, {
            intent: 'force',
            adapter: { getNodeAvailableModels: jest.fn().mockResolvedValue([]) }
        });

        const after = resolveNodeCapability('trae', { uuid: 'good-node' });
        expect(after.models).toEqual(['DeepSeek-V4.1', 'glm-5.2']); // 未被抹成空
        expect(after.known).toBe(true);
        expect(after.stale).toBe(true);                              // 但仍标记需要刷新
        expect(after.entry?.lastError).toBeTruthy();
    });

    /**
     * 回归守护：「检查模型」的只读探测不得污染线上节点。
     *
     * 控制台的「检查模型」传的是**尚未保存的草稿配置**，uuid 与线上节点相同。
     * 若走正常写入路径，用户打错一个凭据路径（还没点保存）就会覆写线上节点的
     * 能力缓存、把它标红，并顶替适配器实例。
     */
    test('dry-run 探测不写缓存、不改变线上节点状态', async () => {
        const live = { uuid: 'live-node' };
        await refreshNodeCapability('trae', live, {
            reason: 'seed',
            adapter: { getNodeAvailableModels: jest.fn().mockResolvedValue(['glm-5.2']) }
        });

        const before = resolveNodeCapability('trae', live);
        expect(before.stale).toBe(false);

        // 用同一 uuid 的草稿配置做探测，且上游直接失败
        const probe = await refreshNodeCapability('trae', { uuid: 'live-node', TYPO: true }, {
            intent: 'force',
            reason: 'ui-detect',
            dryRun: true,
            adapter: { getNodeAvailableModels: jest.fn().mockRejectedValue(new Error('credentials file not found: TYPO')) }
        });

        // 探测本身把错误带回给调用方展示
        expect(probe?.lastError).toContain('TYPO');

        // 线上节点不受任何影响
        const after = resolveNodeCapability('trae', live);
        expect(after.models).toEqual(before.models);
        expect(after.stale).toBe(false);
        expect(after.entry?.lastError).toBeFalsy();
    });

    /** 回归守护：空模型列表不得落盘（否则重启后仍是被污染的空缓存） */
    test('空发现结果不会被持久化', async () => {
        await refreshNodeCapability('trae', { uuid: 'persist-empty' }, {
            adapter: { getNodeAvailableModels: jest.fn().mockResolvedValue([]) }
        });

        expect(activeStore.toJSON().nodes).toEqual({});
    });

    /**
     * 回归守护：限流/配额类错误不得被判成凭据失效。
     * 早先用裸词 `Token` / `OAuth` / `credentials` 匹配，导致
     * `model token budget exceeded` 这类限流错误把节点永久标红。
     */
    test('限流与业务错误不算凭据失效，401/403 才算', () => {
        expect(isCredentialFailure({ message: 'model token budget exceeded' })).toBe(false);
        expect(isCredentialFailure({ message: 'Daily OAuth quota exhausted, retry tomorrow' })).toBe(false);
        expect(isCredentialFailure({ message: 'Too many requests', response: { status: 429 } })).toBe(false);
        expect(isCredentialFailure({ message: 'ECONNRESET while contacting provider' })).toBe(false);

        expect(isCredentialFailure({ message: '401 Unauthorized' })).toBe(true);
        expect(isCredentialFailure({ message: 'boom', response: { status: 403 } })).toBe(true);
        expect(isCredentialFailure({ message: 'Incorrect API key provided' })).toBe(true);
        expect(isCredentialFailure({ message: 'invalid_grant' })).toBe(true);
    });

    test('同一节点的并发刷新单飞', async () => {
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const adapter = {
            getNodeAvailableModels: jest.fn(() => gate)
        };

        const first = refreshNodeCapability('trae', { uuid: 'node-1' }, { adapter });
        const second = refreshNodeCapability('trae', { uuid: 'node-1' }, { adapter });

        expect(adapter.getNodeAvailableModels).toHaveBeenCalledTimes(1);
        release(['model-a']);
        await Promise.all([first, second]);
    });

    test('ensureProviderCapability 在冷启动时等待一次刷新', async () => {
        const adapter = {
            getNodeAvailableModels: jest.fn().mockResolvedValue(['model-a'])
        };
        const nodes = [{ uuid: 'node-1', isDisabled: false, isHealthy: true }];

        const capability = await ensureProviderCapability('trae', nodes, {
            adapter,
            timeoutMs: 100
        });

        expect(capability.known).toBe(true);
        expect(capability.models).toEqual(['model-a']);
    });

    test('warmProviderCapabilities 刷新号池中的所有启用节点', async () => {
        const adapter = {
            getNodeAvailableModels: jest.fn().mockResolvedValue(['warm-model'])
        };
        const manager = {
            providerStatus: {
                trae: [
                    { config: { uuid: 'node-1', isDisabled: false, isHealthy: true } },
                    { config: { uuid: 'node-2', isDisabled: true, isHealthy: true } }
                ]
            }
        };

        await warmProviderCapabilities(manager, { adapter, reason: 'startup' });

        expect(adapter.getNodeAvailableModels).toHaveBeenCalledTimes(1);
        expect(resolveNodeCapability('trae', { uuid: 'node-1' }).selectedModels).toEqual(['warm-model']);
        expect(resolveNodeCapability('trae', { uuid: 'node-2' }).known).toBe(false);
    });

    test('测试环境不启动定时刷新循环', () => {
        const manager = { providerStatus: {} };
        expect(startCapabilityRefreshLoop(manager)).toBeNull();
        expect(() => stopCapabilityRefreshLoop()).not.toThrow();
    });

    test('静态 provider 标记 source=static 且不参与路由守卫', () => {
        // claude-custom 无 dynamicModels，属静态 provider：
        // 无发现记录时回退到基线，且 known=false 表示不做路由守卫。
        const capability = resolveNodeCapability('claude-custom', { uuid: 'claude-1' });
        expect(capability.source).toBe(CAPABILITY_SOURCE.STATIC);
        expect(capability.known).toBe(false);
        // 静态 provider 的 staticModels 可能为空（如 claude-custom 由用户自行配置），
        // 因此这里不断言模型数量；关键语义是「未知模型也必须放行」。
        expect(nodeSupportsModel(capability, 'non-existent-model')).toBe(true);
    });

    test('FileCapabilityStore 只持久化成功发现结果并可重新加载', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'model-capability-flush-'));
        const filePath = path.join(dir, 'cache.json');
        try {
            const fileStore = new FileCapabilityStore(filePath);
            fileStore.setEntry('trae:node-1', liveEntry(['persisted-model']));
            fileStore.setEntry('trae:node-2', { models: [], source: CAPABILITY_SOURCE.PERSISTED, lastError: 'boom' });
            await fileStore.flush();

            const reloaded = new FileCapabilityStore(filePath);
            expect(reloaded.getEntry('trae:node-1')?.models).toEqual(['persisted-model']);
            expect(reloaded.getEntry('trae:node-2')).toBeNull();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('syncSavedNodeCapability 立即用新 baseline 更新缓存且不阻塞在后台强刷上', async () => {
        activeStore.setEntry(capabilityKey('trae', { uuid: 'save-node' }), {
            ...liveEntry(['old-1', 'old-2', 'old-3']),
            modelMetadata: {
                'old-1': { display_name: 'Old 1', context_length: 1000, max_output_tokens: 100, support_images: false, support_efforts: null }
            }
        });

        let releaseRefresh;
        const gate = new Promise((resolve) => { releaseRefresh = resolve; });
        const adapter = {
            getNodeAvailableModels: jest.fn(() => gate),
            getNodeModelMetadata: jest.fn().mockResolvedValue({
                'new-1': { display_name: 'New 1', context_length: 200000, max_output_tokens: 32000, support_images: true, support_efforts: null }
            })
        };

        // 默认不等待后台刷新：上游还挂起时保存流程就已经完成，并已切到新 baseline
        await syncSavedNodeCapability('trae', {
            uuid: 'save-node',
            supportedModels: ['new-1'],
            supportedModelsBaseline: ['new-1', 'new-2']
        }, { adapter });

        expect(adapter.getNodeAvailableModels).toHaveBeenCalledTimes(1);
        const immediate = resolveNodeCapability('trae', {
            uuid: 'save-node',
            supportedModels: ['new-1'],
            supportedModelsBaseline: ['new-1', 'new-2']
        });
        expect(immediate.candidateModels).toEqual(['new-1', 'new-2']);
        expect(immediate.selectedModels).toEqual(['new-1']);
        expect(immediate.entry?.modelMetadata?.['old-1']).toBeUndefined();

        // 放行后台强刷并等待完成，校验完整 metadata 异步落入缓存
        releaseRefresh(['new-1', 'new-2']);
        await new Promise((resolve) => setTimeout(resolve, 10));

        const refreshed = resolveNodeCapability('trae', {
            uuid: 'save-node',
            supportedModels: ['new-1'],
            supportedModelsBaseline: ['new-1', 'new-2']
        });
        expect(refreshed.modelMetadata['new-1']?.display_name).toBe('New 1');
    });

    test('syncSavedNodeCapability 强刷失败时保留新 baseline；未改 baseline 则保留失败元数据', async () => {
        activeStore.setEntry(capabilityKey('trae', { uuid: 'fallback-node' }), {
            ...liveEntry(['old-1', 'old-2', 'keep-1']),
            modelMetadata: {
                'old-1': { display_name: 'Old 1', context_length: 1000, max_output_tokens: 100, support_images: false, support_efforts: null },
                'keep-1': { display_name: 'Keep 1', context_length: 2000, max_output_tokens: 200, support_images: true, support_efforts: null }
            }
        });

        // 场景 A：刚点过刷新拿到了新 baseline（2 个模型），即使随后后台强刷失败，也保持新 baseline 不回退旧模型
        await syncSavedNodeCapability('trae', {
            uuid: 'fallback-node',
            supportedModels: ['keep-1'],
            supportedModelsBaseline: ['keep-1', 'new-2']
        }, {
            waitForRefresh: true,
            adapter: { getNodeAvailableModels: jest.fn().mockRejectedValue(new Error('429 rate limited')) }
        });

        const aligned = resolveNodeCapability('trae', {
            uuid: 'fallback-node',
            supportedModels: ['keep-1'],
            supportedModelsBaseline: ['keep-1', 'new-2']
        });
        expect(aligned.candidateModels).toEqual(['keep-1', 'new-2']);
        expect(aligned.selectedModels).toEqual(['keep-1']);
        expect(aligned.entry?.modelMetadata?.['old-1']).toBeUndefined();
        expect(aligned.entry?.modelMetadata?.['keep-1']?.display_name).toBe('Keep 1');

        // 场景 B：未改 baseline（与现有缓存一致）但后台强刷失败，保留 lastError 以维持退避信号
        await syncSavedNodeCapability('trae', {
            uuid: 'fallback-node',
            supportedModels: ['keep-1'],
            supportedModelsBaseline: ['keep-1', 'new-2']
        }, {
            waitForRefresh: true,
            adapter: { getNodeAvailableModels: jest.fn().mockRejectedValue(new Error('429 still limited')) }
        });
        const preserved = resolveNodeCapability('trae', { uuid: 'fallback-node' });
        expect(preserved.entry?.lastError).toBe('429 still limited');
    });

    test('syncSavedNodeCapability 不复用保存前旧在途刷新，且旧任务失败/迟到不回滚新 baseline', async () => {
        activeStore.setEntry(capabilityKey('trae', { uuid: 'race-node' }), liveEntry(['old-a', 'old-b']));

        // 1. 保存前已有一次基于旧配置的 ui-view 刷新在途（稍后会失败）
        let rejectOldRefresh;
        const oldGate = new Promise((_, reject) => { rejectOldRefresh = reject; });
        const oldAdapter = { getNodeAvailableModels: jest.fn(() => oldGate) };
        const oldRefreshPromise = refreshNodeCapability('trae', { uuid: 'race-node' }, {
            reason: 'ui-view',
            adapter: oldAdapter
        });

        // 2. 用户改了配置并保存：立即对齐新 baseline，且后台用新 adapter 重新强刷（不复用 oldRefreshPromise）
        const newAdapter = {
            getNodeAvailableModels: jest.fn().mockResolvedValue(['fresh-1', 'fresh-2']),
            getNodeModelMetadata: jest.fn().mockResolvedValue({
                'fresh-1': { display_name: 'Fresh 1', context_length: 128000, max_output_tokens: 16000, support_images: true, support_efforts: null }
            })
        };
        await syncSavedNodeCapability('trae', {
            uuid: 'race-node',
            supportedModels: ['fresh-1'],
            supportedModelsBaseline: ['fresh-1', 'fresh-2']
        }, { waitForRefresh: true, adapter: newAdapter });

        expect(newAdapter.getNodeAvailableModels).toHaveBeenCalledTimes(1);

        // 3. 旧在途刷新此时失败返回，绝不能把缓存覆写回 old-a / old-b 或挂上旧错误
        rejectOldRefresh(new Error('401 Invalid token on old config'));
        await oldRefreshPromise;

        const current = resolveNodeCapability('trae', {
            uuid: 'race-node',
            supportedModels: ['fresh-1'],
            supportedModelsBaseline: ['fresh-1', 'fresh-2']
        });
        expect(current.candidateModels).toEqual(['fresh-1', 'fresh-2']);
        expect(current.selectedModels).toEqual(['fresh-1']);
        expect(current.entry?.lastError).toBeNull();
        expect(current.modelMetadata['fresh-1']?.display_name).toBe('Fresh 1');

        // 4. 若旧在途刷新在保存（如禁用保存）后才成功返回旧列表，同样不得覆写新 baseline
        let resolveStaleSuccess;
        const staleSuccessGate = new Promise((resolve) => { resolveStaleSuccess = resolve; });
        const staleSuccessPromise = refreshNodeCapability('trae', { uuid: 'race-node-success' }, {
            reason: 'ui-view',
            adapter: { getNodeAvailableModels: jest.fn(() => staleSuccessGate) }
        });
        await syncSavedNodeCapability('trae', {
            uuid: 'race-node-success',
            isDisabled: true,
            supportedModelsBaseline: ['saved-1', 'saved-2']
        });
        resolveStaleSuccess(['stale-old-model']);
        await staleSuccessPromise;
        expect(resolveNodeCapability('trae', { uuid: 'race-node-success' }).candidateModels).toEqual(['saved-1', 'saved-2']);
    });

    test('dry-run 探测与常规/保存后刷新互不占用单飞槽位', async () => {
        let releaseDryRun;
        const dryRunGate = new Promise((resolve) => { releaseDryRun = resolve; });
        const draftAdapter = { getNodeAvailableModels: jest.fn(() => dryRunGate) };
        const liveAdapter = { getNodeAvailableModels: jest.fn().mockResolvedValue(['live-1', 'live-2']) };

        // 在途 dry-run 探测不应阻塞或劫持随后保存触发的正式刷新
        const probePromise = refreshNodeCapability('trae', { uuid: 'dry-isolation' }, {
            intent: 'force',
            reason: 'ui-detect',
            dryRun: true,
            adapter: draftAdapter
        });

        await syncSavedNodeCapability('trae', {
            uuid: 'dry-isolation',
            supportedModelsBaseline: ['live-1', 'live-2']
        }, { waitForRefresh: true, adapter: liveAdapter });

        expect(liveAdapter.getNodeAvailableModels).toHaveBeenCalledTimes(1);
        expect(resolveNodeCapability('trae', { uuid: 'dry-isolation' }).candidateModels).toEqual(['live-1', 'live-2']);

        releaseDryRun(['draft-only']);
        const probeResult = await probePromise;
        expect(probeResult?.models).toEqual(['draft-only']);
        // dry-run 结束也不会覆盖线上缓存
        expect(resolveNodeCapability('trae', { uuid: 'dry-isolation' }).candidateModels).toEqual(['live-1', 'live-2']);

        // 反向：在途常规刷新存在时，dry-run 仍独立探测草稿配置而不复用在途 Promise
        let releaseRegular;
        const regularGate = new Promise((resolve) => { releaseRegular = resolve; });
        const regularPromise = refreshNodeCapability('trae', { uuid: 'dry-isolation-rev' }, {
            adapter: { getNodeAvailableModels: jest.fn(() => regularGate) }
        });
        const draftProbe = await refreshNodeCapability('trae', { uuid: 'dry-isolation-rev' }, {
            intent: 'force',
            reason: 'ui-detect',
            dryRun: true,
            adapter: { getNodeAvailableModels: jest.fn().mockResolvedValue(['draft-rev']) }
        });
        expect(draftProbe?.models).toEqual(['draft-rev']);
        releaseRegular(['regular-rev']);
        await regularPromise;
        expect(resolveNodeCapability('trae', { uuid: 'dry-isolation-rev' }).candidateModels).toEqual(['regular-rev']);
    });

    test('syncSavedNodeCapability 从失败占位条目恢复时提升为 LIVE 并持久化新 baseline', async () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'model-capability-recover-'));
        const filePath = path.join(dir, 'cache.json');
        try {
            const fileStore = new FileCapabilityStore(filePath);
            setCapabilityStore(fileStore);

            // 模拟冷启动失败后留下的空模型 persisted 占位条目
            await refreshNodeCapability('trae', { uuid: 'recover-node' }, {
                adapter: { getNodeAvailableModels: jest.fn().mockRejectedValue(new Error('network down')) }
            });
            expect(fileStore.getEntry('trae:recover-node')?.source).toBe(CAPABILITY_SOURCE.PERSISTED);
            expect(fileStore.getEntry('trae:recover-node')?.models).toEqual([]);

            // 用户点击刷新拿到 baseline 并保存（即使禁用状态不发起后台刷新，也应落盘）
            await syncSavedNodeCapability('trae', {
                uuid: 'recover-node',
                isDisabled: true,
                supportedModelsBaseline: ['rec-1', 'rec-2']
            });

            const aligned = resolveNodeCapability('trae', { uuid: 'recover-node' });
            expect(aligned.source).toBe(CAPABILITY_SOURCE.LIVE);
            expect(aligned.stale).toBe(true);
            expect(aligned.candidateModels).toEqual(['rec-1', 'rec-2']);

            const reloaded = new FileCapabilityStore(filePath);
            expect(reloaded.getEntry('trae:recover-node')?.models).toEqual(['rec-1', 'rec-2']);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
