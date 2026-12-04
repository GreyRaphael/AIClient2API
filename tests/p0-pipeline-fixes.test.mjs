import { describe, test, beforeEach, afterEach } from 'node:test';
import { expect, jest } from './support/harness.mjs';
import { EventEmitter } from 'node:events';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

globalThis.__MOCK_BASE__ = import.meta.url;

const actualServiceManager = await import('../src/services/service-manager.ts');
const mockGetApiServiceWithFallback = jest.fn((...args) => actualServiceManager.getApiServiceWithFallback(...args));
jest.mock('../src/services/service-manager.ts', () => ({
    ...actualServiceManager,
    getApiServiceWithFallback: mockGetApiServiceWithFallback
}));

const actualApiKeys = await import('../src/services/api-keys/index.ts');
const finalizeApiKeyUsageSpy = jest.fn(async () => {});
jest.mock('../src/services/api-keys/index.ts', () => ({
    ...actualApiKeys,
    finalizeApiKeyUsage: finalizeApiKeyUsageSpy
}));

const actualStatsManager = await import('../src/services/usage-stats/stats-manager.ts');
const finalizeRequestSpy = jest.fn(() => true);
jest.mock('../src/services/usage-stats/stats-manager.ts', () => ({
    ...actualStatsManager,
    finalizeRequest: finalizeRequestSpy
}));

const {
    handleStreamRequest,
    handleContentGenerationRequest
} = await import('../src/handlers/request-pipeline.ts');
const { handleUnaryRequest } = await import('../src/handlers/pipeline/unary-handler.ts');
const { handleError } = await import('../src/handlers/pipeline/error-response.ts');
const { createRequestHandler } = await import('../src/handlers/request-handler.ts');
const { ENDPOINT_TYPE } = await import('../src/utils/protocol.ts');
const { setProviderPoolManager } = await import('../src/providers/pool-context.ts');
const { serviceInstances } = await import('../src/providers/adapter.ts');
const { CONFIG: globalRuntimeConfig } = await import('../src/core/config-manager.ts');
const logger = (await import('../src/utils/logger.ts')).default;
await import('../src/converters/register-converters.ts');

function createMockResponse() {
    const ee = new EventEmitter();
    const chunks = [];
    return Object.assign(ee, {
        chunks,
        statusCode: 200,
        headers: null,
        headersSent: false,
        writableEnded: false,
        ended: false,
        destroyed: false,
        setHeader: jest.fn(),
        writeHead: jest.fn(function (statusCode, headers) {
            this.statusCode = statusCode;
            this.headers = headers;
            this.headersSent = true;
            return this;
        }),
        write: jest.fn(function (chunk) {
            chunks.push(String(chunk));
            return true;
        }),
        end: jest.fn(function (chunk) {
            if (chunk !== undefined && chunk !== null) chunks.push(String(chunk));
            this.writableEnded = true;
            this.ended = true;
            this.emit('close');
            return this;
        }),
        destroy: jest.fn(function () {
            this.destroyed = true;
            this.emit('close');
        })
    });
}

function createJsonReq(url, bodyObj, headers = {}) {
    const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const req = Object.assign(Readable.from([raw]), {
        url,
        method: 'POST',
        headers: {
            host: '127.0.0.1',
            'content-type': 'application/json',
            'content-length': String(raw.length),
            ...headers
        },
        socket: { remoteAddress: '127.0.0.1' }
    });
    return req;
}

