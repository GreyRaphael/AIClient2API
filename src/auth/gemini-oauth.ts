import { OAuth2Client } from 'google-auth-library';
import logger from '../utils/logger.ts';
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { broadcastEvent } from '../ui-modules/event-broadcast.ts';
import { autoLinkProviderConfigs } from '../services/provider-config-linker.ts';
import {
    generateOAuthResponsePage,
    closeActiveServer as closeSharedActiveServer,
    decodeJwtPayload,
    sanitizeCredentialFilenamePart
} from './oauth-shared.ts';
import type { ActiveServerInfo } from './oauth-shared.ts';
import { CONFIG } from '../core/config-manager.ts';
import { getGoogleAuthProxyConfig } from '../utils/proxy-utils.ts';
import { getErrorMessage } from '../utils/error.ts';

/**
 * OAuth 提供商配置
 */
const OAUTH_PROVIDERS = {
    'gemini-antigravity': {
        clientId: '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
        clientSecret: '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',
        port: 8086,
        credentialsDir: '.antigravity',
        credentialsFile: 'oauth_creds.json',
        scope: ['https://www.googleapis.com/auth/cloud-platform', 'https://www.googleapis.com/auth/userinfo.email'],
        logPrefix: '[Antigravity Auth]'
    }
};

interface OAuthProviderConfig {
    clientId: string;
    clientSecret: string;
    port: number;
    credentialsDir: string;
    credentialsFile: string;
    scope: string[];
    logPrefix: string;
}

interface OAuthOptions {
    port?: number | string;
    saveToConfigs?: boolean;
    providerDir?: string;
    [key: string]: unknown;
}

interface ImportProgressCurrent {
    index: number;
    success: boolean;
    error?: string;
    existingPath?: string;
    path?: string;
}

interface GeminiToken {
    access_token?: string;
    refresh_token?: string;
    [key: string]: unknown;
}

interface ImportProgressData {
    index: number;
    total: number;
    current: ImportProgressCurrent | null;
    successCount: number;
    failedCount: number;
}
/**
 * 活动的服务器实例管理
 */
const activeServers = new Map<string, ActiveServerInfo>();

export function getActiveGeminiOAuthPorts(): number[] {
    return Array.from(activeServers.values(), (info) => info.port);
}

function generateResponsePage(isSuccess: boolean, message: string, provider: string | null = null): string {
    return generateOAuthResponsePage(isSuccess, message, { provider, notifyOpener: true });
}

function closeActiveServer(provider: string, port: number | null = null): Promise<void> {
    return closeSharedActiveServer(provider, port, activeServers, '[OAuth]');
}

/**
 * 创建 OAuth 回调服务器
 * @param {Object} config - OAuth 提供商配置
 * @param {string} redirectUri - 重定向 URI
 * @param {OAuth2Client} authClient - OAuth2 客户端
 * @param {string} credPath - 凭据保存路径
 * @param {string} provider - 提供商标识
 * @returns {Promise<http.Server>} HTTP 服务器实例
 */
