import { describe, test, after } from 'node:test';
import { expect, jest } from './support/harness.mjs';
globalThis.__MOCK_BASE__ = import.meta.url;

import { EventEmitter } from 'node:events';

const capturedIntervals = [];
const mockServerClose = jest.fn((cb) => cb?.());
const mockServer = {
    maxConnections: 0,
    listen: jest.fn((_port, _host, cb) => {
        void cb?.();
        return mockServer;
    }),
    close: mockServerClose
};

const mockPoolDispose = jest.fn();
const mockPerformHealthChecks = jest.fn().mockResolvedValue(undefined);
const mockPoolManager = {
    dispose: mockPoolDispose,
    performInitialHealthChecks: jest.fn(),
    performHealthChecks: mockPerformHealthChecks
};

const mockShutdownKeyManager = jest.fn();
const mockShutdownStatsManager = jest.fn();
const mockCloseUsageCacheDb = jest.fn();
const mockSidecarStop = jest.fn().mockResolvedValue(undefined);

const mockConfig = {
    HOST: '127.0.0.1',
    SERVER_PORT: 0,
    MODEL_PROVIDER: 'openai-custom',
    DEFAULT_MODEL_PROVIDERS: ['openai-custom'],
    REQUIRED_API_KEY: 'test-key',
    PROMPT_LOG_MODE: 'none',
    UI_ENABLED: false,
    TLS_SIDECAR_ENABLED: false,
    CRON_REFRESH_TOKEN: true,
    CRON_NEAR_MINUTES: 60 * 24 * 60, // > 35791 min，用于验证 32 位上限钳位
    SCHEDULED_HEALTH_CHECK: {
        enabled: true,
        interval: 30 * 24 * 60 * 60 * 1000, // > 2^31 - 1
        startupRun: true
    }
};

const sigtermBefore = process.listeners('SIGTERM');
const sigintBefore = process.listeners('SIGINT');
const uncaughtBefore = process.listeners('uncaughtException');
const unhandledBefore = process.listeners('unhandledRejection');
const messageBefore = process.listeners('message');
const disconnectBefore = process.listeners('disconnect');

const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined);

const origSetInterval = globalThis.setInterval;
const setIntervalSpy = jest.spyOn(globalThis, 'setInterval').mockImplementation((fn, ms, ...args) => {
    const handle = origSetInterval(fn, ms, ...args);
    handle.unref?.();
    capturedIntervals.push({ fn, ms, handle });
    return handle;
});
const clearIntervalSpy = jest.spyOn(globalThis, 'clearInterval');

const mockCreateServer = jest.fn(() => mockServer);

jest.mock('http', () => ({
    __esModule: true,
    default: { createServer: mockCreateServer },
    createServer: mockCreateServer
}));

jest.mock('../src/converters/register-converters.ts', () => ({
    __esModule: true
}));

jest.mock('../src/core/config-manager.ts', () => ({
    __esModule: true,
    CONFIG: mockConfig,
    PROMPT_LOG_FILENAME: '',
    initializeConfig: jest.fn().mockResolvedValue(mockConfig),
    getConfigToggle: jest.fn((_k, defaultOn) => defaultOn),
    getConfigPositiveInt: jest.fn((_k, defaultVal) => defaultVal),
    normalizeConfiguredProviders: jest.fn(),
    ALL_MODEL_PROVIDERS: [],
    default: { get: (k) => mockConfig[k], getAll: () => mockConfig }
}));

jest.mock('../src/services/service-manager.ts', () => ({
    __esModule: true,
    initApiService: jest.fn().mockResolvedValue({}),
    getProviderPoolManager: jest.fn(() => mockPoolManager)
}));

jest.mock('../src/providers/pool-context.ts', () => ({
    __esModule: true,
    getProviderPoolManager: jest.fn(() => mockPoolManager),
    setProviderPoolManager: jest.fn()
}));

jest.mock('../src/services/ui-manager.ts', () => ({
    __esModule: true,
    initializeUIManagement: jest.fn()
}));

jest.mock('../src/services/api-manager.ts', () => ({
    __esModule: true,
    initializeAPIManagement: jest.fn(() => jest.fn())
}));

