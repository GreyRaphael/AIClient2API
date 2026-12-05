import http from 'http';
import logger from '../utils/logger.ts';
import fs from 'fs';
import path from 'path';
import crypto, { randomUUID } from 'crypto';
import open from '../utils/open-browser.ts';
import { broadcastEvent } from '../ui-modules/event-broadcast.ts';
import { autoLinkProviderConfigs } from '../services/provider-config-linker.ts';
import { getProviderPoolManager } from '../providers/pool-context.ts';
import { CONFIG } from '../core/config-manager.ts';
import { getZedVersionFromSystem, exchangeZedToken } from '../providers/zed/zed-core.ts';
import { withFileLock, atomicWriteFile } from '../utils/file-lock.ts';
import { getErrorMessage } from '../utils/error.ts';
import { sanitizeCredentialFilenamePart } from './oauth-shared.ts';
import type { DynamicPayload } from '../../types/dynamic-payload.js';

const ZED_OAUTH_CONFIG = {
    authBaseUrl: 'https://zed.dev/native_app_signin',
    successRedirectUrl: 'https://zed.dev/native_app_signin_succeeded',
    tokenExchangeUrl: 'https://cloud.zed.dev/client/llm_tokens',
    defaultPort: 56122,
    logPrefix: '[Zed Auth]'
};

interface ZedCallbackResult {
    success: true;
    userId: string;
    email: string | null;
    credPath: string;
}

interface ZedSession {
    server: http.Server;
    port: number;
    privateKey: string;
    systemId: string;
    version: string;
    email: string | null;
    callbackResolve: ((result: ZedCallbackResult) => void) | null;
    callbackReject: ((reason?: unknown) => void) | null;
    timeoutTimer: NodeJS.Timeout;
}
// 存储当前正在进行的会话信息
const activeSessions = new Map<string, ZedSession>();

function sanitizeFilenamePart(value: unknown): string {
    // 唯一实现在 oauth-shared
    return sanitizeCredentialFilenamePart(value);
}

/**
 * 针对 Zed 执行 OAuth 登录
 * 1. 本地生成 RSA-2048 密钥对
 * 2. 启动本地临时 HTTP 监听服务
 * 3. 构造 native_app_signin URL 并打开浏览器
 * 4. 接收回调，使用 RSA-OAEP SHA-256 解密 access_token
 * 5. 请求 cloud.zed.dev/client/llm_tokens 换取初始 JWT 验证可用性
 * 6. 保存至 configs/zed/ 并自动注入 ProviderPool
 *
 * @param {Object} currentConfig 
 * @param {Object} options 
 * @returns {Promise<{ authUrl: string, authInfo: Object, waitForCallback: Function }>}
 */

