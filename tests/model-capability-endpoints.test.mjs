import { describe, test, beforeEach, afterEach } from 'node:test';
import { expect, jest } from './support/harness.mjs';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';

import { ENDPOINT_TYPE } from '../src/utils/protocol.ts';
import { invalidateServiceAdapter } from '../src/providers/adapter.ts';
import { ProviderPoolManager } from '../src/providers/provider-pool-manager.ts';
import {
    CAPABILITY_SOURCE,
    MemoryCapabilityStore,
    capabilityKey,
    resetCapabilityStore,
    resolveNodeCapability,
    setCapabilityStore
} from '../src/providers/model-capability.ts';
import { handleGetProviders, handleGetProviderType, handleUpdateProvider } from '../src/ui-modules/provider-api.ts';
import { handleDetectProviderModels, handleGetProviderModels, handleGetProviderModelMetadata } from '../src/ui-modules/provider-health-models.ts';
import { CONFIG } from '../src/core/config-manager.ts';

function createJsonRequest(payload) {
    return Readable.from([Buffer.from(JSON.stringify(payload))]);
}

function createResponse() {
    return {
        writeHead: jest.fn(),
        end: jest.fn()
    };
}

function parseResponse(res) {
    expect(res.end).toHaveBeenCalled();
    return JSON.parse(res.end.mock.calls[0][0]);
}

function liveEntry(models) {
    return {
        models,
        fetchedAt: Date.now(),
        source: CAPABILITY_SOURCE.LIVE,
        lastError: null,
        consecutiveFailures: 0
    };
}