jest.mock('../src/handlers/request-handler.ts', () => ({
    __esModule: true,
    createRequestHandler: jest.fn(() => jest.fn())
}));

jest.mock('../src/services/api-keys/index.ts', () => ({
    __esModule: true,
    shutdownKeyManager: mockShutdownKeyManager
}));

jest.mock('../src/services/usage-stats/stats-manager.ts', () => ({
    __esModule: true,
    shutdownStatsManager: mockShutdownStatsManager
}));

jest.mock('../src/ui-modules/usage-cache.ts', () => ({
    __esModule: true,
    closeDatabase: mockCloseUsageCacheDb
}));

jest.mock('../src/utils/tls-sidecar.ts', () => ({
    __esModule: true,
    getTLSSidecar: jest.fn(() => ({
        start: jest.fn().mockResolvedValue(true),
        stop: mockSidecarStop
    }))
}));

jest.mock('../src/utils/network-diagnostics.ts', () => ({
    __esModule: true,
    startNetworkDiagnostics: jest.fn()
}));

jest.mock('../src/utils/logger.ts', () => ({
    __esModule: true,
    default: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
}));

const { HealthCheckScheduler } = await import('../src/services/health-check-scheduler.ts');
await import('../src/services/api-server-core.ts');

// 等待 startServer async 流程及 startupRun(100ms) 完成
for (let i = 0; i < 30 && mockPerformHealthChecks.mock.callCount === 0; i++) {
    await new Promise((r) => setTimeout(r, 25));
}

after(() => {
    HealthCheckScheduler.stopTimer();
    for (const item of capturedIntervals) {
        clearInterval(item.handle);
    }
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
    exitSpy.mockRestore();

    const restoreListeners = (event, before) => {
        for (const fn of process.listeners(event)) {
            if (!before.includes(fn)) process.removeListener(event, fn);
        }
    };
    restoreListeners('SIGTERM', sigtermBefore);
    restoreListeners('SIGINT', sigintBefore);
    restoreListeners('uncaughtException', uncaughtBefore);
    restoreListeners('unhandledRejection', unhandledBefore);
    restoreListeners('message', messageBefore);
    restoreListeners('disconnect', disconnectBefore);
});

describe('P1: api-server-core 定时器上限与 gracefulShutdown 收口', () => {
    test('CRON_NEAR_MINUTES 与 HealthCheckScheduler 超大间隔均被钳位到 2_147_483_647ms 且 startupRun 经由 scheduler', () => {
        expect(capturedIntervals.length).toBeGreaterThanOrEqual(2);
        for (const item of capturedIntervals) {
            expect(item.ms).toBe(2_147_483_647);
        }
        expect(HealthCheckScheduler.getActiveInterval()).toBe(2_147_483_647);
        expect(mockPerformHealthChecks).toHaveBeenCalledTimes(1);
    });

    test('gracefulShutdown 幂等且清理 refreshInterval/HealthCheckScheduler/poolManager/DB/sidecar', async () => {
        const sigtermHandlers = process.listeners('SIGTERM').filter((fn) => !sigtermBefore.includes(fn));
        const sigintHandlers = process.listeners('SIGINT').filter((fn) => !sigintBefore.includes(fn));
        expect(sigtermHandlers).toHaveLength(1);
        expect(sigintHandlers).toHaveLength(1);

        // 连续触发两次信号，验证 isShuttingDown 重入保护
        sigtermHandlers[0]();
        sigintHandlers[0]();
        await new Promise((r) => setTimeout(r, 30));

        expect(clearIntervalSpy).toHaveBeenCalled();
        expect(HealthCheckScheduler.getActiveInterval()).toBeUndefined();
        expect(mockPoolDispose).toHaveBeenCalledTimes(1);
        expect(mockShutdownKeyManager).toHaveBeenCalledTimes(1);
        expect(mockShutdownStatsManager).toHaveBeenCalledTimes(1);
        expect(mockCloseUsageCacheDb).toHaveBeenCalledTimes(1);
        expect(mockSidecarStop).toHaveBeenCalledTimes(1);
        expect(mockServerClose).toHaveBeenCalledTimes(1);
        expect(exitSpy).toHaveBeenCalledTimes(1);
        expect(exitSpy).toHaveBeenCalledWith(0);
    });
});
