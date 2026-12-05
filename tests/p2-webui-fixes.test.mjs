import { describe, test, before, beforeEach, afterEach } from 'node:test';
import { registerHooks } from 'node:module';
import { expect, jest } from './support/harness.mjs';
import htm from '../static/vendor/htm@3.1.1/htm.mjs';

// 离线测试环境中 devDependencies(@preact/signals / preact) 可能未安装；
// 仅在原生解析失败时为 @preact/signals 提供最小响应式替身，确保 store/toast 等真实模块可加载运行。
registerHooks({
    resolve(specifier, context, nextResolve) {
        try {
            return nextResolve(specifier, context);
        } catch (error) {
            if (specifier === '@preact/signals') {
                return {
                    shortCircuit: true,
                    url: 'data:text/javascript,export const signal=(v)=>({value:v});'
                };
            }
            throw error;
        }
    }
});

// 轻量 Preact hooks 替身，供 useSecretReveal 与 ProviderManagerModal 的生命周期/异步状态测试使用
function createHookHarness() {
    let slots = [];
    let cursor = 0;
    let pendingEffects = [];
    let activeEffects = [];
    let onStateUpdate = null;

    const reset = () => {
        for (const eff of activeEffects) {
            if (typeof eff.cleanup === 'function') eff.cleanup();
        }
        slots = [];
        cursor = 0;
        pendingEffects = [];
        activeEffects = [];
        onStateUpdate = null;
    };

    const setRenderTrigger = (fn) => {
        onStateUpdate = fn;
    };

    const beginRender = () => {
        cursor = 0;
        pendingEffects = [];
    };

    const flushEffects = () => {
        const list = pendingEffects.splice(0);
        for (const item of list) {
            if (typeof item.prev?.cleanup === 'function') item.prev.cleanup();
            const cleanup = item.fn();
            const entry = { index: item.index, deps: item.deps, cleanup };
            slots[item.index] = entry;
            const pos = activeEffects.indexOf(item.prev);
            if (pos >= 0) activeEffects[pos] = entry;
            else activeEffects.push(entry);
        }
    };

    const unmount = () => {
        for (const eff of activeEffects) {
            if (typeof eff.cleanup === 'function') eff.cleanup();
        }
        activeEffects = [];
    };

    const depsChanged = (prevDeps, nextDeps) => {
        if (!prevDeps || !nextDeps) return true;
        if (prevDeps.length !== nextDeps.length) return true;
        return nextDeps.some((dep, i) => !Object.is(dep, prevDeps[i]));
    };

    const useState = (init) => {
        const idx = cursor++;
        if (!(idx in slots)) {
            slots[idx] = typeof init === 'function' ? init() : init;
        }
        const setState = (next) => {
            const resolved = typeof next === 'function' ? next(slots[idx]) : next;
            if (!Object.is(resolved, slots[idx])) {
                slots[idx] = resolved;
                onStateUpdate?.();
            }
        };
        return [slots[idx], setState];
    };

    const useRef = (init) => {
        const idx = cursor++;
        if (!(idx in slots)) slots[idx] = { current: init };
        return slots[idx];
    };

    const useEffect = (fn, deps) => {
        const idx = cursor++;
        const prev = slots[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
            pendingEffects.push({ index: idx, fn, deps, prev });
        }
    };

    const useMemo = (fn, deps) => {
        const idx = cursor++;
        const prev = slots[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
            const value = fn();
            slots[idx] = { value, deps };
            return value;
        }
        return prev.value;
    };

    const useCallback = (fn, deps) => useMemo(() => fn, deps);

    const h = (type, props, ...children) => ({ type, props: props || {}, children });
    const html = htm.bind(h);

    return {
        api: {
            html,
            render: () => {},
            Fragment: Symbol('Fragment'),
            createPortal: (node) => node,
            useState,
            useEffect,
            useRef,
            useMemo,
            useCallback
        },
        reset,
        setRenderTrigger,
        beginRender,
        flushEffects,
        unmount
    };
}

const hooks = createHookHarness();
const mockApiGet = jest.fn();
const mockApiPost = jest.fn();
const mockApiPostForm = jest.fn();

