import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createStreamAbortScope } from '../src/handlers/stream-lifecycle.ts';

v8.setFlagsFromString('--expose_gc');
const gc = vm.runInNewContext('gc');

// 回归：AbortSignal.any() 组合信号上的 abort 监听器若不移除，Node 会把它放进内部全局
// gcPersistentSignals 强引用住，连带 res → req → 请求体 chunks 永久泄漏（线上 600 请求涨到 1.7GB）。
function makeRes() {
    const res = new EventEmitter();
    res.req = { signal: new AbortController().signal };
    return res;
}

describe('createStreamAbortScope listener cleanup', () => {
    for (const label of ['Stream', 'Unary']) {
        test(`${label}: dispose removes abort listener from combined signal (first frame)`, () => {
            const res = makeRes();
            let combined;
            {
                using scope = createStreamAbortScope({ res, retryContext: null, isRetryFrame: false, label });
                combined = scope.combinedSignal;
                assert.notEqual(combined, res.req.signal, 'should be a composite AbortSignal.any() signal');
                assert.notEqual(combined, scope.abortController.signal, 'should combine both abortController and client signal');
                assert.equal(getEventListeners(combined, 'abort').length, 1);
            }
            assert.equal(getEventListeners(combined, 'abort').length, 0);
            assert.equal(res.listenerCount('close'), 0);
            assert.equal(res.listenerCount('error'), 0);
        });

        test(`${label}: retry frame also removes its own abort listener but keeps first-frame res listeners`, () => {
            const res = makeRes();
            const first = createStreamAbortScope({ res, retryContext: null, isRetryFrame: false, label });
            const retryContext = {
                abortController: first.abortController,
                clientSignal: first.clientSignal,
                clientDisconnected: first.clientDisconnected
            };
            const retry = createStreamAbortScope({ res, retryContext, isRetryFrame: true, label });
            assert.equal(getEventListeners(retry.combinedSignal, 'abort').length, 1);
            retry[Symbol.dispose]();
            assert.equal(getEventListeners(retry.combinedSignal, 'abort').length, 0);
            assert.equal(res.listenerCount('close'), 1, 'retry frame must not detach first-frame res listener');
            assert.equal(res.listenerCount('error'), label === 'Stream' ? 1 : 0);
            first[Symbol.dispose]();
            assert.equal(getEventListeners(first.combinedSignal, 'abort').length, 0);
            assert.equal(res.listenerCount('close'), 0);
            assert.equal(res.listenerCount('error'), 0);
        });

        test(`${label}: res/req can be garbage collected when client signal never aborts`, async () => {
            const clientController = new AbortController();
            const refs = (() => {
                const res = new EventEmitter();
                const payload = Buffer.alloc(64 * 1024, 1);
                res.req = { signal: clientController.signal, payload };
                using _scope = createStreamAbortScope({ res, retryContext: null, isRetryFrame: false, label });
                return [new WeakRef(res), new WeakRef(res.req), new WeakRef(payload)];
            })();

            await new Promise((resolve) => setImmediate(resolve));
            gc();
            for (const ref of refs) {
                assert.equal(ref.deref(), undefined, 'scope disposal should allow GC of res/req/payload');
            }
            assert.equal(clientController.signal.aborted, false);
        });
    }
});
