import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import axios from 'axios';

import { ClaudeApiService } from '../src/providers/claude/claude-core.ts';
import { OpenAIApiService } from '../src/providers/openai/openai-core.ts';
import { OpenAIResponsesApiService } from '../src/providers/openai/openai-responses-core.ts';
import { CodexApiService } from '../src/providers/openai/codex-core.ts';
import { AntigravityApiService } from '../src/providers/gemini/antigravity-core.ts';
import { TraeApiService } from '../src/providers/trae/trae-core.ts';
import { ZedApiService } from '../src/providers/zed/zed-core.ts';
import { getProviderPoolManager, setProviderPoolManager } from '../src/providers/pool-context.ts';
import { ResponsesSseEmitter } from '../src/converters/responses-sse-emitter.ts';
import { OpenAIConverter } from '../src/converters/strategies/OpenAIConverter.ts';
import { ClaudeConverter } from '../src/converters/strategies/ClaudeConverter.ts';
import { OpenAIResponsesConverter } from '../src/converters/strategies/OpenAIResponsesConverter.ts';
import { CodexConverter } from '../src/converters/strategies/CodexConverter.ts';
import { GeminiConverter } from '../src/converters/strategies/GeminiConverter.ts';
import { formatAntigravityUsage } from '../src/services/usage-service.ts';
import { autoLinkProviderConfigs } from '../src/services/provider-config-linker.ts';