const pgStoreState = {
    pgMessages: { value: [] },
    pgStreaming: { value: false },
    pgPendingFiles: { value: [] },
    pgLoaded: { value: false },
    pgApiKey: { value: '' },
    pgProviders: { value: [] },
    pgModels: { value: {} },
    pgConfig: {
        value: {
            provider: 'openai-custom',
            model: 'gpt-4o',
            interfaceType: 'chat',
            stream: true,
            effort: '',
            system: ''
        }
    },
    PROVIDER_STORAGE_KEY: 'pg_provider',
    MODEL_STORAGE_KEY: 'pg_model'
};
let nextPgId = 1;

jest.mock('@ui/html.js', () => hooks.api);
jest.mock('@ui/lib/i18n.js', () => ({ t: (key) => key }));
jest.mock('@ui/lib/api.js', () => ({
    api: {
        get: mockApiGet,
        post: mockApiPost,
        postForm: mockApiPostForm
    }
}));
jest.mock('@ui/store/events.js', () => ({ on: () => () => {} }));
jest.mock('@ui/sections/playground/store.js', () => ({
    ...pgStoreState,
    createMessageId: () => nextPgId++
}));

function makeSseStream(chunks, { onCancel, errorAfterLast = null } = {}) {
    const encoder = new TextEncoder();
    let index = 0;
    const reader = {
        async read() {
            if (index < chunks.length) {
                return { done: false, value: encoder.encode(chunks[index++]) };
            }
            if (errorAfterLast) {
                const err = errorAfterLast;
                errorAfterLast = null;
                throw err;
            }
            return { done: true, value: undefined };
        },
        async cancel() {
            onCancel?.();
        }
    };
    return { body: { getReader: () => reader } };
}

function findVnode(node, predicate) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
        for (const item of node) {
            const hit = findVnode(item, predicate);
            if (hit) return hit;
        }
        return null;
    }
    if (predicate(node)) return node;
    const fromPropsChildren = node.props?.children ? findVnode(node.props.children, predicate) : null;
    if (fromPropsChildren) return fromPropsChildren;
    return node.children ? findVnode(node.children, predicate) : null;
}

const originalFetch = globalThis.fetch;
const originalDocument = globalThis.document;
const originalLocalStorage = globalThis.localStorage;

