import { describe, test, beforeEach, afterEach } from 'node:test';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, jest } from './support/harness.mjs';

const openMock = jest.fn(async () => null);
const handleGeminiAntigravityOAuthMock = jest.fn(async () => ({
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?mock=1',
    authInfo: {}
}));
const exchangeZedTokenMock = jest.fn(async () => ({
    organizationId: 'org-1',
    token: 'zed-jwt-token',
    expiresAt: new Date(Date.now() + 3600_000).toISOString()
}));
const autoLinkProviderConfigsMock = jest.fn(async () => undefined);
const axiosPostMock = jest.fn(async () => ({
    data: {
        id_token: `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({
            email: 'codex@example.com',
            sub: 'sub-1'
        })).toString('base64url')}.sig`,
        access_token: 'codex-access-token',
        refresh_token: 'codex-refresh-token',
        expires_in: 3600
    }
}));

jest.mock('../src/utils/open-browser.ts', () => ({ __esModule: true, default: openMock }));
jest.mock('../src/auth/gemini-oauth.ts', () => ({
    __esModule: true,
    handleGeminiAntigravityOAuth: handleGeminiAntigravityOAuthMock
}));
jest.mock('../src/services/provider-config-linker.ts', () => ({
    __esModule: true,
    autoLinkProviderConfigs: autoLinkProviderConfigsMock
}));
jest.mock('../src/providers/zed/zed-core.ts', () => ({
    __esModule: true,
    ZedApiService: class MockZedApiService {},
    getZedVersionFromSystem: () => '0.180.0',
    exchangeZedToken: exchangeZedTokenMock
}));
jest.mock('axios', () => {
    const instance = {
        post: axiosPostMock,
        request: jest.fn(),
        defaults: { headers: { common: {} } },
        interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } }
    };
    const mockAxios = jest.fn(() => instance);
    mockAxios.create = jest.fn(() => instance);
    mockAxios.post = axiosPostMock;
    mockAxios.isAxiosError = () => false;
    return { __esModule: true, default: mockAxios, ...mockAxios };
});

const { AntigravityApiService } = await import('../src/providers/gemini/antigravity-core.ts');
const {
    CodexApiServiceAdapter,
    serviceInstances
} = await import('../src/providers/adapter.ts');
const { refreshNodeCapability } = await import('../src/providers/model-capability.ts');
const {
    CodexAuth,
    handleCodexOAuth,
    handleCodexOAuthCallback,
    OAUTH_CALLBACK_WINDOW_MS,
    OAUTH_POLL_INTERVAL_MS
} = await import('../src/auth/codex-oauth.ts');
const {
    handleZedOAuth,
    handleZedOAuthCallback
} = await import('../src/auth/zed-oauth.ts');
const { getKeepAliveAgents } = await import('../src/utils/proxy-utils.ts');