describe('Model capability endpoint consistency', () => {
    let store;
    let manager;
    const uuid = 'trae-node-1';
    const model = 'DeepSeek-V4.1-Flash-1017';

    beforeEach(() => {
        store = new MemoryCapabilityStore();
        setCapabilityStore(store);
        store.setEntry(capabilityKey('trae', { uuid }), {
            providerType: 'trae',
            uuid,
            models: [model, 'DeepSeek-V4.1-Flash'],
            fetchedAt: Date.now(),
            source: CAPABILITY_SOURCE.LIVE,
            lastError: null,
            consecutiveFailures: 0
        });

        manager = new ProviderPoolManager({
            trae: [{ uuid, isDisabled: false, isHealthy: true }]
        }, { globalConfig: {} });
        manager.initializeProviderStatus();
    });

    afterEach(() => {
        resetCapabilityStore();
        delete CONFIG.customModels;
    });

    test('trae 动态模型在 /api/provider-models 与 /api/providers 节点能力中均可见', async () => {
        const allRes = createResponse();
        await handleGetProviderModels(allRes, { providerPools: manager.providerPools }, manager);
        expect(parseResponse(allRes).trae).toContain(model);

        const providersRes = createResponse();
        await handleGetProviders(providersRes, { providerPools: manager.providerPools }, manager);
        const node = parseResponse(providersRes).providers.trae[0];
        expect(node.candidateModels).toContain(model);
        expect(node.selectedModels).toContain(model);
        expect(node.selectionMode).toBe('all');
    });

    test('/auto/v1/models 聚合结果包含 trae:DeepSeek-V4.1-Flash-1017', async () => {
        const list = await manager.getAllAvailableModels(ENDPOINT_TYPE.OPENAI_MODEL_LIST);
        expect(list.data.map(item => item.id)).toContain(`trae:${model}`);
    });

    test('路由守卫能选中具备该模型的 trae 节点', async () => {
        expect(manager.getNodeAvailableModels('trae', { uuid })).toContain(model);
        const selected = await manager.selectProvider('trae', model);
        expect(selected?.uuid).toBe(uuid);
    });

    test('自定义模型 actualModel 与上游发现 ID 不一致时仍可路由', async () => {
        const customUuid = 'openai-custom-node-1';
        store.setEntry(
            capabilityKey('openai-custom', { uuid: customUuid }),
            liveEntry(['glm-5.3'])
        );

        const customManager = new ProviderPoolManager({
            'openai-custom': [{ uuid: customUuid, isDisabled: false, isHealthy: true }]
        }, {
            globalConfig: {
                customModels: [{
                    id: 'glm-5.3',
                    provider: 'openai-custom',
                    actualProvider: 'openai-custom',
                    actualModel: 'ZHIPU/GLM-5.3',
                    enabled: true
                }]
            }
        });
        customManager.initializeProviderStatus();

        const selected = await customManager.selectProvider('openai-custom', 'ZHIPU/GLM-5.3', { allowUnselectedModel: true });
        expect(selected?.uuid).toBe(customUuid);
        expect(await customManager.selectProvider('openai-custom', 'not-supported-model', { allowUnselectedModel: true })).toBeNull();
    });

    test('自定义模型 actualModel 不在上游候选时仍可按显式路由意图选中节点', async () => {
        const customUuid = 'openai-custom-node-2';
        store.setEntry(
            capabilityKey('openai-custom', { uuid: customUuid }),
            liveEntry(['legacy-model'])
        );

        const customManager = new ProviderPoolManager({
            'openai-custom': [{ uuid: customUuid, isDisabled: false, isHealthy: true }]
        }, {
            globalConfig: {
                customModels: [{
                    id: 'my-custom-deepseek',
                    provider: 'openai-custom',
                    actualProvider: 'openai-custom',
                    actualModel: 'deepseek-v4.1-flash',
                    enabled: true
                }]
            }
        });
        customManager.initializeProviderStatus();

        const selected = await customManager.selectProvider(
            'openai-custom',
            'deepseek-v4.1-flash',
            { allowUnselectedModel: true }
        );
        expect(selected?.uuid).toBe(customUuid);

        expect(await customManager.selectProvider('openai-custom', 'deepseek-v4.1-flash')).toBeNull();
    });

    test('显式选择：未勾选的模型不可路由，但候选集仍保留', async () => {
        store.setEntry(
            capabilityKey('trae', { uuid }),
            liveEntry([model, 'glm-5.3'])
        );

        const explicitManager = new ProviderPoolManager({
            trae: [{
                uuid,
                isDisabled: false,
                isHealthy: true,
                supportedModels: [model],
                supportedModelsBaseline: [model, 'glm-5.3']
            }]
        }, { globalConfig: {} });
        explicitManager.initializeProviderStatus();

        const capability = resolveNodeCapability('trae', {
            uuid,
            supportedModels: [model],
            supportedModelsBaseline: [model, 'glm-5.3']
        });
        expect(capability.selectionMode).toBe('explicit');
        expect(capability.candidateModels).toContain('glm-5.3');
        expect(capability.selectedModels).toEqual([model]);

        expect((await explicitManager.selectProvider('trae', model))?.uuid).toBe(uuid);
        expect(await explicitManager.selectProvider('trae', 'glm-5.3')).toBeNull();
    });

    test('上游新增模型在显式选择下自动可见并可路由', async () => {
        store.setEntry(
            capabilityKey('trae', { uuid }),
            liveEntry([model, 'glm-5.3', 'brand-new-model'])
        );

        const explicitManager = new ProviderPoolManager({
            trae: [{
                uuid,
                isDisabled: false,
                isHealthy: true,
                supportedModels: [model],
                supportedModelsBaseline: [model, 'glm-5.3']
            }]
        }, { globalConfig: {} });
        explicitManager.initializeProviderStatus();

        const allRes = createResponse();
        await handleGetProviderModels(allRes, { providerPools: explicitManager.providerPools }, explicitManager);
        expect(parseResponse(allRes).trae).toContain('brand-new-model');
        expect(parseResponse(allRes).trae).not.toContain('glm-5.3');

        expect((await explicitManager.selectProvider('trae', 'brand-new-model'))?.uuid).toBe(uuid);
    });

    test('分组最终集并入自定义模型，但不进入节点候选', async () => {
        CONFIG.customModels = [
            { id: 'custom-trae-model', provider: 'trae', actualModel: 'actual-trae-model', enabled: true }
        ];

        const allRes = createResponse();
        await handleGetProviderModels(allRes, { providerPools: manager.providerPools }, manager);
        const models = parseResponse(allRes).trae;
        expect(models).toContain('custom-trae-model');
        expect(models).toContain(model);

        const capability = resolveNodeCapability('trae', { uuid });
        expect(capability.candidateModels).not.toContain('custom-trae-model');
        expect(capability.selectedModels).not.toContain('custom-trae-model');
    });

    test('模型 metadata 端点返回上游与自定义模型参数', async () => {
        store.setEntry(capabilityKey('trae', { uuid }), {
            ...liveEntry([model, 'glm-5.3']),
            modelMetadata: {
                [model]: {
                    display_name: 'DeepSeek-V4.1-Flash-1017',
                    context_length: 1000000,
                    max_output_tokens: 64000,
                    support_images: true,
                    support_efforts: ['low', 'high', 'xhigh']
                }
            }
        });
        CONFIG.customModels = [{
            id: 'custom-trae-model',
            provider: 'trae',
            actualModel: 'actual-trae-model',
            enabled: true,
            context_length: 200000,
            max_output_tokens: 32000,
            support_images: false,
            support_efforts: ['low', 'high', 'max']
        }];

        const res = createResponse();
        await handleGetProviderModelMetadata(res, {
            providerPools: manager.providerPools,
            customModels: CONFIG.customModels
        }, manager);
        const payload = parseResponse(res);

        expect(payload.trae[model]).toMatchObject({
            display_name: 'DeepSeek-V4.1-Flash-1017',
            context_length: 1000000,
            max_output_tokens: 64000,
            support_images: true,
            support_efforts: ['low', 'high', 'xhigh']
        });
        expect(payload.trae['custom-trae-model']).toMatchObject({
            context_length: 200000,
            max_output_tokens: 32000,
            support_images: false,
            support_efforts: ['high', 'max']
        });
    });

    test('刷新上游模型并保存后，GET /providers/:type 立即返回新模型数而不回退旧缓存', async () => {
        const oldModels = Array.from({ length: 11 }, (_, idx) => `old-model-${idx + 1}`);
        const freshModels = ['m-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6', 'm-7', 'm-8'];
        let upstreamModelCalls = 0;
        const server = createServer((req, res) => {
            if (req.url === '/models') {
                upstreamModelCalls += 1;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ data: freshModels.map((id) => ({ id })) }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

        const dir = mkdtempSync(path.join(os.tmpdir(), 'provider-update-cap-'));
        const poolsFile = path.join(dir, 'provider_pools.json');
        const nodeUuid = 'custom-sync-node-1';

        try {
            const { port } = server.address();
            const initialPools = {
                'openai-custom': [{
                    uuid: nodeUuid,
                    OPENAI_API_KEY: 'sk-test',
                    OPENAI_BASE_URL: `http://127.0.0.1:${port}`,
                    isDisabled: false,
                    isHealthy: true,
                    supportedModels: oldModels.slice(0, 5),
                    supportedModelsBaseline: oldModels
                }]
            };
            writeFileSync(poolsFile, JSON.stringify(initialPools, null, 2), 'utf-8');

            store.setEntry(capabilityKey('openai-custom', { uuid: nodeUuid }), liveEntry(oldModels));

            const localConfig = { PROVIDER_POOLS_FILE_PATH: poolsFile };
            const localManager = new ProviderPoolManager(initialPools, { globalConfig: localConfig });
            localManager.initializeProviderStatus();

            // 1. 模拟点击「刷新上游模型」
            const detectRes = createResponse();
            await handleDetectProviderModels(
                createJsonRequest({ providerConfig: initialPools['openai-custom'][0] }),
                detectRes,
                localConfig,
                localManager,
                'openai-custom',
                nodeUuid
            );
            const detectPayload = parseResponse(detectRes);
            expect(detectPayload.models).toEqual(freshModels);

            // 2. 模拟勾选其中 3 个模型并点击「保存」
            const selected = ['m-1', 'm-2', 'm-3'];
            const updateRes = createResponse();
            await handleUpdateProvider(
                createJsonRequest({
                    providerConfig: {
                        OPENAI_API_KEY: 'sk-test',
                        OPENAI_BASE_URL: `http://127.0.0.1:${port}`,
                        supportedModels: selected,
                        supportedModelsBaseline: detectPayload.models
                    }
                }),
                updateRes,
                localConfig,
                localManager,
                'openai-custom',
                nodeUuid
            );
            const updatePayload = parseResponse(updateRes);
            expect(updatePayload.success).toBe(true);
            expect(updatePayload.provider.candidateModels).toEqual(freshModels);
            expect(upstreamModelCalls).toBe(1);

            // 3. 模拟保存后界面重载节点列表
            const listRes = createResponse();
            await handleGetProviderType(listRes, localConfig, localManager, 'openai-custom');
            const listedNode = parseResponse(listRes).providers[0];
            expect(listedNode.candidateModels).toEqual(freshModels);
            expect(listedNode.selectedModels).toEqual(selected);
        } finally {
            invalidateServiceAdapter('openai-custom', nodeUuid);
            await new Promise((resolve) => server.close(resolve));
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