async function createOAuthCallbackServer(
    config: OAuthProviderConfig,
    redirectUri: string,
    authClient: OAuth2Client,
    credPath: string,
    provider: string,
    options: OAuthOptions = {}
): Promise<http.Server> {
    const port = parseInt(String(options.port)) || config.port;
    // 先关闭该提供商之前可能运行的所有服务器，或该端口上的旧服务器
    await closeActiveServer(provider, port);
    
    return new Promise((resolve, reject) => {
        let pollCount = 0;
        const maxPollCount = 100; // 约 5 分钟 (100 * 3s = 300s)
        const pollInterval = 3000;
        let pollTimer: NodeJS.Timeout | null = null;

        const clearPollTimer = () => {
            if (pollTimer) {
                clearInterval(pollTimer);
                pollTimer = null;
            }
        };

        const server = http.createServer(async (req, res) => {
            try {
                const url = new URL(req.url || '/', redirectUri);
                const code = url.searchParams.get('code');
                const errorParam = url.searchParams.get('error');
                
                if (code) {
                    clearPollTimer();
                    logger.info(`${config.logPrefix} 收到来自 Google 的成功回调: ${req.url}`);
                    
                    try {
                        const { tokens } = await authClient.getToken(code);
                        let finalCredPath = credPath;

                        // 从 id_token 或 tokenInfo 中提取账号邮箱
                        let accountEmail: string | null = null;
                        if (typeof tokens.id_token === 'string' && tokens.id_token) {
                            const payload = decodeJwtPayload(tokens.id_token);
                            if (payload && typeof payload.email === 'string' && payload.email) {
                                accountEmail = payload.email.trim();
                            }
                        }
                        if (!accountEmail && tokens.access_token) {
                            try {
                                const tokenInfo = await authClient.getTokenInfo(tokens.access_token);
                                if (tokenInfo && typeof tokenInfo.email === 'string' && tokenInfo.email) {
                                    accountEmail = tokenInfo.email.trim();
                                }
                            } catch (_) {
                                // 忽略 tokenInfo 失败
                            }
                        }

                        // 如果指定了保存到 configs 目录
                        if (options.saveToConfigs) {
                            const providerDir = typeof options.providerDir === 'string' ? options.providerDir : '';
                            const targetDir = path.join(process.cwd(), 'configs', providerDir);
                            await fs.promises.mkdir(targetDir, { recursive: true });
                            const timestamp = Date.now();
                            const safeEmail = accountEmail ? sanitizeCredentialFilenamePart(accountEmail) : '';
                            const filename = safeEmail
                                ? `${timestamp}_antigravity-${safeEmail}_oauth_creds.json`
                                : `${timestamp}_oauth_creds.json`;
                            finalCredPath = path.join(targetDir, filename);
                        }

                        await fs.promises.mkdir(path.dirname(finalCredPath), { recursive: true });
                        await fs.promises.writeFile(finalCredPath, JSON.stringify(tokens, null, 2));
                        logger.info(`${config.logPrefix} 新令牌已接收并保存到文件: ${finalCredPath}`);
                        
                        const relativePath = path.relative(process.cwd(), finalCredPath);

                        // 广播授权成功事件
                        broadcastEvent('oauth_success', {
                            provider: provider,
                            credPath: finalCredPath,
                            relativePath: relativePath,
                            email: accountEmail,
                            accountEmail: accountEmail,
                            timestamp: new Date().toISOString()
                        });
                        
                        // 自动关联新生成的凭据到 Pools
                        await autoLinkProviderConfigs(CONFIG, {
                            onlyCurrentCred: true,
                            credPath: relativePath,
                            customName: accountEmail || undefined
                        });
                        
                        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                        res.end(generateResponsePage(true, '您可以关闭此页面', provider));
                    } catch (tokenError) {
                        logger.error(`${config.logPrefix} 获取令牌失败:`, tokenError);
                        
                        // 广播授权失败事件
                        broadcastEvent('oauth_error', {
                            provider: provider,
                            error: getErrorMessage(tokenError),
                            timestamp: new Date().toISOString()
                        });
                        
                        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
                        res.end(generateResponsePage(false, `获取令牌失败: ${getErrorMessage(tokenError)}`, provider));
                    } finally {
                        server.close(() => {
                            activeServers.delete(provider);
                        });
                    }
                } else if (errorParam) {
                    clearPollTimer();
                    const errorMessage = `授权失败。Google 返回错误: ${errorParam}`;
                    logger.error(`${config.logPrefix}`, errorMessage);
                    
                    // 广播授权失败事件
                    broadcastEvent('oauth_error', {
                        provider: provider,
                        error: errorMessage,
                        timestamp: new Date().toISOString()
                    });
                    
                    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(generateResponsePage(false, errorMessage, provider));
                    server.close(() => {
                        activeServers.delete(provider);
                    });
                } else {
                    logger.info(`${config.logPrefix} 忽略无关请求: ${req.url}`);
                    res.writeHead(204);
                    res.end();
                }
            } catch (error) {
                clearPollTimer();
                logger.error(`${config.logPrefix} 处理回调时出错:`, error);
                res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(generateResponsePage(false, `服务器错误: ${getErrorMessage(error)}`, provider));
                
                if (server.listening) {
                    server.close(() => {
                        activeServers.delete(provider);
                    });
                }
            }
        });
        
        server.on('error', (err: NodeJS.ErrnoException) => {
            clearPollTimer();
            if (err.code === 'EADDRINUSE') {
                logger.error(`${config.logPrefix} 端口 ${port} 已被占用`);
                reject(new Error(`端口 ${port} 已被占用`));
            } else {
                logger.error(`${config.logPrefix} 服务器错误:`, err);
                reject(err);
            }
        });
        
        const host = '0.0.0.0';
        server.listen(port, host, () => {
            logger.info(`${config.logPrefix} OAuth 回调服务器已启动于 ${host}:${port}`);
            
            // 启动轮询日志
            pollTimer = setInterval(() => {
                pollCount++;
                if (pollCount <= maxPollCount) {
                    logger.info(`${config.logPrefix} Waiting for callback... (${pollCount}/${maxPollCount})`);
                } else {
                    clearPollTimer();
                    logger.warn(`${config.logPrefix} Polling timeout, closing server...`);
                    if (server.listening) {
                        server.close(() => {
                            activeServers.delete(provider);
                        });
                    }
                }
            }, pollInterval);

            activeServers.set(provider, { server, port, pollTimer });
            resolve(server);
        });
    });
}