export async function handleZedOAuth(currentConfig: DynamicPayload = CONFIG, options: DynamicPayload = {}): Promise<DynamicPayload> {
    const email = options.email || null;
    const sessionId = randomUUID();
    const systemId = options.systemId || randomUUID();
    const version = getZedVersionFromSystem();

    logger.info(`${ZED_OAUTH_CONFIG.logPrefix} Starting Zed OAuth for account: ${email || 'default'}`);

    // 1. 生成 RSA 2048 密钥对
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: {
            type: 'pkcs1',
            format: 'der'
        },
        privateKeyEncoding: {
            type: 'pkcs1',
            format: 'pem'
        }
    });

    const pubB64 = publicKey.toString('base64url');

    let callbackResolve: ((result: ZedCallbackResult) => void) | null = null;
    let callbackReject: ((reason?: unknown) => void) | null = null;
    const callbackPromise = new Promise<ZedCallbackResult>((resolve, reject) => {
        callbackResolve = resolve;
        callbackReject = reject;
    });
    // UI 只触发 handleZedOAuth 而不一定等待 waitForCallback()，提前兜底防止超时拒登引发 UnhandledRejection
    callbackPromise.catch(() => {});

    // 2. 创建本地临时回调服务
    const server = http.createServer(async (req, res) => {
        try {
            const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
            const userId = reqUrl.searchParams.get('user_id');
            const encAccessToken = reqUrl.searchParams.get('access_token');

            if (!userId || !encAccessToken) {
                res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('Missing user_id or access_token in callback.');
                return;
            }

            logger.info(`${ZED_OAUTH_CONFIG.logPrefix} Received callback for user_id: ${userId}`);

            // 3. 解密 access_token (RSA-OAEP with SHA-256)
            const plainText = crypto.privateDecrypt({
                key: privateKey,
                padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
                oaepHash: 'sha256'
            }, Buffer.from(encAccessToken, 'base64url')).toString('utf8');

            logger.info(`${ZED_OAUTH_CONFIG.logPrefix} Successfully decrypted token with RSA private key`);

            // 回调响应浏览器重定向至官方成功页面
            res.writeHead(302, { Location: ZED_OAUTH_CONFIG.successRedirectUrl });
            res.end();

            // 4. 换取并检验 JWT Token
            const tokenExchangeResult = await exchangeZedToken({
                userId,
                accessToken: plainText,
                systemId,
                config: currentConfig
            });

            // 5. 保存凭据并自动关联
            const credPath = await saveZedCredentials({
                email,
                userId,
                plainTextToken: plainText,
                systemId,
                version,
                organizationId: tokenExchangeResult.organizationId,
                jwtToken: tokenExchangeResult.token,
                expiresAt: tokenExchangeResult.expiresAt,
                currentConfig
            });

            // 清理并关闭回调服务器
            cleanupSession(sessionId);

            if (callbackResolve) {
                callbackResolve({
                    success: true,
                    userId,
                    email,
                    credPath
                });
            }
        } catch (err) {
            logger.error(`${ZED_OAUTH_CONFIG.logPrefix} Callback handling error: ${getErrorMessage(err)}`);
            try {
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(`Authentication failed: ${getErrorMessage(err)}`);
            } catch (_) {}
            cleanupSession(sessionId);
            if (callbackReject) {
                callbackReject(err);
            }
        }
    });

    const targetPort = options.port || ZED_OAUTH_CONFIG.defaultPort;
    const targetHost = options.host || '127.0.0.1';

    await new Promise<void>((resolve, reject) => {
        server.listen(targetPort, targetHost, () => {
            resolve();
        });
        server.on('error', (err: NodeJS.ErrnoException) => {
            if (err.code === 'EADDRINUSE' && !options.port) {
                logger.warn(`${ZED_OAUTH_CONFIG.logPrefix} Port ${targetPort} is in use, falling back to random available port`);
                server.listen(0, targetHost, () => {
                    resolve();
                });
            } else {
                reject(err);
            }
        });
    });

    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : targetPort;
    const authUrl = `${ZED_OAUTH_CONFIG.authBaseUrl}?native_app_port=${port}&native_app_public_key=${encodeURIComponent(pubB64)}`;

    // 存储当前 session 信息，方便手动回调处理
    activeSessions.set(sessionId, {
        server,
        port,
        privateKey,
        systemId,
        version,
        email,
        callbackResolve,
        callbackReject,
        timeoutTimer: setTimeout(() => {
            cleanupSession(sessionId);
            if (callbackReject) {
                callbackReject(new Error('Zed OAuth authorization timeout (5 minutes)'));
            }
        }, 5 * 60 * 1000).unref()
    });

    logger.info(`${ZED_OAUTH_CONFIG.logPrefix} Callback server listening on port ${port}`);
    logger.info(`${ZED_OAUTH_CONFIG.logPrefix} Auth URL: ${authUrl}`);

    // 尝试打开浏览器
    if (options.openBrowser !== false) {
        try {
            await open(authUrl);
            logger.info(`${ZED_OAUTH_CONFIG.logPrefix} Opened browser for authentication`);
        } catch (e) {
            logger.warn(`${ZED_OAUTH_CONFIG.logPrefix} Could not open browser automatically: ${getErrorMessage(e)}`);
        }
    }

    return {
        authUrl,
        authInfo: {
            provider: 'zed',
            port,
            callbackPort: port,
            sessionId,
            email,
            systemId
        },
        waitForCallback: () => callbackPromise
    };
}

/**
 * 手动处理 Zed 回调（用于无头服务器模式或 UI 手动粘贴回调 URL / 参数）
 */
