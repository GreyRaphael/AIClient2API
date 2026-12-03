import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import v8 from 'node:v8';
import vm from 'node:vm';
import { getRequestBody } from '../src/utils/common.ts';

v8.setFlagsFromString('--expose_gc');
const gc = vm.runInNewContext('gc');

function createTrackedRequest() {
    const req = new EventEmitter();
    req.headers = {};
    req.destroyed = false;
    req.resumed = false;
    req.destroy = () => {
        req.destroyed = true;
    };
    req.resume = () => {
        req.resumed = true;
    };
    return req;
}

/** 仅在局部作用域内构造 chunk 并保留 WeakRef，验证即使 req 仍存活也不会阻断 chunk 被 GC 回收。 */
function emitTrackedChunks(req, payloads) {
    return payloads.map((item) => {
        const chunk = typeof item === 'string' ? Buffer.from(item, 'utf8') : item;
        req.emit('data', chunk);
        return new WeakRef(chunk);
    });
}

async function assertCollected(refs) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
    for (const ref of refs) {
        assert.equal(ref.deref(), undefined, 'raw request chunk should be collectable while req is still alive');
    }
}

describe('getRequestBody chunk cleanup', () => {
    test('releases raw chunks after valid JSON body is parsed even while req stays referenced', async () => {
        const req = createTrackedRequest();
        const bodyPromise = getRequestBody(req);
        const refs = emitTrackedChunks(req, ['{"hello":', '"world","pad":"' + 'x'.repeat(8192) + '"}']);
        req.emit('end');

        const parsed = await bodyPromise;
        assert.equal(parsed.hello, 'world');
        await assertCollected(refs);
        assert.equal(req.destroyed, false);
    });

    test('releases raw chunks when JSON parsing fails', async () => {
        const req = createTrackedRequest();
        const bodyPromise = getRequestBody(req);
        const refs = emitTrackedChunks(req, ['{not-valid-json-' + 'x'.repeat(4096)]);
        req.emit('end');

        await assert.rejects(bodyPromise, /Invalid JSON in request body/);
        await assertCollected(refs);
    });

    test('releases raw chunks on stream error (fail path)', async () => {
        const req = createTrackedRequest();
        const bodyPromise = getRequestBody(req);
        const refs = emitTrackedChunks(req, ['{"partial":"' + 'x'.repeat(4096)]);
        req.emit('error', new Error('socket reset'));

        await assert.rejects(bodyPromise, /socket reset/);
        assert.equal(req.destroyed, true);
        await assertCollected(refs);
    });

    test('releases raw chunks when streaming body exceeds maxBytes (rejectTooLarge path)', async () => {
        const req = createTrackedRequest();
        const bodyPromise = getRequestBody(req, { maxBytes: 64 });
        const refs = emitTrackedChunks(req, ['a'.repeat(32), 'b'.repeat(64)]);

        await assert.rejects(bodyPromise, (err) => err.code === 'BODY_TOO_LARGE' && err.statusCode === 413);
        assert.equal(req.resumed, true);
        await assertCollected(refs);
    });

    test('releases raw chunks via finally even if Buffer.concat throws', async () => {
        const req = createTrackedRequest();
        const bodyPromise = getRequestBody(req);
        const refs = (() => {
            const invalidChunk = { length: 4 };
            req.emit('data', invalidChunk);
            return [new WeakRef(invalidChunk)];
        })();
        req.emit('end');

        await assert.rejects(bodyPromise, /Invalid JSON in request body/);
        await assertCollected(refs);
    });
});