describe('P1 AntigravityApiService fixes', () => {
    let tempDir;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-antigravity-'));
    });

    afterEach(() => {
        jest.useRealTimers();
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('reuses shared keep-alive agents across instances and omits unused proxyConfig', () => {
        const cfg = { MODEL_PROVIDER: 'gemini-antigravity', uuid: 'ag-shared' };
        const s1 = new AntigravityApiService(cfg);
        const s2 = new AntigravityApiService(cfg);
        const pooled = getKeepAliveAgents(cfg, s1.baseURLs[0]);

        expect(s1.httpAgent).toBe(pooled.httpAgent);
        expect(s1.httpsAgent).toBe(pooled.httpsAgent);
        expect(s1.httpAgent).toBe(s2.httpAgent);
        expect(s1.httpsAgent).toBe(s2.httpsAgent);
        expect('proxyConfig' in s1).toBe(false);
    });

    test('fetchAvailableModels invokes _applySidecar before authClient.request', async () => {
        const service = new AntigravityApiService({
            MODEL_PROVIDER: 'gemini-antigravity',
            USE_TLS_SIDECAR: true,
            TLS_SIDECAR_PORT: 9999
        });
        const applySpy = jest.spyOn(service, '_applySidecar');
        service.authClient.request = jest.fn(async () => ({ data: { models: {} } }));

        await service.fetchAvailableModels();

        expect(applySpy).toHaveBeenCalledTimes(1);
        expect(service.authClient.request).toHaveBeenCalled();
    });

    test('getNewToken unrefs and clears its 5m timeout timer when credentials arrive', async () => {
        jest.useFakeTimers();
        const service = new AntigravityApiService({ MODEL_PROVIDER: 'gemini-antigravity' });
        const credPath = path.join(tempDir, 'oauth_creds.json');

        const tokenPromise = service.getNewToken(credPath);
        await new Promise((r) => setImmediate(r));
        await fs.promises.writeFile(credPath, JSON.stringify({ access_token: 'tok-123' }), 'utf8');
        await jest.advanceTimersByTimeAsync(1100);

        const creds = await tokenPromise;
        expect(creds.access_token).toBe('tok-123');
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe('P1 model-capability dryRun transient adapter disposal', () => {
    test('dryRun uses createTransientServiceAdapter, skips serviceInstances, and calls dispose() in finally', async () => {
        const modelsSpy = jest.spyOn(CodexApiServiceAdapter.prototype, 'getNodeAvailableModels');
        modelsSpy.mockResolvedValueOnce(['model-a']);
        modelsSpy.mockRejectedValueOnce(new Error('probe failed'));
        const disposeSpy = jest.spyOn(CodexApiServiceAdapter.prototype, 'dispose');

        try {
            const okEntry = await refreshNodeCapability('openai-codex-oauth', { uuid: 'probe-1' }, {
                dryRun: true,
                intent: 'force',
                reason: 'ui-detect'
            });
            expect(okEntry.models).toEqual(['model-a']);
            expect(disposeSpy).toHaveBeenCalledTimes(1);
            expect(serviceInstances['openai-codex-oauthprobe-1']).toBeUndefined();

            const failEntry = await refreshNodeCapability('openai-codex-oauth', { uuid: 'probe-2' }, {
                dryRun: true,
                intent: 'force',
                reason: 'ui-detect'
            });
            expect(failEntry.lastError).toContain('probe failed');
            expect(disposeSpy).toHaveBeenCalledTimes(2);
            expect(serviceInstances['openai-codex-oauthprobe-2']).toBeUndefined();
        } finally {
            modelsSpy.mockRestore();
            disposeSpy.mockRestore();
        }
    });
});

describe('P1 codex-oauth and zed-oauth callback server lifecycle fixes', () => {
    let originalCwd;
    let tempDir;
    const spawnedServers = [];
    let origCreateServer;

    beforeEach(() => {
        originalCwd = process.cwd();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-oauth-'));
        process.chdir(tempDir);
        origCreateServer = http.createServer;
        http.createServer = (...args) => {
            const srv = origCreateServer.apply(http, args);
            const origListen = srv.listen.bind(srv);
            srv.listen = (port, ...rest) => {
                // 避免宿主机已有 1455 端口占用导致测试偶发失败，映射到内核分配的本地环回随机端口
                if (port === 1455) {
                    return origListen(0, '127.0.0.1', ...rest);
                }
                return origListen(port, ...rest);
            };
            spawnedServers.push(srv);
            return srv;
        };
    });

    afterEach(async () => {
        jest.useRealTimers();
        http.createServer = origCreateServer;
        for (const srv of spawnedServers.splice(0)) {
            if (srv.listening) {
                await new Promise((resolve) => srv.close(() => resolve()));
            }
        }
        process.chdir(originalCwd);
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('Codex callback server replies 404 on unknown routes and closes server/listeners on auth-error', async () => {
        const res = await handleCodexOAuth({});
        expect(res.success).toBe(true);
        const srv = spawnedServers.at(-1);
        expect(srv.listening).toBe(true);
        const port = srv.address().port;

        const notFoundResp = await fetch(`http://127.0.0.1:${port}/favicon.ico`);
        expect(notFoundResp.status).toBe(404);

        const badCallbackResp = await fetch(`http://127.0.0.1:${port}/auth/callback`);
        expect(badCallbackResp.status).toBe(400);

        const errResp = await fetch(`http://127.0.0.1:${port}/auth/callback?error=access_denied`);
        expect(errResp.status).toBe(400);
        await new Promise((r) => setTimeout(r, 20));

        expect(srv.listening).toBe(false);
        expect(srv.listenerCount('auth-success')).toBe(0);
        expect(srv.listenerCount('auth-error')).toBe(0);
    });

    test('Codex 10m poll timeout closes server, removes listeners, and stops pollTimer', async () => {
        jest.useFakeTimers();
        const res = await handleCodexOAuth({});
        expect(res.success).toBe(true);
        const srv = spawnedServers.at(-1);
        expect(srv.listening).toBe(true);
        expect(jest.getTimerCount()).toBe(1);

        await jest.advanceTimersByTimeAsync(OAUTH_CALLBACK_WINDOW_MS + OAUTH_POLL_INTERVAL_MS);

        expect(jest.getTimerCount()).toBe(0);
        expect(srv.listening).toBe(false);
        expect(srv.listenerCount('auth-success')).toBe(0);
        expect(srv.listenerCount('auth-error')).toBe(0);
    });

    test('handleCodexOAuthCallback clears pollTimer, removes listeners, and closes server', async () => {
        jest.useFakeTimers();
        const res = await handleCodexOAuth({});
        expect(res.success).toBe(true);
        const srv = spawnedServers.at(-1);
        const state = res.authInfo.sessionId;
        expect(jest.getTimerCount()).toBe(1);

        const cbRes = await handleCodexOAuthCallback('auth-code-1', state);
        expect(cbRes.success).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
        expect(srv.listening).toBe(false);
        expect(srv.listenerCount('auth-success')).toBe(0);
        expect(srv.listenerCount('auth-error')).toBe(0);
    });

    test('Zed OAuth binds 127.0.0.1, manual handleZedOAuthCallback resolves waitForCallback, and abandoned wait does not emit UnhandledRejection', async () => {
        const zedStart = await handleZedOAuth({}, { openBrowser: false });
        const srv1 = spawnedServers.at(-1);
        expect(srv1.address().address).toBe('127.0.0.1');

        const urlObj = new URL(zedStart.authUrl);
        const pubKeyDer = Buffer.from(urlObj.searchParams.get('native_app_public_key'), 'base64url');
        const publicKey = crypto.createPublicKey({ key: pubKeyDer, format: 'der', type: 'pkcs1' });
        const encryptedToken = crypto.publicEncrypt(
            { key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
            Buffer.from('zed-secret-token', 'utf8')
        ).toString('base64url');

        const waitPromise = zedStart.waitForCallback();
        const manualResult = await handleZedOAuthCallback(
            { user_id: 'zed-user-1', access_token: encryptedToken },
            zedStart.authInfo.sessionId,
            {}
        );
        const awaitedResult = await waitPromise;
        expect(awaitedResult).toEqual(manualResult);
        expect(srv1.listening).toBe(false);

        // Abandoned waitForCallback() timeout must not raise unhandledRejection
        const unhandled = [];
        const onUnhandled = (reason) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            jest.useFakeTimers();
            await handleZedOAuth({}, { openBrowser: false });
            await jest.advanceTimersByTimeAsync(5 * 60 * 1000 + 50);
            await new Promise((r) => setImmediate(r));
            expect(unhandled).toHaveLength(0);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });
});