/**
 * 处理 Google OAuth 授权（通用函数）
 * @param {string} providerKey - 提供商键名
 * @param {Object} currentConfig - 当前配置对象
 * @param {Object} options - 额外选项
 * @returns {Promise<Object>} 返回授权URL和相关信息
 */
async function handleGoogleOAuth(
    providerKey: string,
    currentConfig: Record<string, unknown>,
    options: OAuthOptions = {}
) {
    const config = (OAUTH_PROVIDERS as Record<string, OAuthProviderConfig>)[providerKey];
    if (!config) {
        throw new Error(`未知的提供商: ${providerKey}`);
    }

    const port = parseInt(String(options.port)) || config.port;
    const host = 'localhost';
    const redirectUri = `http://${host}:${port}`;

    // 获取代理配置
    const proxyConfig = getGoogleAuthProxyConfig(currentConfig, providerKey);

    // 构建 OAuth2Client 选项
    const oauth2Options = {
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        ...(proxyConfig ? { transporterOptions: proxyConfig } : {})
    };

    if (proxyConfig) {
        logger.info(`${config.logPrefix} Using proxy for OAuth token exchange`);
    }

    const authClient = new OAuth2Client(oauth2Options);
    (authClient as unknown as { redirectUri: string }).redirectUri = redirectUri;

    const authUrl = authClient.generateAuthUrl({
        access_type: 'offline',
        prompt: 'select_account',
        scope: config.scope
    });

    // 启动回调服务器
    const credPath = path.join(os.homedir(), config.credentialsDir, config.credentialsFile);

    try {
        await createOAuthCallbackServer(config, redirectUri, authClient, credPath, providerKey, options);
    } catch (error) {
        throw new Error(`启动回调服务器失败: ${getErrorMessage(error)}`);
    }
    
    return {
        authUrl,
        authInfo: {
            provider: providerKey,
            redirectUri: redirectUri,
            port: port,
            ...options
        }
    };
}

/**
 * 处理 Gemini Antigravity OAuth 授权
 * @param {Object} currentConfig - 当前配置对象
 * @param {Object} options - 额外选项
 * @returns {Promise<Object>} 返回授权URL和相关信息
 */
export async function handleGeminiAntigravityOAuth(
    currentConfig: Record<string, unknown>,
    options: OAuthOptions = {}
) {
    return handleGoogleOAuth('gemini-antigravity', currentConfig, options);
}

/**
 * 检查 Gemini 凭据是否已存在（基于 refresh_token）
 * @param {string} providerType - 提供商类型
 * @param {string} refreshToken - 要检查的 refreshToken
 * @returns {Promise<{isDuplicate: boolean, existingPath?: string}>} 检查结果
 */
export async function checkGeminiCredentialsDuplicate(
    providerType: string,
    refreshToken: string
): Promise<{ isDuplicate: boolean; existingPath?: string }> {
    const config = (OAUTH_PROVIDERS as Record<string, OAuthProviderConfig>)[providerType];
    if (!config) return { isDuplicate: false };

    const providerDir = config.credentialsDir.replace('.', '');
    const targetDir = path.join(process.cwd(), 'configs', providerDir);
    
    try {
        if (!fs.existsSync(targetDir)) {
            return { isDuplicate: false };
        }
        
        const files = await fs.promises.readdir(targetDir);
        for (const file of files) {
            if (file.endsWith('.json')) {
                try {
                    const fullPath = path.join(targetDir, file);
                    const content = await fs.promises.readFile(fullPath, 'utf8');
                    const credentials: unknown = JSON.parse(content);

                    if (credentials !== null && typeof credentials === 'object' &&
                        (credentials as { refresh_token?: unknown }).refresh_token === refreshToken) {
                        const relativePath = path.relative(process.cwd(), fullPath);
                        return {
                            isDuplicate: true,
                            existingPath: relativePath
                        };
                    }
                } catch (e) {
                    // 忽略解析错误
                }
            }
        }
        return { isDuplicate: false };
    } catch (error) {
        logger.warn(`[Gemini Auth] Error checking duplicates for ${providerType}:`, getErrorMessage(error));
        return { isDuplicate: false };
    }
}