describe('P2 WebUI 与脚本修复回归', () => {
    let streamSse;
    let sendChat;
    let clearConversation;
    let useSecretReveal;
    let buildForm;
    let buildPayload;
    let toast;
    let toasts;
    let ProviderManagerModal;

    before(async () => {
        ({ streamSse } = await import('@ui/lib/sse.js'));
        ({ sendChat, clearConversation } = await import('@ui/sections/playground/service.js'));
        ({ useSecretReveal } = await import('@ui/hooks/useSecretReveal.js'));
        ({ buildForm, buildPayload } = await import('@ui/sections/config/config-model.js'));
        ({ toast, toasts } = await import('@ui/store/toast.js'));
        ({ ProviderManagerModal } = await import('@ui/sections/providers/ProviderManagerModal.js'));
    });

    beforeEach(() => {
        hooks.reset();
        mockApiGet.mockReset();
        mockApiPost.mockReset();
        mockApiPostForm.mockReset();
        pgStoreState.pgMessages.value = [];
        pgStoreState.pgStreaming.value = false;
        pgStoreState.pgPendingFiles.value = [];
        pgStoreState.pgApiKey.value = 'test-key';
        toasts.value = [];
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        globalThis.document = originalDocument;
        globalThis.localStorage = originalLocalStorage;
        hooks.reset();
    });

    test('streamSse 在回调抛错与正常结束时都会 cancel reader，并跳过非法 JSON', async () => {
        let cancelCount = 0;
        const events = [];
        const response1 = makeSseStream(
            ['data: {not-json}\n\nevent: progress\ndata: {"step":1}\n\n'],
            { onCancel: () => { cancelCount++; } }
        );
        await streamSse(response1, (event, payload) => events.push({ event, payload }));
        expect(events).toEqual([{ event: 'progress', payload: { step: 1 } }]);
        expect(cancelCount).toBe(1);

        let cancelOnThrow = 0;
        const response2 = makeSseStream(
            ['event: error\ndata: {"message":"boom"}\n\n'],
            { onCancel: () => { cancelOnThrow++; } }
        );
        await expect(streamSse(response2, () => {
            throw new Error('stop early');
        })).rejects.toThrow('stop early');
        expect(cancelOnThrow).toBe(1);
    });

    test('playground appendMessage 截断至最近 100 条消息', async () => {
        pgStoreState.pgMessages.value = Array.from({ length: 99 }, (_, i) => ({
            id: i + 1,
            role: 'user',
            content: `m-${i + 1}`,
            streaming: false
        }));
        globalThis.fetch = async () => ({
            ok: true,
            ...makeSseStream(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'])
        });

        await sendChat('latest', []);
        expect(pgStoreState.pgMessages.value.length).toBe(100);
        // 99 + 2(user, assistant) = 101 -> 最旧的 id=1 被裁掉
        expect(pgStoreState.pgMessages.value[0].id).toBe(2);
        expect(pgStoreState.pgMessages.value.at(-1).content).toBe('ok');
    });

    test('playground streamResponse 跳过坏 JSON、在终止/异常时 cancel reader，且 clearConversation 不被旧流覆盖状态', async () => {
        let cancel1 = 0;
        let cancel2 = 0;
        let releaseStream1;
        const stream1Wait = new Promise((resolve) => { releaseStream1 = resolve; });

        const encoder = new TextEncoder();
        const signals = [];
        let fetchCount = 0;

        globalThis.fetch = async (_url, init) => {
            fetchCount++;
            signals.push(init.signal);
            if (fetchCount === 1) {
                let readStep = 0;
                const reader1 = {
                    async read() {
                        if (readStep === 0) {
                            readStep++;
                            return {
                                done: false,
                                value: encoder.encode('data: {bad-json\n\ndata: {"choices":[{"delta":{"content":"partial-text"}}]}\n\n')
                            };
                        }
                        await stream1Wait;
                        const err = new Error('Aborted');
                        err.name = 'AbortError';
                        throw err;
                    },
                    async cancel() {
                        cancel1++;
                    }
                };
                return { ok: true, body: { getReader: () => reader1 } };
            }

            let releaseStream2;
            const stream2Done = new Promise((resolve) => { releaseStream2 = resolve; });
            globalThis.__releaseStream2 = releaseStream2;
            let step2 = 0;
            const reader2 = {
                async read() {
                    if (step2 === 0) {
                        step2++;
                        await stream2Done;
                        return { done: false, value: encoder.encode('data: {"choices":[{"delta":{"content":"second"}}]}\n\ndata: [DONE]\n\n') };
                    }
                    return { done: true, value: undefined };
                },
                async cancel() {
                    cancel2++;
                }
            };
            return { ok: true, body: { getReader: () => reader2 } };
        };

        const chat1 = sendChat('first', []);
        // 等 first 请求进入 streamResponse 的第二次 read 等待点
        await new Promise((r) => setTimeout(r, 20));
        expect(pgStoreState.pgStreaming.value).toBe(true);

        clearConversation();
        expect(signals[0].aborted).toBe(true);
        expect(pgStoreState.pgStreaming.value).toBe(false);

        const chat2 = sendChat('second', []);
        expect(pgStoreState.pgStreaming.value).toBe(true);

        // 旧请求此时退出（带未播放完的 partial-text 与 AbortError），不得覆写 chat2 的 pgStreaming，也不得阻塞 800ms drain
        const t0 = Date.now();
        releaseStream1();
        await chat1;
        expect(Date.now() - t0).toBeLessThan(400);
        expect(cancel1).toBe(1);
        expect(pgStoreState.pgStreaming.value).toBe(true);

        globalThis.__releaseStream2();
        await chat2;
        delete globalThis.__releaseStream2;
        expect(cancel2).toBe(1);
        expect(pgStoreState.pgStreaming.value).toBe(false);
        expect(pgStoreState.pgMessages.value.at(-1).content).toBe('second');
    });

    test('useSecretReveal 在卸载或 value 变化时不写回过时状态，并在 value 变化时重置 visible', async () => {
        let currentValue = 'sk-****1';
        let resolveReveal;
        let rejectReveal;
        const reveal = () => new Promise((resolve, reject) => {
            resolveReveal = resolve;
            rejectReveal = reject;
        });

        let latest;
        const renderHook = () => {
            hooks.beginRender();
            latest = useSecretReveal({ value: currentValue, reveal });
            hooks.flushEffects();
        };
        hooks.setRenderTrigger(renderHook);

        // 1. value 在回读期间变化：旧回读落盘不应污染新 value 的 shown / visible
        renderHook();
        const pending1 = latest.toggle();
        currentValue = 'sk-****2';
        renderHook();
        resolveReveal('secret-for-1');
        await pending1;
        expect(latest.visible).toBe(false);
        expect(latest.shown).toBe('sk-****2');

        // 2. 正常展开后切换 value：visible 自动收起，shown 退回脱敏值
        const pending2 = latest.toggle();
        resolveReveal('secret-for-2');
        await pending2;
        expect(latest.visible).toBe(true);
        expect(latest.shown).toBe('secret-for-2');
        currentValue = 'sk-****3';
        renderHook();
        expect(latest.visible).toBe(false);
        expect(latest.shown).toBe('sk-****3');

        // 3. 卸载后回读完成（resolve 与 reject）：aliveRef 均拦住 setState
        let renderCalls = 0;
        hooks.setRenderTrigger(() => { renderCalls++; });
        const pending3 = latest.toggle();
        hooks.unmount();
        resolveReveal('secret-after-unmount');
        await pending3;
        expect(renderCalls).toBe(0);

        hooks.reset();
        hooks.setRenderTrigger(renderHook);
        renderHook();
        hooks.setRenderTrigger(() => { renderCalls++; });
        const pending4 = latest.toggle();
        hooks.unmount();
        rejectReveal(new Error('network error'));
        await pending4;
        expect(renderCalls).toBe(0);
    });

    test('ProviderManagerModal 仅在选定文件上传期间置 uploading，取消选文件或异常后恢复', async () => {
        const store = new Map();
        globalThis.localStorage = {
            getItem: (k) => store.get(k) ?? null,
            setItem: (k, v) => store.set(k, String(v))
        };

        let createdInput = null;
        globalThis.document = {
            createElement: (tag) => {
                if (tag !== 'input') return {};
                createdInput = {
                    type: '',
                    accept: '',
                    files: [],
                    onchange: null,
                    click() {},
                    remove() {}
                };
                return createdInput;
            }
        };

        mockApiGet.mockImplementation(async () => ({
            providers: [{
                uuid: 'node-1',
                isHealthy: true,
                isDisabled: false,
                customName: 'Node 1',
                ANTIGRAVITY_OAUTH_CREDS_FILE_PATH: ''
            }]
        }));

        let resolveUpload;
        let rejectUpload;
        mockApiPostForm.mockImplementation(() => new Promise((resolve, reject) => {
            resolveUpload = resolve;
            rejectUpload = reject;
        }));

        let tree;
        const renderModal = () => {
            hooks.beginRender();
            tree = ProviderManagerModal({
                providerType: 'gemini-antigravity',
                onClose: () => {},
                onChanged: () => {}
            });
            hooks.flushEffects();
        };
        hooks.setRenderTrigger(renderModal);

        renderModal();
        await new Promise((r) => setTimeout(r, 10));

        const editBtn = findVnode(tree, (n) => n.type === 'button' && String(n.props.class || '').includes('btn-edit'));
        expect(editBtn).toBeTruthy();
        editBtn.props.onClick({ stopPropagation: () => {} });

        const getCredField = () => findVnode(
            tree,
            (n) => typeof n.type === 'function' && n.props?.fieldKey === 'ANTIGRAVITY_OAUTH_CREDS_FILE_PATH'
        );
        expect(getCredField().props.uploading).toBe(false);

        // 打开文件选择器但未选择（取消对话框）：uploading 保持 false
        getCredField().props.onUpload();
        expect(createdInput).toBeTruthy();
        expect(getCredField().props.uploading).toBe(false);

        // onchange 时 files 为空：直接返回，uploading 仍为 false
        createdInput.files = [];
        await createdInput.onchange();
        expect(mockApiPostForm.mock.calls.length).toBe(0);
        expect(getCredField().props.uploading).toBe(false);

        // 选中有效文件：上传进行中 uploading === true，完成后回落为 false
        createdInput.files = [{ name: 'cred.json', size: 128 }];
        const uploadTask = createdInput.onchange();
        expect(getCredField().props.uploading).toBe(true);
        resolveUpload({ filePath: '/tmp/cred.json' });
        await uploadTask;
        expect(getCredField().props.uploading).toBe(false);

        // 上传失败时 finally 同样清空 uploading
        getCredField().props.onUpload();
        createdInput.files = [{ name: 'cred2.json', size: 128 }];
        const failedTask = createdInput.onchange();
        expect(getCredField().props.uploading).toBe(true);
        rejectUpload(new Error('network fail'));
        await failedTask;
        expect(getCredField().props.uploading).toBe(false);
    });

    test('config-model 保留合法 0 值并拒绝 NaN 退回默认', () => {
        const built = buildForm({
            MODEL_PROVIDER: 'gemini-antigravity',
            REQUEST_MAX_RETRIES: 0,
            REQUEST_BASE_DELAY: 0,
            CREDENTIAL_SWITCH_MAX_RETRIES: 0,
            EMPTY_RESPONSE_MAX_RETRIES: 0,
            EMPTY_RESPONSE_RETRY_DELAY_MS: 0,
            RATE_LIMIT_COOLDOWN_MS: 0
        });
        expect(built.fields.REQUEST_MAX_RETRIES).toBe(0);
        expect(built.fields.REQUEST_BASE_DELAY).toBe(0);
        expect(built.fields.CREDENTIAL_SWITCH_MAX_RETRIES).toBe(0);

        const selections = {
            modelProviders: ['gemini-antigravity'],
            proxyProviders: [],
            tlsProviders: [],
            healthProviders: []
        };
        const zeroPayload = buildPayload(built.fields, selections);
        expect(zeroPayload.REQUEST_MAX_RETRIES).toBe(0);
        expect(zeroPayload.REQUEST_BASE_DELAY).toBe(0);
        expect(zeroPayload.CREDENTIAL_SWITCH_MAX_RETRIES).toBe(0);
        expect(zeroPayload.EMPTY_RESPONSE_MAX_RETRIES).toBe(0);
        expect(zeroPayload.EMPTY_RESPONSE_RETRY_DELAY_MS).toBe(0);
        expect(zeroPayload.RATE_LIMIT_COOLDOWN_MS).toBe(0);

        const fallbackPayload = buildPayload({
            ...built.fields,
            REQUEST_MAX_RETRIES: '',
            REQUEST_BASE_DELAY: 'bad',
            CREDENTIAL_SWITCH_MAX_RETRIES: undefined,
            EMPTY_RESPONSE_MAX_RETRIES: '',
            EMPTY_RESPONSE_RETRY_DELAY_MS: '',
            RATE_LIMIT_COOLDOWN_MS: 'NaN'
        }, selections);
        expect(fallbackPayload.REQUEST_MAX_RETRIES).toBe(3);
        expect(fallbackPayload.REQUEST_BASE_DELAY).toBe(1000);
        expect(fallbackPayload.CREDENTIAL_SWITCH_MAX_RETRIES).toBe(5);
        expect(fallbackPayload.EMPTY_RESPONSE_MAX_RETRIES).toBe(5);
        expect(fallbackPayload.EMPTY_RESPONSE_RETRY_DELAY_MS).toBe(500);
        expect(fallbackPayload.RATE_LIMIT_COOLDOWN_MS).toBe(30000);
    });

    test('toast 单参数与三参数调用在 success/error/info/warning 上保持一致', () => {
        toast.success('已保存');
        toast.info('加载中');
        toast.warning('注意配额');
        toast.error('请求失败');
        toast.success('标题', '详细内容', 0);

        expect(toasts.value.slice(0, 4).map(({ type, title, message }) => ({ type, title, message }))).toEqual([
            { type: 'success', title: undefined, message: '已保存' },
            { type: 'info', title: undefined, message: '加载中' },
            { type: 'warning', title: undefined, message: '注意配额' },
            { type: 'error', title: undefined, message: '请求失败' }
        ]);
        expect(toasts.value[4]).toMatchObject({ type: 'success', title: '标题', message: '详细内容' });
    });
});