export async function handleZedOAuthCallback(rawInput: string | Record<string, unknown>, sessionId: string | null = null, currentConfig = CONFIG) {
    let session: ZedSession | null = null;
    let targetSessionId = sessionId;

    if (sessionId && activeSessions.has(sessionId)) {
        session = activeSessions.get(sessionId) ?? null;
    } else {
        // 如果未指定 sessionId，寻找第一个 active session
        for (const [id, s] of activeSessions.entries()) {
            targetSessionId = id;
            session = s;
            break;
        }
    }

    if (!session) {
        throw new Error('No active Zed OAuth session found. Please initiate authentication again.');
    }

    let userId: string | null = null;
    let encAccessToken: string | null = null;

    if (typeof rawInput === 'string') {
        let input = rawInput.trim();
        if (input.includes('?')) {
            input = input.slice(input.indexOf('?'));
        } else if (!input.startsWith('?')) {
            input = '?' + input;
        }
        const params = new URLSearchParams(input);
        userId = params.get('user_id');
        encAccessToken = params.get('access_token');
    } else if (typeof rawInput === 'object' && rawInput !== null) {
        const userIdValue = rawInput.user_id ?? rawInput.userId;
        if (typeof userIdValue === 'string') userId = userIdValue;
        const tokenValue = rawInput.access_token ?? rawInput.accessToken;
        if (typeof tokenValue === 'string') encAccessToken = tokenValue;
    }

    if (!userId || !encAccessToken) {
        throw new Error('Missing user_id or access_token from input');
    }

    // 解密
    const plainText = crypto.privateDecrypt({
        key: session.privateKey,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256'
    }, Buffer.from(encAccessToken, 'base64url')).toString('utf8');

    // 换取初始 JWT
    const tokenExchangeResult = await exchangeZedToken({
        userId,
        accessToken: plainText,
        systemId: session.systemId,
        config: currentConfig
    });

    // 保存
    const credPath = await saveZedCredentials({
        email: session.email,
        userId,
        plainTextToken: plainText,
        systemId: session.systemId,
        version: session.version,
        organizationId: tokenExchangeResult.organizationId,
        jwtToken: tokenExchangeResult.token,
        expiresAt: tokenExchangeResult.expiresAt,
        currentConfig
    });

    const result: ZedCallbackResult = {
        success: true,
        userId,
        email: session.email,
        credPath
    };

    cleanupSession(targetSessionId);
    session.callbackResolve?.(result);

    return result;
}

/**
 * 持久化保存 Zed 凭证到 configs/zed/
 */
async function saveZedCredentials({
    email,
    userId,
    plainTextToken,
    systemId,
    version,
    organizationId,
    jwtToken,
    expiresAt,
    currentConfig
}: DynamicPayload): Promise<string> {
    const zedConfigsDir = path.join(process.cwd(), 'configs', 'zed');
    if (!fs.existsSync(zedConfigsDir)) {
        fs.mkdirSync(zedConfigsDir, { recursive: true });
    }

    const timestamp = Date.now();
    const sanitizedEmail = sanitizeFilenamePart(email || (userId ? `user_${userId}` : 'default'));
    const filename = `${timestamp}_zed-${sanitizedEmail}_oauth_creds.json`;
    const credPath = path.join(zedConfigsDir, filename);

    const credsData = {
        provider: 'zed',
        email: email || '',
        user_id: userId,
        access_token: plainTextToken,
        system_id: systemId,
        organization_id: organizationId,
        version: version,
        jwt_token: jwtToken,
        expires_at: expiresAt,
        created_at: timestamp,
        updated_at: timestamp
    };

    await withFileLock(credPath, async () => {
        await atomicWriteFile(credPath, JSON.stringify(credsData, null, 2), 'utf8');
    });

    logger.info(`${ZED_OAUTH_CONFIG.logPrefix} Credential successfully written to: ${credPath}`);

    // 自动更新并关联到 provider_pools.json
    try {
        const relPath = `./configs/zed/${filename}`;
        await autoLinkProviderConfigs(currentConfig, {
            onlyCurrentCred: true,
            credPath: relPath
        });

        // 查找或更新 customName 并同步号池状态
        if (currentConfig.providerPools && Array.isArray(currentConfig.providerPools['zed'])) {
            const node = currentConfig.providerPools['zed'].find(p => p.ZED_OAUTH_CREDS_FILE_PATH === relPath);
            if (node) {
                node.customName = `Zed (${email || userId})`;
                const poolsFile = currentConfig.PROVIDER_POOLS_FILE_PATH || 'configs/provider_pools.json';
                await withFileLock(poolsFile, async () => {
                    await atomicWriteFile(poolsFile, JSON.stringify(currentConfig.providerPools, null, 2), 'utf8');
                });

                const ppm = getProviderPoolManager();
                if (ppm) {
                    ppm.providerPools = currentConfig.providerPools;
                    ppm.initializeProviderStatus();
                }
            }
        }

        logger.info(`${ZED_OAUTH_CONFIG.logPrefix} Successfully auto-linked Zed node into provider pools`);
    } catch (e) {
        logger.warn(`${ZED_OAUTH_CONFIG.logPrefix} autoLinkProviderConfigs warning: ${getErrorMessage(e)}`);
    }

    // 广播事件通知前端 UI 刷新
    try {
        broadcastEvent('oauth_success', {
            provider: 'zed',
            email: email || userId,
            credPath: `./configs/zed/${filename}`
        });
    } catch (_) {}

    return credPath;
}

function cleanupSession(sessionId: string | null | undefined): void {
    if (!sessionId) {
        return;
    }

    const session = activeSessions.get(sessionId);
    if (session) {
        try {
            clearTimeout(session.timeoutTimer);
            session.server.close();
        } catch (_) {}
        activeSessions.delete(sessionId);
    }
}
