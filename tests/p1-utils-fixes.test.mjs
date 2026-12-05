import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpProxyAgent } from 'http-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';

import TLSSidecar from '../src/utils/tls-sidecar.ts';
import { parseProxyUrl } from '../src/utils/proxy-utils.ts';
import { withFileLock } from '../src/utils/file-lock.ts';
import { Logger } from '../src/utils/logger.ts';

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

test('TLSSidecar.wrapAxiosConfig serializes query params into X-Target-Url and removes config.params', () => {
    const sidecar = new TLSSidecar();
    sidecar.ready = true;
    sidecar.process = /** @type {any} */ ({});
    sidecar.baseUrl = 'http://127.0.0.1:19090';

    const sseConfig = {
        url: 'https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent',
        params: { alt: 'sse' },
        headers: { 'Content-Type': 'application/json' },
    };
    const wrapped = sidecar.wrapAxiosConfig(sseConfig, 'http://127.0.0.1:7890');
    assert.equal(wrapped.url, 'http://127.0.0.1:19090');
    assert.equal(wrapped.headers['X-Target-Url'], 'https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse');
    assert.equal(wrapped.headers['X-Proxy-Url'], 'http://127.0.0.1:7890');
    assert.equal('params' in wrapped, false);
    assert.equal(wrapped.proxy, false);

    // 保留已有 query 参数
    const appendConfig = {
        url: 'https://example.com/v1/stream?existing=1',
        params: { alt: 'sse' },
    };
    sidecar.wrapAxiosConfig(appendConfig, null);
    assert.equal(appendConfig.headers['X-Target-Url'], 'https://example.com/v1/stream?existing=1&alt=sse');
    assert.equal('params' in appendConfig, false);

    // 兼容 baseURL + 自定义 paramsSerializer
    const customConfig = {
        baseURL: 'https://api.example.com',
        url: '/v1/chat',
        params: { tags: ['a', 'b'] },
        paramsSerializer: (p) => `tags=${p.tags.join(',')}`,
    };
    sidecar.wrapAxiosConfig(customConfig, null);
    assert.equal(customConfig.headers['X-Target-Url'], 'https://api.example.com/v1/chat?tags=a,b');
    assert.equal('params' in customConfig, false);
    assert.equal('baseURL' in customConfig, false);
});