/**
 * 批量导入 Gemini Token 并生成凭据文件（流式版本，支持实时进度回调）
 * @param {string} providerType - 提供商类型（当前仅 'gemini-antigravity'）
 * @param {Object[]} tokens - Token 对象数组
 * @param {Function} onProgress - 进度回调函数
 * @param {boolean} skipDuplicateCheck - 是否跳过重复检查 (默认: false)
 * @returns {Promise<Object>} 批量处理结果
 */
export async function batchImportGeminiTokensStream(
    providerType: string,
    tokens: GeminiToken[],
    onProgress: ((data: ImportProgressData) => void) | null = null,
    skipDuplicateCheck = false
) {
    const config = (OAUTH_PROVIDERS as Record<string, OAuthProviderConfig>)[providerType];
    if (!config) {
        throw new Error(`未知的提供商: ${providerType}`);
    }

    const results: { total: number; success: number; failed: number; details: ImportProgressCurrent[] } = {
        total: tokens.length,
        success: 0,
        failed: 0,
        details: []
    };

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        const progressData = {
            index: i + 1,
            total: tokens.length
        };
        let current: ImportProgressCurrent;

        try {
            // 验证 token 是否包含必需字段 (通常是 access_token 和 refresh_token)
            if (!token.access_token || !token.refresh_token) {
                throw new Error('Token 缺少必需字段 (access_token 或 refresh_token)');
            }

            // 检查重复
            if (!skipDuplicateCheck) {
                const duplicateCheck = await checkGeminiCredentialsDuplicate(providerType, token.refresh_token);
                if (duplicateCheck.isDuplicate) {
                    current = {
                        index: i + 1,
                        success: false,
                        error: 'duplicate',
                        existingPath: duplicateCheck.existingPath
                    };
                    results.failed++;
                    results.details.push(current);
                    if (onProgress) {
                        onProgress({
                            ...progressData,
                            current,
                            successCount: results.success,
                            failedCount: results.failed
                        });
                    }
                    continue;
                }
            }

            // 提取账号邮箱
            let accountEmail: string | null = null;
            if (typeof token.email === 'string' && token.email) {
                accountEmail = token.email.trim();
            } else if (typeof token.id_token === 'string' && token.id_token) {
                const payload = decodeJwtPayload(token.id_token);
                if (payload && typeof payload.email === 'string' && payload.email) {
                    accountEmail = payload.email.trim();
                }
            }

            // 生成文件路径
            const timestamp = Date.now();
            const providerDir = config.credentialsDir.replace('.', ''); // 去掉开头的点
            const targetDir = path.join(process.cwd(), 'configs', providerDir);
            await fs.promises.mkdir(targetDir, { recursive: true });

            const safeEmail = accountEmail ? sanitizeCredentialFilenamePart(accountEmail) : '';
            const filename = safeEmail
                ? `${timestamp}_${i}_antigravity-${safeEmail}_oauth_creds.json`
                : `${timestamp}_${i}_oauth_creds.json`;
            const credPath = path.join(targetDir, filename);

            await fs.promises.writeFile(credPath, JSON.stringify(token, null, 2));

            const relativePath = path.relative(process.cwd(), credPath);

            logger.info(`${config.logPrefix} Token ${i + 1} 已导入并保存: ${relativePath}`);

            current = {
                index: i + 1,
                success: true,
                path: relativePath
            };
            results.success++;

            // 自动关联新生成的凭据到 Pools
            await autoLinkProviderConfigs(CONFIG, {
                onlyCurrentCred: true,
                credPath: relativePath,
                customName: accountEmail || undefined
            });

        } catch (error) {
            logger.error(`${config.logPrefix} Token ${i + 1} 导入失败:`, getErrorMessage(error));

            current = {
                index: i + 1,
                success: false,
                error: getErrorMessage(error)
            };
            results.failed++;
        }

        results.details.push(current);

        // 发送进度更新
        if (onProgress) {
            onProgress({
                ...progressData,
                current,
                successCount: results.success,
                failedCount: results.failed
            });
        }
    }
    
    // 如果有成功的，广播事件
    if (results.success > 0) {
        broadcastEvent('oauth_batch_success', {
            provider: providerType,
            count: results.success,
            timestamp: new Date().toISOString()
        });
    }
    
    return results;
}