describe('Batch P2 backend fixes', () => {
    const cleanups = [];

    afterEach(() => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            fn();
        }
    });

    test('1. dead _monitorRequestId writes are removed without mutating config or requestBody', async () => {
        const claudeService = new ClaudeApiService({ uuid: 'p2-claude', CLAUDE_API_KEY: 'test-claude-key' });
        claudeService.callApi = async (_ep, body) => ({ ok: true, received: body._monitorRequestId });
        const claudeBody = { model: 'claude-sonnet-4-5', _monitorRequestId: 'mon-claude' };
        await claudeService.generateContent('claude-sonnet-4-5', claudeBody);
        assert.equal(claudeService.config._monitorRequestId, undefined);
        assert.equal(claudeBody._monitorRequestId, 'mon-claude');

        const openaiService = new OpenAIApiService({ uuid: 'p2-openai', OPENAI_API_KEY: 'test-oai-key' });
        openaiService.callApi = async () => ({ ok: true });
        openaiService.streamApi = async function* () { yield { ok: true }; };
        const openaiBody1 = { model: 'gpt-4o', _monitorRequestId: 'mon-oai-1' };
        const openaiBody2 = { model: 'gpt-4o', _monitorRequestId: 'mon-oai-2' };
        await openaiService.generateContent('gpt-4o', openaiBody1);
        for await (const _chunk of openaiService.generateContentStream('gpt-4o', openaiBody2)) {}
        assert.equal(openaiService.config._monitorRequestId, undefined);
        assert.equal(openaiBody1._monitorRequestId, 'mon-oai-1');
        assert.equal(openaiBody2._monitorRequestId, 'mon-oai-2');

        const responsesService = new OpenAIResponsesApiService({ uuid: 'p2-resp', OPENAI_API_KEY: 'test-oai-key' });
        responsesService.callApi = async () => ({ ok: true });
        responsesService.streamApi = async function* () { yield { ok: true }; };
        const respBody1 = { model: 'gpt-5', _monitorRequestId: 'mon-resp-1' };
        const respBody2 = { model: 'gpt-5', _monitorRequestId: 'mon-resp-2' };
        await responsesService.generateContent('gpt-5', respBody1);
        for await (const _chunk of responsesService.generateContentStream('gpt-5', respBody2)) {}
        assert.equal(responsesService.config._monitorRequestId, undefined);
        assert.equal(respBody1._monitorRequestId, 'mon-resp-1');
        assert.equal(respBody2._monitorRequestId, 'mon-resp-2');

        const codexService = new CodexApiService({ uuid: 'p2-codex' });
        codexService.isInitialized = true;
        codexService.getSupportedModels = () => ['gpt-5-codex'];
        codexService.accessToken = 'tok';
        codexService.accountId = 'acc';
        codexService.isExpiryDateNear = () => false;
        const origAdapter = axios.defaults.adapter;
        cleanups.push(() => { axios.defaults.adapter = origAdapter; });
        axios.defaults.adapter = async (cfg) => ({
            status: 200,
            statusText: 'OK',
            headers: {},
            config: cfg,
            data: 'data: [DONE]\n\n'
        });
        const codexBody = { model: 'gpt-5-codex', input: [{ role: 'user', content: 'hi' }], _monitorRequestId: 'mon-codex' };
        for await (const _chunk of codexService.generateContentStream('gpt-5-codex', codexBody)) {}
        assert.equal(codexService.config._monitorRequestId, undefined);
        assert.equal(codexBody._monitorRequestId, 'mon-codex');

        const agService = new AntigravityApiService({ uuid: 'p2-ag' });
        const agBody = { model: 'gemini-2.5-pro', _monitorRequestId: 'mon-ag' };
        agService.prepareRequestMetadata(agBody);
        assert.equal(agService.config._monitorRequestId, undefined);
        assert.equal(agBody._monitorRequestId, 'mon-ag');
    });

    test('2a. trae-core.saveCredentials persists getTargetProvider() instead of hardcoded trae', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-trae-creds-'));
        cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
        const credsPath = path.join(tmpDir, 'trae_chat_v3_creds.json');

        const service = new TraeApiService({
            uuid: 'trae-v3-1',
            MODEL_PROVIDER: 'trae-chat_v3',
            TRAE_OAUTH_CREDS_FILE_PATH: credsPath
        });
        service.accessToken = 'tok-v3';
        await service.saveCredentials();

        const saved = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        assert.equal(saved.provider, 'trae-chat_v3');
    });

    test('2b. trae-core and zed-core call syncProviderIdentity instead of markProviderHealthy on credential load', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-identity-'));
        cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

        const traeCredsPath = path.join(tmpDir, 'trae.json');
        fs.writeFileSync(traeCredsPath, JSON.stringify({
            access_token: 'trae-tok',
            refresh_token: 'trae-ref',
            expires_at: Date.now() + 3600_000,
            user_id: 'uid-1',
            email: 'trae@example.com'
        }));

        const zedCredsPath = path.join(tmpDir, 'zed.json');
        fs.writeFileSync(zedCredsPath, JSON.stringify({
            user_id: 'zed-user-1',
            access_token: 'zed-tok-1',
            system_id: 'sys-1'
        }));

        const prevManager = getProviderPoolManager();
        cleanups.push(() => setProviderPoolManager(prevManager));

        const syncCalls = [];
        let markHealthyCalled = false;
        setProviderPoolManager({
            syncProviderIdentity(providerType, uuid) {
                syncCalls.push([providerType, uuid]);
                return true;
            },
            markProviderHealthy() {
                markHealthyCalled = true;
            }
        });

        new TraeApiService({
            uuid: 'trae-node-1',
            MODEL_PROVIDER: 'trae',
            TRAE_OAUTH_CREDS_FILE_PATH: traeCredsPath
        });
        new ZedApiService({
            uuid: 'zed-node-1',
            ZED_OAUTH_CREDS_FILE_PATH: zedCredsPath
        });

        assert.equal(markHealthyCalled, false);
        assert.deepEqual(syncCalls, [
            ['trae', 'trae-node-1'],
            ['zed', 'zed-node-1']
        ]);
    });

    test('2c. trae-core and zed-core preserve Axios status and response on rethrown stream errors', async () => {
        const origAdapter = axios.defaults.adapter;
        cleanups.push(() => { axios.defaults.adapter = origAdapter; });

        const axiosErr = Object.assign(new Error('Rate limited'), {
            status: 429,
            response: { status: 429, data: { error: 'too_many_requests' } }
        });
        axios.defaults.adapter = async () => { throw axiosErr; };

        const traeService = new TraeApiService({ uuid: 'trae-err', TRAE_OAUTH_CREDS_FILE_PATH: '/nonexistent/trae.json' });
        traeService.getToken = async () => 'tok';
        traeService.buildHeaders = async () => ({ Authorization: 'Bearer tok' });
        traeService.ensureModelsLoaded = async () => {};

        await assert.rejects(async () => {
            for await (const _chunk of traeService.generateContentStream('gpt-4o', { messages: [{ role: 'user', content: 'hi' }] })) {}
        }, (err) => {
            assert.match(err.message, /Trae request failed/);
            assert.equal(err.status, 429);
            assert.equal(err.response?.status, 429);
            return true;
        });

        const zedService = new ZedApiService({ uuid: 'zed-err', ZED_OAUTH_CREDS_FILE_PATH: '/nonexistent/zed.json' });
        zedService.getToken = async () => 'zed-jwt';
        zedService.fetchRemoteModels = async () => [];

        await assert.rejects(async () => {
            for await (const _chunk of zedService.generateContentStream('claude-sonnet-4-5', {
                messages: [{ role: 'user', content: 'hi' }]
            })) {}
        }, (err) => {
            assert.match(err.message, /Zed API error \(429\)/);
            assert.equal(err.status, 429);
            assert.equal(err.response?.status, 429);
            return true;
        });
    });

    test('3. claude-core.streamApi accumulates multi-line SSE data and flushes trailing event at EOF', async () => {
        const service = new ClaudeApiService({ uuid: 'claude-sse', CLAUDE_API_KEY: 'test-claude-key' });
        service.client = {
            request: async () => ({
                data: Readable.from([
                    'data: {"type":"content_block_delta",\n',
                    'data: "delta":{"type":"text_delta","text":"hello"}}\n\n',
                    'data: {"type":"message_stop"}'
                ])
            })
        };

        const chunks = [];
        for await (const chunk of service.streamApi('/messages', { model: 'claude-sonnet-4-5', messages: [] })) {
            chunks.push(chunk);
        }

        assert.deepEqual(chunks, [
            { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } },
            { type: 'message_stop' }
        ]);
    });

    test('4a. OpenAIConverter resets closed block indices, guards closed tool deltas, and uses Object.hasOwn for toolResponses', () => {
        const converter = new OpenAIConverter();
        const reqId = 'p2-oai-conv';

        // reasoning -> text -> tool[0] -> tool[1] (closes tool[0]) -> late delta for tool[0] -> text again
        const e1 = converter.toClaudeStreamChunk({
            id: 'chat-1',
            choices: [{ index: 0, delta: { reasoning_content: 'think' }, finish_reason: null }]
        }, 'claude-sonnet-4-5', reqId);
        const e2 = converter.toClaudeStreamChunk({
            id: 'chat-1',
            choices: [{ index: 0, delta: { content: 'first' }, finish_reason: null }]
        }, 'claude-sonnet-4-5', reqId);
        const e3 = converter.toClaudeStreamChunk({
            id: 'chat-1',
            choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_0', function: { name: 't0', arguments: '{"a":' } }] }, finish_reason: null }]
        }, 'claude-sonnet-4-5', reqId);
        const e4 = converter.toClaudeStreamChunk({
            id: 'chat-1',
            choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'call_1', function: { name: 't1', arguments: '{"b":1}' } }] }, finish_reason: null }]
        }, 'claude-sonnet-4-5', reqId);
        const e5 = converter.toClaudeStreamChunk({
            id: 'chat-1',
            choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '99}' } }] }, finish_reason: null }]
        }, 'claude-sonnet-4-5', reqId);
        const e6 = converter.toClaudeStreamChunk({
            id: 'chat-1',
            choices: [{ index: 0, delta: { content: 'second' }, finish_reason: 'stop' }]
        }, 'claude-sonnet-4-5', reqId);

        assert.ok(e1.some(e => e.type === 'content_block_start' && e.content_block?.type === 'thinking'));
        assert.ok(e2.some(e => e.type === 'content_block_stop' && e.index === 0));
        assert.ok(e3.some(e => e.type === 'content_block_stop' && e.index === 1));
        assert.ok(e4.some(e => e.type === 'content_block_stop' && e.index === 2));
        // Late delta for closed tool[0] at index 2 must NOT emit input_json_delta (returns null)
        assert.equal(e5, null);
        // Because state.textIndex was reset to null when text closed, 'second' opens a new text block cleanly
        assert.ok(e6.some(e => e.type === 'content_block_start' && e.content_block?.type === 'text' && e.index === 4));

        // Object.hasOwn(toolResponses, fid) & empty string preservation in toGeminiRequest
        const geminiReq = converter.toGeminiRequest({
            model: 'gemini-2.5-pro',
            messages: [
                { role: 'system', content: 'be concise' },
                { role: 'user', content: 'run tools' },
                {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                        { id: 'call_missing', type: 'function', function: { name: 'fn_missing', arguments: '{}' } },
                        { id: 'call_empty', type: 'function', function: { name: 'fn_empty', arguments: '{}' } },
                        { id: 'call_ok', type: 'function', function: { name: 'fn_ok', arguments: '{}' } }
                    ]
                },
                { role: 'tool', tool_call_id: 'call_empty', content: '' },
                { role: 'tool', tool_call_id: 'call_ok', content: '{"ok":true}' }
            ]
        });

        assert.ok(geminiReq.system_instruction);
        const fnResponses = geminiReq.contents.flatMap(c => (c.parts || []).filter(p => p.functionResponse));
        assert.deepEqual(fnResponses.map(p => p.functionResponse.id), ['call_empty', 'call_ok']);
        assert.equal(fnResponses[0].functionResponse.response.result, '');
    });

    test('4b. ResponsesSseEmitter archives completed text and reasoning items when re-opened after Done', () => {
        const emitter = new ResponsesSseEmitter({ responseId: 'resp_reopen' });

        const r1 = emitter.reasoningDelta('Thought 1');
        emitter.reasoningDone();
        const r2 = emitter.reasoningDelta('Thought 2');
        emitter.reasoningDone();

        const t1 = emitter.textDelta('Hello ');
        emitter.textDone();
        emitter.toolCallStart('call_1', 'search', { index: 0 });
        emitter.toolCallDone('call_1');
        const t2 = emitter.textDelta('World');
        emitter.textDone();

        const completedEvents = emitter.complete();
        const completed = completedEvents.find(e => e.type === 'response.completed');

        const r1Added = r1.find(e => e.type === 'response.output_item.added');
        const r2Added = r2.find(e => e.type === 'response.output_item.added');
        assert.notEqual(r1Added.item.id, r2Added.item.id);
        assert.notEqual(r1Added.output_index, r2Added.output_index);

        const t1Added = t1.find(e => e.type === 'response.output_item.added');
        const t2Added = t2.find(e => e.type === 'response.output_item.added');
        assert.notEqual(t1Added.item.id, t2Added.item.id);
        assert.notEqual(t1Added.output_index, t2Added.output_index);

        const reasoningOutputs = completed.response.output.filter(item => item.type === 'reasoning');
        const messageOutputs = completed.response.output.filter(item => item.type === 'message');
        assert.deepEqual(reasoningOutputs.map(i => i.summary[0].text), ['Thought 1', 'Thought 2']);
        assert.deepEqual(messageOutputs.map(i => i.content[0].text), ['Hello ', 'World']);
        assert.equal(completed.response.output.filter(item => item.type === 'function_call').length, 1);
    });

    test('5a. ClaudeConverter fixes maxCompletionTokens === null status 400, thinking start delta, and content_block_stop toolState guard', () => {
        const converter = new ClaudeConverter();

        const prevEnv = process.env.OPENAI_REASONING_MAX_TOKENS;
        cleanups.push(() => {
            if (prevEnv === undefined) delete process.env.OPENAI_REASONING_MAX_TOKENS;
            else process.env.OPENAI_REASONING_MAX_TOKENS = prevEnv;
        });

        delete process.env.OPENAI_REASONING_MAX_TOKENS;
        assert.throws(() => {
            converter.toOpenAIRequest({
                model: 'o3-mini',
                thinking: { type: 'enabled', budget_tokens: 1024 },
                messages: [{ role: 'user', content: 'hi' }]
            });
        }, (err) => err.status === 400);

        process.env.OPENAI_REASONING_MAX_TOKENS = 'not-a-number';
        assert.throws(() => {
            converter.toOpenAIRequest({
                model: 'o3-mini',
                thinking: { type: 'enabled', budget_tokens: 1024 },
                messages: [{ role: 'user', content: 'hi' }]
            });
        }, (err) => err.status === 400);

        const thinkingStart = converter.toOpenAIStreamChunk({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'thinking', thinking: '' }
        }, 'claude-sonnet-4-5', 'req-thinking-start');
        assert.deepEqual(thinkingStart.choices[0].delta, { reasoning_content: '' });

        // content_block_stop on text index 0 must still close text even if a tool block exists at index 1
        const respReqId = 'req-claude-to-resp-stop';
        converter.toOpenAIResponsesStreamChunk({
            type: 'message_start',
            message: { id: 'msg_1', model: 'claude-sonnet-4-5', usage: { input_tokens: 10 } }
        }, 'claude-sonnet-4-5', respReqId);
        converter.toOpenAIResponsesStreamChunk({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' }
        }, 'claude-sonnet-4-5', respReqId);
        converter.toOpenAIResponsesStreamChunk({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'hi' }
        }, 'claude-sonnet-4-5', respReqId);
        converter.toOpenAIResponsesStreamChunk({
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_time', input: {} }
        }, 'claude-sonnet-4-5', respReqId);
        const stopTextEvents = converter.toOpenAIResponsesStreamChunk({
            type: 'content_block_stop',
            index: 0
        }, 'claude-sonnet-4-5', respReqId);
        assert.ok(stopTextEvents.some(e => e.type === 'response.output_text.done'));
        const stopToolEvents = converter.toOpenAIResponsesStreamChunk({
            type: 'content_block_stop',
            index: 1
        }, 'claude-sonnet-4-5', respReqId);
        assert.ok(stopToolEvents.some(e => e.type === 'response.function_call_arguments.done'));
    });

    test('5b. OpenAIResponsesConverter opens tool_use lazily when arguments.delta arrives before output_item.added', () => {
        const converter = new OpenAIResponsesConverter();
        const reqId = 'req-lazy-tool';

        const deltaEvents = converter.toClaudeStreamChunk({
            type: 'response.function_call_arguments.delta',
            output_index: 0,
            item_id: 'fc_1',
            call_id: 'call_1',
            name: 'calc',
            delta: '{"n":1}'
        }, 'claude-sonnet-4-5', reqId);

        assert.ok(Array.isArray(deltaEvents));
        assert.ok(deltaEvents.some(e => e.type === 'content_block_start' && e.content_block?.type === 'tool_use' && e.content_block?.name === 'calc'));
        assert.ok(deltaEvents.some(e => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta' && e.delta?.partial_json === '{"n":1}'));
    });

    test('5c. CodexConverter accumulates reasoning items, guards missing response.usage, and cleans requestStates', () => {
        const converter = new CodexConverter();

        const singleConverted = converter.toOpenAIResponsesResponse({
            id: 'resp_codex_single',
            status: 'completed',
            output: [
                { id: 'rs_1', type: 'reasoning', summary: [{ text: 'alpha '.repeat(40) }] },
                { id: 'rs_empty', type: 'reasoning', summary: [] },
                { type: 'message', content: [{ type: 'output_text', text: 'done' }] }
            ],
            usage: { input_tokens: 10, output_tokens: 200, total_tokens: 210 }
        }, 'gpt-5-codex');
        const singleReasoningTokens = singleConverted.usage.output_tokens_details.reasoning_tokens;
        assert.ok(singleReasoningTokens > 0);

        const converted = converter.toOpenAIResponsesResponse({
            id: 'resp_codex_1',
            status: 'completed',
            output: [
                { id: 'rs_1', type: 'reasoning', summary: [{ text: 'alpha '.repeat(40) }] },
                { id: 'rs_2', type: 'reasoning', summary: [{ text: 'beta '.repeat(40) }] },
                { type: 'message', content: [{ type: 'output_text', text: 'done' }] }
            ],
            usage: { input_tokens: 10, output_tokens: 200, total_tokens: 210 }
        }, 'gpt-5-codex');

        const reasoningItems = converted.output.filter(i => i.type === 'reasoning');
        assert.equal(reasoningItems.length, 2);
        assert.equal(reasoningItems[0].summary[0].text, 'alpha '.repeat(40));
        assert.equal(reasoningItems[1].summary[0].text, 'beta '.repeat(40));
        assert.ok(converted.usage.output_tokens_details.reasoning_tokens > singleReasoningTokens);

        converter._getReqState(null);
        const oaiFinal = converter.toOpenAIStreamChunk({
            type: 'response.completed',
            response: { id: 'resp_no_usage' }
        }, 'gpt-5-codex', null);
        assert.ok(oaiFinal);
        assert.equal(converter._peekReqState(null), undefined);

        converter._getReqState(null);
        const claudeFinal = converter.toClaudeStreamChunk({
            type: 'response.completed',
            response: { id: 'resp_no_usage_2', status: 'completed' }
        }, 'claude-sonnet-4-5', null);
        assert.ok(Array.isArray(claudeFinal));
        assert.equal(converter._peekReqState(null), undefined);
    });

    test('5d. GeminiConverter skips duplicate immediate thinking+signature_delta block when part.text is present', () => {
        const converter = new GeminiConverter();

        const withTextEvents = converter.toClaudeStreamChunk({
            candidates: [{
                content: {
                    parts: [{
                        thought: true,
                        text: 'thinking text',
                        thoughtSignature: 'raw-gem-sig'
                    }]
                }
            }]
        }, 'gemini-2.5-pro', 'req-gem-with-text');

        const startBlocks = withTextEvents.filter(e => e.type === 'content_block_start');
        assert.equal(startBlocks.length, 1);

        const sigOnlyEvents = converter.toClaudeStreamChunk({
            candidates: [{
                content: {
                    parts: [{
                        thought: true,
                        thoughtSignature: 'raw-gem-sig'
                    }]
                }
            }]
        }, 'gemini-2.5-pro', 'req-gem-sig-only');

        assert.ok(sigOnlyEvents.some(e => e.type === 'content_block_delta' && e.delta?.type === 'signature_delta'));
    });

    test('6a. usage-service formatTimestamp catches invalid numeric timestamps without throwing RangeError', () => {
        const out = formatAntigravityUsage({
            groups: [{
                displayName: 'G',
                buckets: [{
                    bucketId: 'gemini-weekly',
                    remainingFraction: 0.5,
                    resetTime: 1e20
                }]
            }]
        });
        assert.equal(out.items[0].resetAt, null);
    });

    test('6b. provider-config-linker checks configsPath + path.sep prefix and serializes autoLinkProviderConfigs via withFileLock', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-linker-'));
        const poolsPath = path.join(tmpDir, 'provider_pools.json');
        const siblingDir = path.join(process.cwd(), 'configs', `trae-sibling-${Date.now()}`);
        const validDir = path.join(process.cwd(), 'configs', 'trae', `p2-test-${Date.now()}`);
        cleanups.push(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            fs.rmSync(siblingDir, { recursive: true, force: true });
            fs.rmSync(validDir, { recursive: true, force: true });
        });

        fs.mkdirSync(siblingDir, { recursive: true });
        const siblingCred = path.join(siblingDir, 'fake_oauth_creds.json');
        fs.writeFileSync(siblingCred, JSON.stringify({ access_token: 'x' }));

        const cfgSibling = { PROVIDER_POOLS_FILE_PATH: poolsPath, providerPools: {} };
        await autoLinkProviderConfigs(cfgSibling, {
            onlyCurrentCred: true,
            credPath: path.relative(process.cwd(), siblingCred)
        });
        assert.equal(Object.keys(cfgSibling.providerPools).length, 0);
        assert.equal(fs.existsSync(poolsPath), false);

        fs.mkdirSync(validDir, { recursive: true });
        const validCred = path.join(validDir, 'valid_oauth_creds.json');
        fs.writeFileSync(validCred, JSON.stringify({ access_token: 'ok' }));

        const cfg1 = { PROVIDER_POOLS_FILE_PATH: poolsPath, providerPools: {} };
        const cfg2 = { PROVIDER_POOLS_FILE_PATH: poolsPath, providerPools: {} };
        await Promise.all([
            autoLinkProviderConfigs(cfg1, {
                onlyCurrentCred: true,
                credPath: path.relative(process.cwd(), validCred)
            }),
            autoLinkProviderConfigs(cfg2, {
                onlyCurrentCred: true,
                credPath: path.relative(process.cwd(), validCred)
            })
        ]);

        const persisted = JSON.parse(fs.readFileSync(poolsPath, 'utf8'));
        assert.equal(persisted.trae?.length, 1);
    });
});