test('TLSSidecar stops health checks on exit/error, cancels pending restartTimer in stop(), and resets isShuttingDown on start()', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-sidecar-'));
    const scriptPath = path.join(tmpDir, 'mock-sidecar.mjs');
    fs.writeFileSync(scriptPath, '#!/usr/bin/env node\nsetInterval(() => {}, 10000);\n', { mode: 0o755 });

    const sidecar = new TLSSidecar();
    sidecar._waitForReady = async () => true;
    sidecar._healthCheck = async () => true;

    t.after(async () => {
        t.mock.timers.reset();
        const proc = sidecar.process;
        if (proc) {
            proc.kill('SIGKILL');
            await new Promise((resolve) => proc.once('exit', resolve));
        }
        await sidecar.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 先用真实定时器验证 healthCheckTimer 与 restartTimer 均已 unref
    const initialStarted = await sidecar.start({ port: 0, binaryPath: scriptPath });
    assert.equal(initialStarted, true);
    assert.ok(sidecar.healthCheckTimer, 'healthCheckTimer should be active after start');
    assert.equal(sidecar.healthCheckTimer.hasRef(), false, 'healthCheckTimer should be unrefed');

    const initialProc = sidecar.process;
    assert.ok(initialProc);
    const initialExit = new Promise((resolve) => initialProc.once('exit', resolve));
    initialProc.kill('SIGKILL');
    await initialExit;
    assert.ok(sidecar.restartTimer, 'unexpected exit should schedule restartTimer');
    assert.equal(sidecar.restartTimer.hasRef(), false, 'restartTimer should be unrefed');
    await sidecar.stop();
    assert.equal(sidecar.restartTimer, null, 'stop() must clear pending restartTimer');

    // 再启用 setTimeout mock 验证 restartTimer 在 stop() 后即使推进 5000ms 也不会拉起进程
    sidecar.restartCount = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const started = await sidecar.start({ port: 0, binaryPath: scriptPath });
    assert.equal(started, true);
    assert.equal(sidecar.isShuttingDown, false, 'start() must reset isShuttingDown = false');
    assert.ok(sidecar.healthCheckTimer);

    // 模拟意外退出 -> 停止 healthCheck 并调度 restartTimer
    const firstProc = sidecar.process;
    assert.ok(firstProc);
    const firstExit = new Promise((resolve) => firstProc.once('exit', resolve));
    firstProc.kill('SIGKILL');
    await firstExit;

    assert.equal(sidecar.healthCheckTimer, null, 'exit must clear healthCheckTimer');
    assert.ok(sidecar.restartTimer, 'unexpected exit should schedule restartTimer');

    // stop() 必须在重启前取消 restartTimer 并阻止后续拉起
    await sidecar.stop();
    assert.equal(sidecar.isShuttingDown, true);
    assert.equal(sidecar.restartTimer, null, 'stop() must clear pending restartTimer');

    t.mock.timers.tick(5000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sidecar.process, null, 'sidecar must not respawn after stop()');

    // 再次 start() 必须重置 isShuttingDown，且 child error 也要停止 healthCheckTimer
    const restarted = await sidecar.start({ port: 0, binaryPath: scriptPath });
    assert.equal(restarted, true);
    assert.equal(sidecar.isShuttingDown, false, 'start() must reset isShuttingDown = false');
    assert.ok(sidecar.healthCheckTimer);

    const secondProc = sidecar.process;
    assert.ok(secondProc);
    secondProc.emit('error', new Error('simulated spawn failure'));
    assert.equal(sidecar.healthCheckTimer, null, 'child error must clear healthCheckTimer');
    assert.equal(sidecar.process, null);

    // 杀掉真实底层子进程，避免残留
    const secondExit = new Promise((resolve) => secondProc.once('exit', resolve));
    secondProc.kill('SIGKILL');
    await secondExit;
});

test('parseProxyUrl caps agentCache at 256 entries with LRU eviction and deduplicates agent destroy', (t) => {
    const httpDestroy = t.mock.method(HttpProxyAgent.prototype, 'destroy');
    const httpsDestroy = t.mock.method(HttpsProxyAgent.prototype, 'destroy');
    const socksDestroy = t.mock.method(SocksProxyAgent.prototype, 'destroy');

    // 先写入一个 SOCKS5 代理，再写入 255 个 HTTP 代理（共 256 个）
    const socksEntry = parseProxyUrl('socks5://127.0.0.1:41000');
    assert.ok(socksEntry);
    const oldestHttp = parseProxyUrl('http://127.0.0.1:41001');
    assert.ok(oldestHttp);
    for (let i = 2; i < 256; i++) {
        assert.ok(parseProxyUrl(`http://127.0.0.1:${41000 + i}`));
    }
    assert.equal(httpDestroy.mock.callCount(), 0);
    assert.equal(httpsDestroy.mock.callCount(), 0);
    assert.equal(socksDestroy.mock.callCount(), 0);

    // 命中 SOCKS5 代理，刷新其 LRU 顺序，使 41001 成为最久未使用项
    assert.equal(parseProxyUrl('socks5://127.0.0.1:41000'), socksEntry);

    // 写入第 257 个条目：应驱逐 41001，而不是被刷新过的 SOCKS5
    const extraHttp = parseProxyUrl('http://127.0.0.1:41256');
    assert.ok(extraHttp);
    assert.equal(httpDestroy.mock.callCount(), 1);
    assert.equal(httpsDestroy.mock.callCount(), 1);
    assert.equal(socksDestroy.mock.callCount(), 0);
    assert.equal(parseProxyUrl('socks5://127.0.0.1:41000'), socksEntry);
    assert.notEqual(parseProxyUrl('http://127.0.0.1:41001'), oldestHttp);

    // 继续插入 255 个不同代理，把 SOCKS5 挤出 LRU，验证其底层同一 socksAgent 只 destroy 一次
    for (let i = 300; i < 556; i++) {
        assert.ok(parseProxyUrl(`http://127.0.0.1:${41000 + i}`));
    }
    assert.equal(socksDestroy.mock.callCount(), 1, 'SocksProxyAgent shared by http/https must be destroyed only once');
});

test('withFileLock cleans up Map entries after tail settles and revokes holderId on timeout', async (t) => {
    const lockKey = path.join(os.tmpdir(), `p1-lock-${randomUUID()}`);
    const deletedMaps = new Set();
    let lockMapDeleteCount = 0;

    const origDelete = Map.prototype.delete;
    Map.prototype.delete = function patchedDelete(key) {
        if (key === lockKey) {
            deletedMaps.add(this);
            lockMapDeleteCount += 1;
        }
        return origDelete.call(this, key);
    };

    t.after(() => {
        t.mock.timers.reset();
        Map.prototype.delete = origDelete;
    });

    const gate1 = createDeferred();
    const gate2 = createDeferred();
    const p1 = withFileLock(lockKey, async (check) => {
        check();
        await gate1.promise;
        return 'first';
    });
    const p2 = withFileLock(lockKey, async (check) => {
        await gate2.promise;
        check();
        return 'second';
    });

    gate1.resolve();
    assert.equal(await p1, 'first');
    await new Promise((resolve) => setImmediate(resolve));

    // p2 仍在持锁，locks 链尚未结束，不得提前从 locks 删除 lockKey
    // （此时 releaseHolder 已删除 holder1 一次，但 locks 尚未 delete）
    assert.equal(deletedMaps.size, 1, 'locks map must keep entry while queued p2 is active');

    gate2.resolve();
    assert.equal(await p2, 'second');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(deletedMaps.size, 2, 'both locks and currentHolders must delete lockKey once tail settles');
    assert.ok(lockMapDeleteCount >= 2);

    // 验证超时后即便没有后续排队者，currentHolders 也会清理、checkValidity 必定抛出
    const timeoutKey = path.join(os.tmpdir(), `p1-timeout-lock-${randomUUID()}`);
    let savedCheck = null;

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const hanging = withFileLock(timeoutKey, (check) => {
        savedCheck = check;
        return new Promise(() => {});
    });

    // 等 currentLock.then 执行并注册 withTimeout 的 30000ms 定时器
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(savedCheck);
    savedCheck();

    t.mock.timers.tick(30000);
    await assert.rejects(hanging, /Operation timeout after 30000ms/);
    assert.throws(() => savedCheck(), /revoked due to timeout/);

    t.mock.timers.reset();
    assert.equal(await withFileLock(timeoutKey, async () => 'ok'), 'ok');
});

test('atomicWriteFileSync closes fd === 0 on write failure', () => {
    const script = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import { mock } from 'node:test';

        const closeCalls = [];
        const unlinkCalls = [];
        const mockedExports = {
            ...fs,
            openSync: () => 0,
            writeFileSync: () => { throw new Error('simulated disk full'); },
            fsyncSync: () => {},
            closeSync: (fd) => { closeCalls.push(fd); },
            renameSync: () => {},
            unlinkSync: (p) => { unlinkCalls.push(p); },
            promises: fs.promises,
        };
        mock.module('fs', { exports: { ...mockedExports, default: mockedExports } });

        const { atomicWriteFileSync } = await import('./src/utils/file-lock.ts');
        assert.throws(
            () => atomicWriteFileSync('/tmp/p1-fd0-target.json', '{"a":1}', 'utf-8'),
            /simulated disk full/
        );
        assert.deepEqual(closeCalls, [0]);
        assert.equal(unlinkCalls.length, 1);
    `;
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', script], {
        cwd: process.cwd(),
        stdio: 'pipe',
    });
});

test('Logger recovers logStream if renameSync throws, resets counters in clearTodayLog(), and skips vanished files in cleanupOldLogs()', async (t) => {
    // 1. 通过 mock.module('fs') 在子进程中真实拦截 import * as fs，验证 renameSync 抛错后流仍被恢复且可继续落盘
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-logger-rotate-'));
    t.after(() => {
        fs.rmSync(dir1, { recursive: true, force: true });
    });

    const rotateScript = `
        import assert from 'node:assert/strict';
        import fs from 'node:fs';
        import path from 'node:path';
        import { mock } from 'node:test';

        let renameCalls = 0;
        const mockedFs = {
            ...fs,
            renameSync: () => {
                renameCalls += 1;
                throw new Error('EBUSY simulated');
            },
        };
        mock.module('fs', { exports: { ...mockedFs, default: mockedFs } });

        const { Logger } = await import('./src/utils/logger.ts');
        const logger1 = new Logger();
        logger1.initialize({
            outputMode: 'file',
            logDir: ${JSON.stringify(dir1)},
            maxFileSize: 40,
            maxFiles: 2,
            includeTimestamp: false,
            enableColors: false,
        });

        logger1.info('12345678901234567890123456789012345678901234567890');
        await new Promise((resolve) => setTimeout(resolve, 40));

        logger1.lastRotateCheck = 0;
        logger1.checkAndRotateLogFile();
        assert.equal(renameCalls, 1, 'renameSync must actually be invoked and fail');
        assert.ok(logger1.logStream && !logger1.logStream.destroyed && !logger1.logStream.writableEnded);

        logger1.lastRotateCheck = Date.now();
        logger1.info('line-after-failed-rotation');
        await new Promise((resolve) => logger1.logStream.end(resolve));
        logger1.close();

        const content = fs.readFileSync(logger1.currentLogFile, 'utf-8');
        assert.match(content, /line-after-failed-rotation/);
    `;
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', rotateScript], {
        cwd: process.cwd(),
        stdio: 'pipe',
    });

    // 2. clearTodayLog 必须重置 bytesAtStreamOpen 与 writtenBytes，避免后续首行误触轮转检查
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-logger-clear-'));
    const logger2 = new Logger();
    t.after(async () => {
        await logger2.close();
        fs.rmSync(dir2, { recursive: true, force: true });
    });

    logger2.initialize({
        outputMode: 'file',
        logDir: dir2,
        maxFileSize: 100,
        maxFiles: 2,
        includeTimestamp: false,
        enableColors: false,
    });
    logger2.info('123456789012345678901234567890123456789012345678901234567890');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(logger2.writtenBytes > 50);

    assert.equal(logger2.clearTodayLog(), true);
    assert.equal(logger2.bytesAtStreamOpen, 0);
    assert.equal(logger2.writtenBytes, 0);
    // 外部追加 90 字节后若未重置 counters，(50+ + 11) >= (100 - 50) 会立刻 statSync 并轮转；
    // 重置为 0 后 writtenBytes=11 < 50，在 lastRotateCheck 节流窗口内不会误判接近阈值
    fs.appendFileSync(logger2.currentLogFile, 'x'.repeat(95));
    logger2.lastRotateCheck = Date.now();
    logger2.info('tiny');
    await new Promise((resolve) => setTimeout(resolve, 40));
    const filesInDir2 = fs.readdirSync(dir2).filter((f) => f.startsWith('app-') && f.endsWith('.log'));
    assert.equal(filesInDir2.length, 1, 'clearTodayLog must reset byte counters so fast-path stays under threshold');

    // 3. cleanupOldLogs 中单个文件在 statSync 时失效（悬空软链模拟 ENOENT），不得中断其余旧日志清理
    const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-logger-cleanup-'));
    const logger3 = new Logger();
    t.after(async () => {
        await logger3.close();
        fs.rmSync(dir3, { recursive: true, force: true });
    });
    logger3.initialize({
        outputMode: 'file',
        logDir: dir3,
        maxFileSize: 1024 * 1024,
        maxFiles: 2,
        includeTimestamp: false,
        enableColors: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const oldFile1 = path.join(dir3, 'app-2020-01-01.log');
    const oldFile2 = path.join(dir3, 'app-2020-01-02.log');
    const vanishedFile = path.join(dir3, 'app-2020-01-03.log');
    const newerFile = path.join(dir3, 'app-2020-01-04.log');
    fs.writeFileSync(oldFile1, '1');
    fs.writeFileSync(oldFile2, '2');
    fs.symlinkSync(path.join(dir3, 'does-not-exist.target'), vanishedFile);
    fs.writeFileSync(newerFile, '4');

    fs.utimesSync(oldFile1, new Date(1000), new Date(1000));
    fs.utimesSync(oldFile2, new Date(2000), new Date(2000));
    fs.utimesSync(newerFile, new Date(4000), new Date(4000));

    logger3.cleanupOldLogs();

    // maxFiles=2，todayLogFile + newerFile 保留，最旧的 oldFile1 和 oldFile2 应被删除，vanishedFile 被跳过
    assert.equal(fs.existsSync(oldFile1), false, 'oldest log should be deleted despite vanished sibling');
    assert.equal(fs.existsSync(oldFile2), false, 'second oldest log should be deleted despite vanished sibling');
    assert.equal(fs.existsSync(newerFile), true);
    assert.equal(fs.existsSync(logger3.currentLogFile), true);
});