describe('P0 core/pipeline fixes', () => {
    beforeEach(() => {
        mockGetApiServiceWithFallback.mockReset();
        mockGetApiServiceWithFallback.mockImplementation((...args) => actualServiceManager.getApiServiceWithFallback(...args));
        finalizeApiKeyUsageSpy.mockReset();
        finalizeApiKeyUsageSpy.mockImplementation(async () => {});
        finalizeRequestSpy.mockReset();
        finalizeRequestSpy.mockImplementation(() => true);
        setProviderPoolManager(null);
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        setProviderPoolManager(null);
    });

    test('1. clears outer preContentHeartbeat before retry recursion and never injects keep-alive into recovered SSE stream', async () => {
        jest.useFakeTimers();
        const res = createMockResponse();
        const pool = { markProviderHealthy: jest.fn(), releaseSlot: jest.fn() };
        let timerCountInAttempt0 = -1;
        let timerCountInAttempt1 = -1;
        let keepAlivesDuringAttempt1PreContent = 0;

        const failingService = {
            async *generateContentStream() {
                timerCountInAttempt0 = jest.getTimerCount();
                yield { type: 'message_start', message: { id: 'm1', role: 'assistant', content: [] } };
            }
        };
        const recoveredService = {
            async *generateContentStream() {
                timerCountInAttempt1 = jest.getTimerCount();
                // 仍在首内容前缓冲期：15s 只应触发 1 次 keep-alive（证明外层定时器已被清掉）
                jest.advanceTimersByTime(15000);
                keepAlivesDuringAttempt1PreContent = res.chunks.filter((c) => c === ': keep-alive\n\n').length;
                yield { type: 'message_start', message: { id: 'm2', role: 'assistant', content: [] } };
                yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
                yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } };
                // 已有内容后推进 16s：不应再向流中写入任何 keep-alive
                jest.advanceTimersByTime(16000);
                yield { type: 'content_block_stop', index: 0 };
                yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } };
                yield { type: 'message_stop' };
            }
        };

        mockGetApiServiceWithFallback.mockResolvedValueOnce({
            service: recoveredService,
            uuid: 'uuid-2',
            actualProviderType: 'claude-custom',
            actualModel: 'claude-sonnet-4-5',
            serviceConfig: { customName: 'backup' }
        });

        await handleStreamRequest({
            res,
            service: failingService,
            model: 'claude-sonnet-4-5',
            requestBody: { messages: [{ role: 'user', content: 'hi' }] },
            fromProvider: 'claude-custom',
            toProvider: 'claude-custom',
            promptLogMode: 'none',
            promptLogFilename: '',
            providerPoolManager: pool,
            pooluuid: 'uuid-1',
            customName: 'primary',
            retryContext: {
                CONFIG: { EMPTY_RESPONSE_MAX_RETRIES: 1, EMPTY_RESPONSE_RETRY_DELAY_MS: 0 },
                currentRetry: 0,
                maxRetries: 0,
                requestId: 'heartbeat-leak-test'
            }
        });

        // 进入第 2 帧时，活跃定时器数与第 1 帧一致（未叠加外层 heartbeat），且首内容后不再输出 keep-alive
        expect(timerCountInAttempt1).toBe(timerCountInAttempt0);
        expect(keepAlivesDuringAttempt1PreContent).toBe(1);
        expect(res.chunks.filter((c) => c === ': keep-alive\n\n').length).toBe(1);
        expect(res.chunks.join('')).toContain('hello');
    });

    test('2a. stream: finalizeApiKeyUsage settles before res close setImmediate fallback and before logConversation', async () => {
        const events = [];
        const tmpLog = path.join(os.tmpdir(), `p0-stream-log-${Date.now()}.log`);
        const appendSpy = jest.spyOn(fsPromises, 'appendFile').mockImplementation(async (file, data) => {
            if (file === tmpLog && String(data).includes('[OUTPUT]:')) {
                events.push('logConversation:output');
            }
        });

        const res = createMockResponse();
        let closeImmediateSeenBeforeFinalize = false;
        let finalized = false;
        res.once('close', () => {
            setImmediate(() => {
                if (!finalized) closeImmediateSeenBeforeFinalize = true;
                events.push('close:setImmediate');
            });
        });

        finalizeApiKeyUsageSpy.mockImplementationOnce(async () => {
            finalized = true;
            events.push('finalizeApiKeyUsage');
        });
        finalizeRequestSpy.mockImplementationOnce(() => {
            events.push('finalizeRequest');
            return true;
        });

        const service = {
            async *generateContentStream() {
                yield { choices: [{ delta: { content: 'stream-ok' }, finish_reason: 'stop' }] };
            }
        };

        await handleContentGenerationRequest(
            createJsonReq('/v1/chat/completions', { model: 'gpt-4o', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
            res,
            service,
            ENDPOINT_TYPE.OPENAI_CHAT,
            {
                MODEL_PROVIDER: 'openai-custom',
                PROMPT_LOG_MODE: 'file',
                _monitorRequestId: 'mon-stream-1'
            },
            tmpLog,
            null,
            null
        );

        await new Promise((resolve) => setImmediate(resolve));
        expect(appendSpy).toHaveBeenCalled();
        expect(closeImmediateSeenBeforeFinalize).toBe(false);
        expect(events.indexOf('finalizeApiKeyUsage')).toBeLessThan(events.indexOf('close:setImmediate'));
        expect(events.indexOf('finalizeApiKeyUsage')).toBeLessThan(events.indexOf('logConversation:output'));
    });

    test('2c. still finalizes apiKey usage (requestFailed=true) and stats when handler throws unexpectedly', async () => {
        const res = createMockResponse();
        res.writeHead.mockImplementation(() => {
            throw new Error('writeHead exploded');
        });
        const service = {
            async generateContent() {
                return {
                    id: 'chatcmpl-err',
                    object: 'chat.completion',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
                };
            }
        };

        await expect(handleContentGenerationRequest(
            createJsonReq('/v1/chat/completions', { model: 'gpt-4o', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
            res,
            service,
            ENDPOINT_TYPE.OPENAI_CHAT,
            {
                MODEL_PROVIDER: 'openai-custom',
                PROMPT_LOG_MODE: 'none',
                _monitorRequestId: 'mon-throw-1',
                apiKey: 'maki_test',
                apiKeyReserved: 42,
                apiKeyReservationToken: 'tok-throw'
            },
            '',
            null,
            null
        )).rejects.toThrow('writeHead exploded');

        expect(finalizeApiKeyUsageSpy).toHaveBeenCalledWith(expect.objectContaining({
            requestId: 'mon-throw-1',
            requestFailed: true,
            provider: 'openai-custom',
            model: 'gpt-4o'
        }));
        expect(finalizeRequestSpy).toHaveBeenCalledWith(expect.objectContaining({
            requestId: 'mon-throw-1',
            provider: 'openai-custom',
            model: 'gpt-4o'
        }));
    });

    test('2b. unary: detaches abortScope before res.end() and finalizes before logConversation / close setImmediate', async () => {
        const events = [];
        const tmpLog = path.join(os.tmpdir(), `p0-unary-log-${Date.now()}.log`);
        jest.spyOn(fsPromises, 'appendFile').mockImplementation(async (file, data) => {
            if (file === tmpLog && String(data).includes('[OUTPUT]:')) {
                events.push('logConversation:output');
            }
        });

        const res = createMockResponse();
        let finalized = false;
        let closeImmediateRaced = false;
        res.once('close', () => {
            setImmediate(() => {
                if (!finalized) closeImmediateRaced = true;
                events.push('close:setImmediate');
            });
        });

        finalizeApiKeyUsageSpy.mockImplementationOnce(async () => {
            finalized = true;
            events.push('finalizeApiKeyUsage');
        });

        let capturedAbortSignal = null;
        const service = {
            async generateContent(_model, requestBody) {
                capturedAbortSignal = requestBody._abortSignal;
                return {
                    id: 'chatcmpl-1',
                    object: 'chat.completion',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'unary-ok' }, finish_reason: 'stop' }]
                };
            }
        };

        await handleContentGenerationRequest(
            createJsonReq('/v1/chat/completions', { model: 'gpt-4o', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
            res,
            service,
            ENDPOINT_TYPE.OPENAI_CHAT,
            {
                MODEL_PROVIDER: 'openai-custom',
                PROMPT_LOG_MODE: 'file',
                _monitorRequestId: 'mon-unary-1'
            },
            tmpLog,
            null,
            null
        );

        await new Promise((resolve) => setImmediate(resolve));
        // res.end() 触发了 close，但因预先 abortScope.detach()，正常完成不应把上游信号误标为 aborted
        expect(capturedAbortSignal?.aborted).toBe(false);
        expect(closeImmediateRaced).toBe(false);
        expect(events.indexOf('finalizeApiKeyUsage')).toBeLessThan(events.indexOf('close:setImmediate'));
        expect(events.indexOf('finalizeApiKeyUsage')).toBeLessThan(events.indexOf('logConversation:output'));
    });

    test('2c. still finalizes apiKey usage (requestFailed=true) and stats when handler throws unexpectedly', async () => {
        const res = createMockResponse();
        res.writeHead.mockImplementation(() => {
            throw new Error('writeHead exploded');
        });
        const service = {
            async generateContent() {
                return {
                    id: 'chatcmpl-err',
                    object: 'chat.completion',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
                };
            }
        };

        await expect(handleContentGenerationRequest(
            createJsonReq('/v1/chat/completions', { model: 'gpt-4o', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
            res,
            service,
            ENDPOINT_TYPE.OPENAI_CHAT,
            {
                MODEL_PROVIDER: 'openai-custom',
                PROMPT_LOG_MODE: 'none',
                _monitorRequestId: 'mon-throw-1',
                apiKey: 'maki_test',
                apiKeyReserved: 42,
                apiKeyReservationToken: 'tok-throw'
            },
            '',
            null,
            null
        )).rejects.toThrow('writeHead exploded');

        expect(finalizeApiKeyUsageSpy).toHaveBeenCalledWith(expect.objectContaining({
            requestId: 'mon-throw-1',
            requestFailed: true,
            provider: 'openai-custom',
            model: 'gpt-4o'
        }));
        expect(finalizeRequestSpy).toHaveBeenCalledWith(expect.objectContaining({
            requestId: 'mon-throw-1',
            provider: 'openai-custom',
            model: 'gpt-4o'
        }));
    });

    test('3a. service-manager does not mutate config.MODEL_PROVIDER and rejects :model in AUTO mode', async () => {
        const poolManager = {
            providerStatus: {
                'openai-custom': [{ uuid: 'u1', config: { uuid: 'u1', MODEL_PROVIDER: 'openai-custom' } }]
            },
            acquireSlotWithFallback: jest.fn(async () => ({
                config: { uuid: 'u1', MODEL_PROVIDER: 'openai-custom', OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'https://example.invalid/v1' },
                actualProviderType: 'openai-custom',
                isFallback: false
            })),
            selectProviderWithFallback: jest.fn()
        };
        setProviderPoolManager(poolManager);

        const cfg = {
            MODEL_PROVIDER: 'auto',
            providerPools: { 'openai-custom': [{ uuid: 'u1' }] }
        };

        const resolved = await actualServiceManager.getApiServiceWithFallback(cfg, 'openai-custom:gpt-4o', { acquireSlot: true });
        expect(resolved.actualProviderType).toBe('openai-custom');
        expect(resolved.actualModel).toBe('gpt-4o');
        expect(cfg.MODEL_PROVIDER).toBe('auto');

        await expect(
            actualServiceManager.getApiServiceWithFallback(cfg, ':gpt-4o', { acquireSlot: true })
        ).rejects.toMatchObject({ clientError: true, statusCode: 400 });

        delete serviceInstances['openai-customu1'];
    });

    test('3b. cross-protocol fallback re-converts requestBody, preserves pre-downgrade model + customModelConfig, and bills winning provider/model', async () => {
        const res = createMockResponse();
        const pool = {
            providerPools: { 'claude-custom': [{ uuid: 'c1' }] },
            acquireSlotWithFallback: jest.fn(),
            markProviderHealthy: jest.fn(),
            markProviderUnhealthy: jest.fn(),
            releaseSlot: jest.fn()
        };
        const customModelConfig = {
            id: 'alias-chat',
            provider: 'claude-custom',
            actualModel: 'claude-sonnet-4-5',
            actualProvider: 'claude-custom',
            max_output_tokens: 2048
        };

        let claudePayload = null;
        const claudeService = {
            async *generateContentStream(_model, reqBody) {
                claudePayload = reqBody;
                // 模拟 provider 内部将请求体 model 降级
                reqBody.model = 'claude-haiku-downgraded';
                // 返回空流触发空响应重试
                yield { type: 'message_start', message: { id: 'm-empty', role: 'assistant', content: [] } };
            }
        };

        let fallbackPayload = null;
        const fallbackOpenAIService = {
            async *generateContentStream(_model, reqBody) {
                fallbackPayload = reqBody;
                yield { choices: [{ delta: { content: 'fallback-ok' }, finish_reason: 'stop' }] };
            }
        };

        // 第 1 次选出 claude-custom；第 2 次空响应重试回退到 openai-custom + gpt-4o-mini
        mockGetApiServiceWithFallback
            .mockResolvedValueOnce({
                service: claudeService,
                actualProviderType: 'claude-custom',
                uuid: 'c1',
                actualModel: 'claude-sonnet-4-5',
                serviceConfig: { customName: 'claude-node' }
            })
            .mockResolvedValueOnce({
                service: fallbackOpenAIService,
                actualProviderType: 'openai-custom',
                uuid: 'o1',
                actualModel: 'gpt-4o-mini',
                serviceConfig: { customName: 'openai-node' }
            });

        const prevCustomModels = globalRuntimeConfig.customModels;
        globalRuntimeConfig.customModels = [customModelConfig];
        const cfg = {
            MODEL_PROVIDER: 'claude-custom',
            EMPTY_RESPONSE_MAX_RETRIES: 1,
            EMPTY_RESPONSE_RETRY_DELAY_MS: 0,
            providerPools: { 'claude-custom': [{ uuid: 'c1' }] },
            _monitorRequestId: 'mon-fallback-1',
            apiKey: 'maki_test',
            apiKeyReserved: 100,
            apiKeyReservationToken: 'tok-1'
        };

        try {
            await handleContentGenerationRequest(
                createJsonReq('/v1/chat/completions', {
                    model: 'alias-chat',
                    stream: true,
                    messages: [{ role: 'user', content: 'hello' }]
                }),
                res,
                null,
                ENDPOINT_TYPE.OPENAI_CHAT,
                cfg,
                '',
                pool,
                null
            );
        } finally {
            globalRuntimeConfig.customModels = prevCustomModels;
        }

        // 重试查池必须使用降级前模型名并保留 customModelConfig
        expect(mockGetApiServiceWithFallback).toHaveBeenCalledTimes(2);
        expect(mockGetApiServiceWithFallback.mock.calls[1][1]).toBe('claude-sonnet-4-5');
        expect(mockGetApiServiceWithFallback.mock.calls[1][2]).toMatchObject({
            acquireSlot: true,
            allowUnselectedModel: true,
            customModelConfig
        });

        // 首次发往 claude-custom 的请求体经过转换且应用了 max_tokens
        expect(claudePayload.max_tokens).toBe(2048);
        // 回退到 openai-custom 时必须重新从原始请求构造 OpenAI 格式（含 messages/max_tokens），而非沿用旧的 Claude 请求体
        expect(fallbackPayload.model).toBe('gpt-4o-mini');
        expect(fallbackPayload.max_tokens).toBe(2048);
        expect(Array.isArray(fallbackPayload.messages)).toBe(true);
        expect(fallbackPayload._downstreamProtocol).toBeUndefined();

        // 计费结算应归因于最终成功的 fallback provider/model
        expect(finalizeApiKeyUsageSpy).toHaveBeenCalledWith(expect.objectContaining({
            provider: 'openai-custom',
            model: 'gpt-4o-mini',
            requestFailed: false
        }));
        expect(finalizeRequestSpy).toHaveBeenCalledWith(expect.objectContaining({
            provider: 'openai-custom',
            model: 'gpt-4o-mini'
        }));
        expect(res.chunks.join('')).toContain('fallback-ok');
    });

    test('3d. unary cross-protocol fallback keeps pre-downgrade model, re-converts requestBody, and bills winning provider/model', async () => {
        const res = createMockResponse();
        const pool = {
            providerPools: { 'gemini-antigravity': [{ uuid: 'g1' }] },
            acquireSlotWithFallback: jest.fn(),
            markProviderHealthy: jest.fn(),
            markProviderUnhealthy: jest.fn(),
            releaseSlot: jest.fn()
        };

        let geminiPayload = null;
        const geminiService = {
            async generateContent(_model, reqBody) {
                geminiPayload = reqBody;
                // 模拟 provider 内部降级并给出空响应
                reqBody.model = 'gemini-2.5-flash';
                return { candidates: [{ content: { role: 'model', parts: [{ text: 'thinking...', thought: true }] } }] };
            }
        };

        let openaiPayload = null;
        const openaiService = {
            async generateContent(_model, reqBody) {
                openaiPayload = reqBody;
                return {
                    id: 'chatcmpl-fallback',
                    object: 'chat.completion',
                    choices: [{ index: 0, message: { role: 'assistant', content: 'unary-fallback-ok' }, finish_reason: 'stop' }]
                };
            }
        };

        mockGetApiServiceWithFallback
            .mockResolvedValueOnce({
                service: geminiService,
                actualProviderType: 'gemini-antigravity',
                uuid: 'g1',
                actualModel: 'gemini-3-flash',
                serviceConfig: { customName: 'gem-node' }
            })
            .mockResolvedValueOnce({
                service: openaiService,
                actualProviderType: 'openai-custom',
                uuid: 'o2',
                actualModel: 'gpt-4o',
                serviceConfig: { customName: 'oai-node' }
            });

        const cfg = {
            MODEL_PROVIDER: 'auto',
            EMPTY_RESPONSE_MAX_RETRIES: 1,
            EMPTY_RESPONSE_RETRY_DELAY_MS: 0,
            providerPools: { 'gemini-antigravity': [{ uuid: 'g1' }] },
            _monitorRequestId: 'mon-unary-fallback',
            apiKey: 'maki_test',
            apiKeyReserved: 50,
            apiKeyReservationToken: 'tok-2'
        };

        await handleContentGenerationRequest(
            createJsonReq('/v1/chat/completions', {
                model: 'gemini-antigravity:gemini-3-flash',
                stream: false,
                messages: [{ role: 'user', content: 'hi' }]
            }),
            res,
            null,
            ENDPOINT_TYPE.OPENAI_CHAT,
            cfg,
            '',
            pool,
            null
        );

        // AUTO 模式不原地污染 MODEL_PROVIDER，且重试保留带前缀的路由模型名而非降级后的 gemini-2.5-flash
        expect(cfg.MODEL_PROVIDER).toBe('auto');
        expect(mockGetApiServiceWithFallback.mock.calls[1][1]).toBe('gemini-antigravity:gemini-3-flash');
        expect(Array.isArray(geminiPayload.contents)).toBe(true);
        expect(Array.isArray(openaiPayload.messages)).toBe(true);
        expect(openaiPayload.contents).toBeUndefined();
        expect(openaiPayload.model).toBe('gpt-4o');

        expect(finalizeApiKeyUsageSpy).toHaveBeenCalledWith(expect.objectContaining({
            provider: 'openai-custom',
            model: 'gpt-4o',
            requestFailed: false
        }));
        expect(finalizeRequestSpy).toHaveBeenCalledWith(expect.objectContaining({
            provider: 'openai-custom',
            model: 'gpt-4o'
        }));
    });

    test('3c. aborts unary retry after sleep when client disconnects during backoff', async () => {
        const res = createMockResponse();
        const pool = {
            markProviderHealthy: jest.fn(),
            markProviderUnhealthy: jest.fn(),
            releaseSlot: jest.fn()
        };
        const service = {
            async generateContent() {
                // 返回空响应，触发 sleep(emptyRetryDelayMs)
                return { choices: [{ index: 0, message: { role: 'assistant', content: '' } }] };
            }
        };

        const cfg = {
            EMPTY_RESPONSE_MAX_RETRIES: 1,
            EMPTY_RESPONSE_RETRY_DELAY_MS: 30
        };

        const promise = handleUnaryRequest({
            res,
            service,
            model: 'gpt-4o',
            requestBody: { messages: [{ role: 'user', content: 'hi' }] },
            fromProvider: 'openai-custom',
            toProvider: 'openai-custom',
            promptLogMode: 'none',
            promptLogFilename: '',
            providerPoolManager: pool,
            pooluuid: 'u1',
            customName: 'node-1',
            retryContext: { CONFIG: cfg, currentRetry: 0, maxRetries: 0, requestId: 'abort-sleep-unary' }
        });

        // 在 sleep 期间断开客户端
        setTimeout(() => res.emit('close'), 5);
        await promise;

        expect(mockGetApiServiceWithFallback).not.toHaveBeenCalled();
        expect(cfg._requestFailed).toBe(true);
        expect(pool.releaseSlot).toHaveBeenCalledWith('openai-custom', 'u1');
    });

    test('3e. aborts stream credential-switch retry after backoff sleep when client disconnects', async () => {
        jest.spyOn(Math, 'random').mockReturnValue(0.004); // ~40ms backoff
        const res = createMockResponse();
        const pool = {
            markProviderHealthy: jest.fn(),
            markProviderUnhealthy: jest.fn(),
            releaseSlot: jest.fn()
        };
        const service = {
            async *generateContentStream() {
                throw Object.assign(new Error('upstream 401'), { status: 401, response: { status: 401 } });
            }
        };
        const cfg = { CREDENTIAL_SWITCH_MAX_RETRIES: 2 };

        const promise = handleStreamRequest({
            res,
            service,
            model: 'gpt-4o',
            requestBody: { messages: [{ role: 'user', content: 'hi' }] },
            fromProvider: 'openai-custom',
            toProvider: 'openai-custom',
            promptLogMode: 'none',
            promptLogFilename: '',
            providerPoolManager: pool,
            pooluuid: 'u1',
            customName: 'node-1',
            retryContext: { CONFIG: cfg, currentRetry: 0, maxRetries: 2, requestId: 'abort-sleep-stream' }
        });

        setTimeout(() => res.emit('close'), 5);
        await promise;

        expect(mockGetApiServiceWithFallback).not.toHaveBeenCalled();
        expect(cfg._requestFailed).toBe(true);
        expect(pool.releaseSlot).toHaveBeenCalledWith('openai-custom', 'u1');
    });

    test('4a. requestHandler catches malformed Host/URL with 400 and preserves 413/400 in /count_tokens', async () => {
        const handler = createRequestHandler({
            UI_ENABLED: false,
            REQUIRED_API_KEY: 'secret-key',
            MODEL_PROVIDER: 'claude-custom'
        }, null);

        // 1) 非法 Host 头返回 400 JSON 而非抛未捕获异常挂死
        const badRes = createMockResponse();
        await handler({
            url: '/v1/messages',
            method: 'GET',
            headers: { host: 'bad host:invalid' },
            socket: {}
        }, badRes);
        expect(badRes.statusCode).toBe(400);
        expect(badRes.writableEnded).toBe(true);

        // 2) /count_tokens 超过 2MB 返回 413 而非 500
        const tooBigRes = createMockResponse();
        await handler({
            url: '/v1/messages/count_tokens',
            method: 'POST',
            headers: {
                host: '127.0.0.1',
                'x-api-key': 'secret-key',
                'content-length': String(3 * 1024 * 1024)
            },
            socket: {},
            resume: jest.fn()
        }, tooBigRes);
        expect(tooBigRes.statusCode).toBe(413);

        // 3) /count_tokens 非法 JSON 返回 400 而非 500
        const badJsonBuf = Buffer.from('{bad json', 'utf8');
        const badJsonReq = Object.assign(Readable.from([badJsonBuf]), {
            url: '/v1/messages/count_tokens',
            method: 'POST',
            headers: {
                host: '127.0.0.1',
                'x-api-key': 'secret-key',
                'content-length': String(badJsonBuf.length)
            },
            socket: {}
        });
        const badJsonRes = createMockResponse();
        await handler(badJsonReq, badJsonRes);
        expect(badJsonRes.statusCode).toBe(400);
    });

    test('4b. handleError logs error and safely guards writableEnded/destroyed/write failures on fromProvider path', () => {
        const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

        // writableEnded = true 时不写入也不抛错
        const endedRes = createMockResponse();
        endedRes.writableEnded = true;
        handleError(endedRes, Object.assign(new Error('boom'), { status: 502 }), null, 'openai-custom');
        expect(endedRes.end).not.toHaveBeenCalled();
        expect(errSpy).toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalled();

        // res.end 抛错时内部捕获，不向外抛出
        const throwingRes = createMockResponse();
        throwingRes.end = jest.fn(() => {
            throw new Error('socket destroyed');
        });
        expect(() => handleError(
            throwingRes,
            Object.assign(new Error('bad input'), { status: 400 }),
            null,
            'claude-custom'
        )).not.toThrow();
    });
});
