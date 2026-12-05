import { describe, test, beforeEach, afterEach } from 'node:test';
import { expect, jest } from './support/harness.mjs';
globalThis.__MOCK_BASE__ = import.meta.url;

import { EventEmitter } from 'node:events';

const forkedChildren = [];
let nextPid = 4000;

const mockFork = jest.fn(() => {
    const child = new EventEmitter();
    child.pid = nextPid++;
    child.connected = true;
    child.send = jest.fn();
    child.kill = jest.fn();
    forkedChildren.push(child);
    return child;
});

jest.mock('child_process', () => ({
    __esModule: true,
    default: { fork: mockFork },
    fork: mockFork
}));

const mockServers = [];
const mockCreateServer = jest.fn(() => {
    const srv = new EventEmitter();
    srv.listen = jest.fn((_port, _host, cb) => {
        cb?.();
        return srv;
    });
    srv.close = jest.fn();
    mockServers.push(srv);
    return srv;
});

jest.mock('http', () => ({
    __esModule: true,
    default: { createServer: mockCreateServer },
    createServer: mockCreateServer
}));

jest.mock('../src/utils/logger.ts', () => ({
    __esModule: true,
    default: {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {}
    }
}));

const masterCore = await import('../src/core/master-core.ts');

let exitSpy;
let signalListenersBefore = { SIGTERM: [], SIGINT: [] };

beforeEach(() => {
    forkedChildren.length = 0;
    mockServers.length = 0;
    signalListenersBefore = {
        SIGTERM: process.listeners('SIGTERM'),
        SIGINT: process.listeners('SIGINT')
    };
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined);
    jest.useFakeTimers();
});

afterEach(async () => {
    jest.clearAllTimers();
    jest.useRealTimers();
    exitSpy?.mockRestore();

    for (const sig of ['SIGTERM', 'SIGINT']) {
        for (const fn of process.listeners(sig)) {
            if (!signalListenersBefore[sig].includes(fn)) {
                process.removeListener(sig, fn);
            }
        }
    }

    // 清空残余 worker 引用，避免测试间互相污染
    const last = forkedChildren[forkedChildren.length - 1];
    if (last) {
        const p = masterCore.stopWorker(false);
        last.emit('exit', 0, null);
        await p;
    }
});

describe('P1: master-core 进程生命周期与重启竞态修复', () => {
    test('stopWorker 标记 manualStopRequested，worker 因 SIGTERM(code=null) 或 exit(1) 退出不会自动重启', async () => {
        masterCore.startWorker();
        expect(forkedChildren).toHaveLength(1);
        const child = forkedChildren[0];

        const stopPromise = masterCore.stopWorker(true);
        expect(child.send).toHaveBeenCalledWith({ type: 'shutdown' });
        expect(child.kill).toHaveBeenCalledWith('SIGTERM');

        child.emit('exit', null, 'SIGTERM');
        await stopPromise;

        // 即使推进退避时间窗口，也不应触发 scheduleRestart
        await jest.advanceTimersByTimeAsync(60_000);
        expect(forkedChildren).toHaveLength(1);
    });

    test('stopWorker 对已断开 IPC 通道的 worker 不抛 ERR_IPC_CHANNEL_CLOSED', async () => {
        masterCore.startWorker();
        const child = forkedChildren[0];
        child.connected = false;
        child.send.mockImplementation(() => {
            throw new Error('ERR_IPC_CHANNEL_CLOSED');
        });

        const stopPromise = masterCore.stopWorker(true);
        expect(child.send).not.toHaveBeenCalled();
        expect(child.kill).toHaveBeenCalledWith('SIGTERM');

        child.emit('exit', 0, null);
        await expect(stopPromise).resolves.toBeUndefined();
    });

    test('stopWorker 5s 超时 SIGKILL 后不会因 stale workerProcess 导致 restartWorker 跳过拉起，且延迟 exit 不影响新 worker', async () => {
        masterCore.startWorker();
        const oldChild = forkedChildren[0];

        const restartPromise = masterCore.restartWorker();
        // 触发 5s SIGKILL 超时 + 1s killFallbackTimer
        await jest.advanceTimersByTimeAsync(5000);
        expect(oldChild.kill).toHaveBeenCalledWith('SIGKILL');
        await jest.advanceTimersByTimeAsync(1000);

        // restartWorker 内部的 sleep(restartDelay = 1000ms)
        await jest.advanceTimersByTimeAsync(1000);
        const res = await restartPromise;

        expect(res.success).toBe(true);
        expect(forkedChildren).toHaveLength(2);
        const newChild = forkedChildren[1];

        // 旧 worker 延迟触发异常 exit：不能清掉新 worker，也不能再次调度重启
        oldChild.emit('exit', null, 'SIGKILL');
        await jest.advanceTimersByTimeAsync(60_000);
        expect(forkedChildren).toHaveLength(2);

        // 确认新 worker 状态仍为运行中（通过 /master/health 检查 workerRunning）
        const healthRes = {
            setHeader: jest.fn(),
            writeHead: jest.fn(),
            end: jest.fn()
        };
        await masterCore.handleMasterRequest({ method: 'GET', url: '/master/health', headers: {} }, healthRes);
        const body = JSON.parse(healthRes.end.mock.calls[0][0]);
        expect(body.workerRunning).toBe(true);
        expect(newChild.pid).toBeDefined();
    });

    test('scheduleRestart 定时器可被 /master/stop 取消', async () => {
        masterCore.startWorker();
        const crashedChild = forkedChildren[0];

        // 异常崩溃触发 scheduleRestart
        crashedChild.emit('exit', 1, null);
        expect(jest.getTimerCount()).toBe(1);

        // 管理员调用 /master/stop 应取消待执行的自动重启
        process.env.MASTER_SECRET = 's'.repeat(64);
        masterCore.initMasterSecret();
        try {
            const stopRes = { setHeader: jest.fn(), writeHead: jest.fn(), end: jest.fn() };
            await masterCore.handleMasterRequest(
                {
                    method: 'POST',
                    url: '/master/stop',
                    headers: { authorization: `Bearer ${'s'.repeat(64)}` }
                },
                stopRes
            );
            expect(stopRes.writeHead).toHaveBeenCalledWith(200, { 'Content-Type': 'application/json' });
        } finally {
            delete process.env.MASTER_SECRET;
        }

        await jest.advanceTimersByTimeAsync(60_000);
        expect(forkedChildren).toHaveLength(1);
    });

    test('SIGTERM 取消 pendingRestartTimer 并关闭 masterServer 与 worker', async () => {
        masterCore.setupSignalHandlers();
        const server = masterCore.createMasterServer();
        // 触发 main 中赋值的路径可通过直接测试 SIGTERM 关闭行为；补充验证 stopWorker & 定时器取消
        masterCore.startWorker();
        const child = forkedChildren[0];
        child.emit('exit', 1, null); // 生成 pendingRestartTimer
        expect(jest.getTimerCount()).toBe(1);

        masterCore.startWorker();
        const activeChild = forkedChildren[1];

        const sigtermHandlers = process.listeners('SIGTERM').filter(
            (fn) => !signalListenersBefore.SIGTERM.includes(fn)
        );
        expect(sigtermHandlers).toHaveLength(1);

        sigtermHandlers[0]();
        await jest.advanceTimersByTimeAsync(0);
        activeChild.emit('exit', 0, 'SIGTERM');
        await jest.advanceTimersByTimeAsync(0);

        expect(exitSpy).toHaveBeenCalledWith(0);
        expect(server.close).toHaveBeenCalledTimes(1);
    });
});
