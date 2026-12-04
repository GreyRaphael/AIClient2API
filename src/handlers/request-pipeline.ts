/**
 * 请求处理管线（从 utils/common.js 迁出）
 *
 * 包含流式/非流式请求处理、模型列表处理、内容生成调度与错误响应格式化。
 * 与协议无关的重试、凭证切换、上游空响应重试等横切逻辑都集中在本模块；
 * 通用的重试/限流/错误文本等纯工具仍留在 utils/common.js。
 */

import logger from '../utils/logger.ts';
import { sleep } from '../utils/sleep.ts';
import { convertData } from '../convert/convert.ts';
import { clearCustomTools } from '../converters/custom-tool-registry.ts';
import { ProviderStrategyFactory } from '../utils/provider-strategy-factory.ts';
import { recordApiKeyStreamChunk, finalizeApiKeyUsage } from '../services/api-keys/index.ts';
import { MODEL_PROTOCOL_PREFIX, MODEL_PROVIDER } from '../utils/constants.ts';
import { getProtocolPrefix, ENDPOINT_TYPE } from '../utils/protocol.ts';
import { stripVirtualSignatures, isSignatureStrippingEnabled } from '../converters/signature-vault.ts';
import {
    getRequestBody,
    createEmptyUpstreamResponseError
} from '../utils/common.ts';
import { getCustomModelConfig } from '../providers/provider-models.ts';
import { resolveProviderCapabilityWithRefresh } from '../providers/model-capability.ts';
import { applyModelMetadata } from '../providers/model-metadata.ts';
import type { ModelMetadata } from '../providers/model-metadata.ts';
import { applyCustomModelMetadata } from '../providers/custom-model-metadata.ts';
import { resolveSessionAffinityId } from '../utils/proxy-utils.ts';
import { getProviderDefinition } from '../providers/provider-registry.ts';
import {
    extractRequestedReasoningEffort,
    isDisableEffort,
    resolveStrictEffort,
    stripRequestedReasoningEffort
} from '../providers/reasoning-effort.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { writeFrameWithBackpressure } from './pipeline/stream-writer.ts';
import {
    handleUnaryRequest,
    handleUnifiedResponse,
    logConversation,
    markCredentialFailureOnError,
    resolveEmptyUpstreamResponseRetry
} from './pipeline/unary-handler.ts';
import {
    getMonitorRequestId,
    extractResponseText,
    extractPromptText,
    TERMINAL_EMPTY_FINISH_REASONS,
    isInStreamErrorPayload,
    extractInStreamErrorMessage,
    extractTerminalFinishReason,
    resolveBridgePlan,
    nativePayloadHasMeaningfulContent,
    resolvePayloadProtocol,
    injectDownstreamProtocol,
    resetConverterStreamState
} from './pipeline/protocol-plan.ts';
import { PreContentBuffer } from './pre-content-buffer.ts';
import { startPreContentHeartbeat } from './pre-content-heartbeat.ts';
import {
    createSlotReleaser,
    createStreamAbortScope,
    createStreamRetryContext,
    writeStreamCompletion,
    type StreamTerminalState
} from './stream-lifecycle.ts';
import type { PipelineRetryContext, RequestHandlerContext } from './stream-lifecycle.ts';
import { getErrorMessage } from '../utils/error.ts';
import { recordStreamChunkUsage, finalizeRequest } from '../services/usage-stats/stats-manager.ts';
import type { DynamicPayload } from '../../types/dynamic-payload.js';

// 错误形状定义在 pipeline/error-types.ts（两侧共用，避免循环依赖）。
import type { PipelineError } from './pipeline/error-types.ts';
import {
    resolveCustomModelRouting,
    getCustomModelEntriesForProvider,
    appendCustomModelsToModelList
} from './pipeline/model-routing.ts';






/**
 * 首内容前缓冲的上限（帧数与字节数）。
 *
 * 上游（典型如 Antigravity 的思考模型）常在思考阶段后直接以空工具调用或 STOP 收尾，
 * 整条响应只有 thinking。管道据此在有效内容出现前缓冲出站帧，空转时丢弃缓冲并无损重试。
 * 可被 CONFIG 同名键覆盖，便于测试把上限调小。
 */
const PRE_CONTENT_BUFFER_MAX_FRAMES = 2000;
const PRE_CONTENT_BUFFER_MAX_BYTES = 2 * 1024 * 1024; // 2MB





interface StreamPumpProgress {
    model: string;
    fullResponseText: string;
    anyDataSent: boolean;
    hasToolCall: boolean;
    sawMeaningfulContent: boolean;
    sawStreamError: boolean;
    lastFinishReason: string;
    lastFinishMessage: string;
    readonly streamState: StreamTerminalState;
    readonly preContentBuffer: PreContentBuffer;
    readonly maxPreContentFrames: number;
    readonly maxPreContentBytes: number;
    readonly clientDisconnected: { value: boolean };
    readonly combinedSignal: AbortSignal;
}

async function flushFramesWithBackpressure(
    res: ServerResponse,
    frames: string[],
    progress: Pick<StreamPumpProgress, 'anyDataSent' | 'clientDisconnected' | 'combinedSignal'>
): Promise<void> {
    for (const frame of frames) {
        if (progress.clientDisconnected.value || res.writableEnded) break;
        const written = await writeFrameWithBackpressure(res, frame, progress.clientDisconnected, progress.combinedSignal);
        if (!written) break;
        progress.anyDataSent = true;
    }
}

function writeSseErrorAndClose(
    res: ServerResponse,
    error: PipelineError,
    fromProvider: string,
    clientDisconnected: { value: boolean }
): void {
    const errorPayload = createStreamErrorResponse(error, fromProvider);
    if (!clientDisconnected.value && !res.writableEnded) {
        try {
            res.write(errorPayload);
            res.end();
        } catch (writeErr) {
            logger.error('[Stream] Failed to write error response:', getErrorMessage(writeErr));
        }
    }
}

async function openUpstreamStream(
    service: DynamicPayload,
    requestBody: DynamicPayload,
    model: string,
    fromProvider: string,
    toProvider: string,
    combinedSignal: AbortSignal
): Promise<{
    nativeStream: AsyncIterable<DynamicPayload>;
    actualModel: string;
    needsConversion: boolean;
    nativeProtocol: string;
    addEvent: boolean;
}> {
    // 桥接计划统一决定「是否需要 Converter」以及「上游是否按下游协议直接产出」：
    // - Codex + /v1/responses：0-Hop 直通；
    // - Trae / trae-chat_v3：三端均由 TraeApiService 1-Hop 直接产出下游协议；
    // - 其余 Provider：声明协议不同就 1 跳转换。
    const bridgePlan = resolveBridgePlan(fromProvider, toProvider, model);
    const needsConversion = bridgePlan.needsConversion;
    // 上游原生协议：直通/直出时等于下游协议，否则等于 Provider 声明协议。
    // 后续所有「按 chunk 形状取值」的判定都必须用这个协议，而不是 toProvider 的声明协议。
    const nativeProtocol = bridgePlan.nativeProtocol;
    injectDownstreamProtocol(requestBody, bridgePlan);
    // Claude / Responses 下游需要 usage，但 OpenAI Chat 流式默认不返回 usage。
    // 仅在跨协议转换到 OpenAI 上游时要求 include_usage；用不可枚举属性传递，
    // 避免内部标记被 JSON 序列化发送到上游。
    if (needsConversion
        && getProtocolPrefix(toProvider, model) === MODEL_PROTOCOL_PREFIX.OPENAI
        && [MODEL_PROTOCOL_PREFIX.CLAUDE, MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES]
            .includes(getProtocolPrefix(fromProvider, model))) {
        // 只设置内部不可枚举标记；实际 stream_options 由 OpenAIApiService 注入，
        // 避免 fallback 到 Trae 等非 OpenAI Chat 实现时把该字段发送出去。
        Object.defineProperty(requestBody, '_includeUsageForConversion', {
            value: true,
            enumerable: false,
            configurable: true
        });
    }
    requestBody.model = model;
    Object.defineProperty(requestBody, '_abortSignal', {
        value: combinedSignal,
        enumerable: false,
        configurable: true,
        writable: true
    });
    const nativeStream = await service.generateContentStream(model, requestBody);
    // 如果提供者内部发生了模型回退（如 Antigravity 自动降级），同步更新本地 model 变量
    // 这确保了后续的监控钩子和统计插件记录的是实际使用的模型
    const actualModel = requestBody.model && requestBody.model !== model ? requestBody.model : model;
    const addEvent = getProtocolPrefix(fromProvider) === MODEL_PROTOCOL_PREFIX.CLAUDE
        || getProtocolPrefix(fromProvider) === MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES;
    return { nativeStream, actualModel, needsConversion, nativeProtocol, addEvent };
}

function buildOutboundFrames(
    chunk: DynamicPayload,
    needsConversion: boolean,
    addEvent: boolean,
    progress: StreamPumpProgress
): string[] {
    // [FIX] 跟踪工具调用并在结束时修正 finish_reason
    if (chunk.choices?.[0]?.delta?.tool_calls || chunk.choices?.[0]?.finish_reason === 'tool_calls') {
        progress.hasToolCall = true;
    }
    if (chunk.type === 'content_block_start' && chunk.content_block?.type === 'tool_use') {
        progress.hasToolCall = true;
    }
    if (chunk.type === 'message_delta' && (chunk.delta?.stop_reason === 'tool_use' || chunk.stop_reason === 'tool_use')) {
        progress.hasToolCall = true;
    }

    // 如果之前有工具调用，且当前 chunk 是正常结束，修正为 tool_calls / tool_use
    if (progress.hasToolCall && needsConversion) {
        if (chunk.choices?.[0]?.finish_reason === 'stop') {
            chunk.choices[0].finish_reason = 'tool_calls';
        } else if (chunk.type === 'message_delta' && chunk.delta?.stop_reason === 'end_turn') {
            chunk.delta.stop_reason = 'tool_use';
        }
    }

    // 防止重复发送结束标志
    // OpenAI: choices[].finish_reason / data.error
    // Claude: message_stop / event: error
    // OpenAI Responses: done / response.completed / response.incomplete / response.failed / error
    // Gemini: candidates[].finishReason（如 STOP / MAX_TOKENS / SAFETY 等）
    if (isInStreamErrorPayload(chunk)) {
        progress.sawStreamError = true;
        progress.sawMeaningfulContent = true;
        progress.streamState.hasMessageStop = true;
    } else if (
        chunk?.choices?.some((choice: DynamicPayload) => choice?.finish_reason) ||
        chunk?.type === 'message_stop' ||
        chunk?.type === 'done' ||
        chunk?.type === 'response.completed' ||
        chunk?.type === 'response.incomplete'
    ) {
        progress.streamState.hasMessageStop = true;
    }

    // 序列化本 chunk 的出站帧（在有效内容出现前会先进入首内容前缓冲）
    const outFrames: string[] = [];
    if (addEvent) {
        const eventType = chunk.type || (isInStreamErrorPayload(chunk) ? 'error' : '');
        if (eventType) {
            outFrames.push(`event: ${eventType}\n`);
        }
    }
    outFrames.push(`data: ${JSON.stringify(chunk)}\n\n`);

    // 首内容前缓冲：有效内容出现前不直接下发，缓存起来以便上游空转时无损重试
    if (!progress.sawMeaningfulContent) {
        const buffered = progress.preContentBuffer.push(outFrames);
        if (buffered.overflowed) {
            logger.warn(
                `[Stream] Pre-content buffer exceeded limit (${buffered.frameCount}/${progress.maxPreContentFrames} frames, ${buffered.byteLength}/${progress.maxPreContentBytes} bytes); flushing buffered frames early.`
            );
            progress.sawMeaningfulContent = true;
            return buffered.framesToWrite;
        }
        return [];
    }
    // 首个有效内容出现：先一次性冲刷此前缓存的 thinking/角色等帧
    return [...progress.preContentBuffer.flush(), ...outFrames];
}

async function pumpUpstreamStream(
    res: ServerResponse,
    nativeStream: AsyncIterable<DynamicPayload>,
    fromProvider: string,
    toProvider: string,
    CONFIG: DynamicPayload,
    streamRequestId: string,
    streamOptions: { needsConversion: boolean; nativeProtocol: string; addEvent: boolean },
    progress: StreamPumpProgress
): Promise<void> {
    const { needsConversion, nativeProtocol, addEvent } = streamOptions;
    for await (const nativeChunk of nativeStream) {
        if (progress.clientDisconnected.value) {
            logger.info('[Stream] Stopping iteration due to client disconnect');
            break;
        }

        // 首内容前缓冲：在转换/下发前先判定原生 chunk 是否携带有效内容或流内错误终态。
        // 注意：错误帧先不置 hasMessageStop；若转换器无法表达该错误（返回 null/空数组），
        // 这里会抛出 502，让统一错误响应接管，而不是静默结束或在重试成功后误跳过终止帧。
        const nativeIsError = isInStreamErrorPayload(nativeChunk);
        if (nativeIsError) {
            progress.sawStreamError = true;
            progress.sawMeaningfulContent = true;
        } else if (
            !progress.sawMeaningfulContent
            && nativePayloadHasMeaningfulContent(nativeChunk, toProvider, progress.model, nativeProtocol)
        ) {
            progress.sawMeaningfulContent = true;
        }
        // 记录上游结束原因（用于空响应诊断与“合法截断不重试”判定）。
        // 各协议词表不同：Gemini finishReason / OpenAI finish_reason /
        // Anthropic stop_reason / Responses incomplete_details.reason。
        const chunkFinishReason = extractTerminalFinishReason(nativeChunk, toProvider, progress.model, nativeProtocol);
        if (chunkFinishReason) progress.lastFinishReason = chunkFinishReason;
        const nativeCandidate = nativeChunk?.candidates?.[0];
        if (nativeCandidate?.finishMessage) progress.lastFinishMessage = nativeCandidate.finishMessage;

        const chunkText = extractResponseText(nativeChunk, toProvider, progress.model, nativeProtocol);
        if (chunkText && !Array.isArray(chunkText)) {
            progress.fullResponseText += chunkText;
            progress.streamState.fullResponseText = progress.fullResponseText;
        }

        const chunkToSend = needsConversion
            ? convertData(nativeChunk, 'streamChunk', toProvider, fromProvider, progress.model, streamRequestId)
            : nativeChunk;

        const hookRequestId = getMonitorRequestId(CONFIG);
        if (hookRequestId) {
            // 核心用量记账（非插件）：同一 requestId 的多次 chunk 由 stats-manager 合并，
            // 内部已 try/catch，记账异常不会影响流式主流程。
            recordStreamChunkUsage({
                requestId: hookRequestId,
                model: progress.model,
                provider: toProvider,
                fromProvider,
                nativeChunk,
                clientChunk: chunkToSend
            });
            try {
                recordApiKeyStreamChunk(hookRequestId, nativeChunk, chunkToSend);
            } catch {}
        }

        // 上游错误帧必须能映射为下游可识别的错误事件；若转换器丢弃了错误帧，
        // 不能当作“无内容”静默结束，否则客户端会收到空 200 流。
        if (nativeIsError && (!chunkToSend || (Array.isArray(chunkToSend) && chunkToSend.length === 0))) {
            const streamError: PipelineError = new Error(extractInStreamErrorMessage(nativeChunk) || 'Upstream stream error');
            streamError.status = 502;
            throw streamError;
        }
        if (nativeIsError) {
            progress.streamState.hasMessageStop = true;
        }

        if (!chunkToSend) {
            continue;
        }

        const chunksToSend = Array.isArray(chunkToSend) ? chunkToSend : [chunkToSend];
        for (const chunk of chunksToSend) {
            if (progress.clientDisconnected.value) break;
            const framesToWrite = buildOutboundFrames(chunk, needsConversion, addEvent, progress);
            await flushFramesWithBackpressure(res, framesToWrite, progress);
        }
    }
}

async function finalizeUpstreamOutcome(
    res: ServerResponse,
    toProvider: string,
    pooluuid: string | null | undefined,
    customName: string | null | undefined,
    providerPoolManager: DynamicPayload | undefined,
    CONFIG: DynamicPayload,
    progress: StreamPumpProgress
): Promise<void> {
    // 上游流正常结束但从未产出任何「有效内容」（文本/工具调用/内联数据）：
    // 典型如 Antigravity 的 Gemini 3 思考阶段后直接以 MALFORMED_FUNCTION_CALL（空工具调用）
    // 或 STOP 收尾。拜首内容前缓冲所赐，此时客户端还没有收到过任何 data 帧，
    // 可以安全地抛空响应错误并交给下面的 isEmptyUpstreamResponse 分支做小额重试；
    // 同时避免把实际没有产出的凭证标记为健康。
    // 客户端主动断开属于正常情况，不在此列。
    if (!progress.sawMeaningfulContent && !progress.clientDisconnected.value) {
        if (TERMINAL_EMPTY_FINISH_REASONS.has(progress.lastFinishReason)) {
            const terminalFrames = progress.preContentBuffer.flush();
            logger.warn(
                `[Stream] Upstream ended with terminal finishReason ${progress.lastFinishReason} and no content; flushing ${terminalFrames.length} buffered frame(s) as truncated/safety response.`
            );
            await flushFramesWithBackpressure(res, terminalFrames, progress);
            progress.sawMeaningfulContent = true;
        } else {
            logger.warn(
                `[Stream] Upstream stream ended with no meaningful content (finishReason: ${progress.lastFinishReason || 'unknown'}${progress.lastFinishMessage ? `, finishMessage: ${progress.lastFinishMessage}` : ''}). Discarded ${progress.preContentBuffer.discard().length} buffered frame(s) and will treat as empty upstream response.`
            );
            throw createEmptyUpstreamResponseError(customName ? `${toProvider}/${customName}` : toProvider);
        }
    }

    // 仅在真实产出有效内容且未发生流内错误的情况下才统计使用次数并将 Provider 标记为健康；
    // 避免客户端在首字前超时断开或流内返回错误帧时误将节点记为成功
    if (progress.sawMeaningfulContent && !progress.sawStreamError) {
        CONFIG._requestFailed = false;
        if (providerPoolManager && pooluuid) {
            const customNameDisplay = customName ? `, ${customName}` : '';
            logger.info(`[Provider Pool] Increasing usage count for ${toProvider} (${pooluuid}${customNameDisplay}) after successful stream request`);
            providerPoolManager.markProviderHealthy(toProvider, { uuid: pooluuid });
        }
    } else if (progress.sawStreamError) {
        CONFIG._requestFailed = true;
    } else if (progress.clientDisconnected.value) {
        logger.warn(
            `[Stream] Client disconnected before any meaningful content was received from ${toProvider} (${pooluuid || 'no-uuid'}). Discarded ${progress.preContentBuffer.discard().length} buffered frame(s).`
        );
    }
}

async function handleStreamFailureRetry(
    error: unknown,
    context: RequestHandlerContext,
    retryMeta: {
        model: string;
        requestedModel: string;
        CONFIG: DynamicPayload;
        maxRetries: number;
        currentRetry: number;
        streamRequestId: string;
        streamAbortController: AbortController;
        clientSignal: AbortSignal | undefined;
    },
    releaseCurrentSlot: () => void,
    progress: StreamPumpProgress
): Promise<boolean> {
    const { res, fromProvider, toProvider, providerPoolManager, pooluuid, customName, retryContext } = context;
    const { model, requestedModel, CONFIG, maxRetries, currentRetry, streamRequestId, streamAbortController, clientSignal } = retryMeta;
    const pipelineError = error as PipelineError;
    logger.error('\n[Server] Error during stream processing:', pipelineError.stack);

    if (progress.clientDisconnected.value) {
        CONFIG._requestFailed = true;
        logger.info('[Stream] Skipping error response due to client disconnect');
        return true;
    }

    // 如果已经发送了数据（包括 metadata），不进行重试（避免响应数据损坏或顺序错误）
    if (progress.anyDataSent) {
        logger.info('[Stream Retry] Cannot retry: data already sent to client');
        CONFIG._requestFailed = true;
        writeSseErrorAndClose(res, pipelineError, fromProvider, progress.clientDisconnected);
        return true;
    }

    const retryModel = (typeof CONFIG._requestedRoutingModel === 'string' && CONFIG._requestedRoutingModel) || requestedModel;

    // 上游空响应（无文本/工具调用/思考内容）：使用独立的小额重试预算，
    // 不占用凭证切换预算（CREDENTIAL_SWITCH_MAX_RETRIES），重试沿用同一份 requestBody。
    if (pipelineError.isEmptyUpstreamResponse) {
        releaseCurrentSlot();
        const attemptsMade = retryContext?.emptyResponseRetry ?? 0;
        const emptyResponseStartedAt = retryContext?.emptyResponseStartedAt ?? Date.now();
        const outcome = await resolveEmptyUpstreamResponseRetry(
            CONFIG,
            retryModel,
            attemptsMade,
            '[Stream Retry]',
            toProvider,
            emptyResponseStartedAt,
            { clientDisconnected: progress.clientDisconnected, signal: progress.combinedSignal }
        );
        if (progress.clientDisconnected.value || progress.combinedSignal.aborted) {
            CONFIG._requestFailed = true;
            logger.info('[Stream Retry] Client disconnected during empty-response backoff; aborting retry.');
            return true;
        }

        if (outcome.retry && outcome.result) {
            const { result, emptyResponseRetry } = outcome;
            const nextProvider = result.actualProviderType || toProvider;
            const nextModel = result.actualModel || requestedModel;
            const nextRequestBody = (nextProvider !== toProvider && typeof CONFIG._rebuildRequestBody === 'function')
                ? CONFIG._rebuildRequestBody(nextProvider, nextModel)
                : context.requestBody;
            const newRetryContext = createStreamRetryContext({
                retryContext,
                CONFIG,
                currentRetry,
                maxRetries,
                emptyResponseRetry,
                emptyResponseStartedAt,
                clientDisconnected: progress.clientDisconnected,
                anyDataSent: progress.anyDataSent,
                streamRequestId,
                streamState: progress.streamState,
                abortController: streamAbortController,
                clientSignal
            });

            resetConverterStreamState(toProvider, streamRequestId, model);
            await handleStreamRequest({
                ...context,
                service: result.service,
                model: nextModel,
                requestBody: nextRequestBody,
                toProvider: nextProvider,
                pooluuid: result.uuid,
                customName: result.serviceConfig?.customName || customName,
                retryContext: newRetryContext
            });
            return false;
        }

        CONFIG._requestFailed = true;
        const giveUpReason = outcome.budgetExhausted
            ? `exhausted the ${Number(CONFIG.EMPTY_RESPONSE_MAX_TOTAL_MS)}ms retry budget`
            : `after ${attemptsMade} retr${attemptsMade === 1 ? 'y' : 'ies'} with the same request`;
        const giveUpError: PipelineError = new Error(
            `${toProvider} upstream returned an empty response ${giveUpReason}. Please try again, or /clear your session if this keeps happening.`
        );
        giveUpError.status = 502;
        writeSseErrorAndClose(res, giveUpError, fromProvider, progress.clientDisconnected);
        return true;
    }

    const credentialMarkedUnhealthy = markCredentialFailureOnError(
        error,
        toProvider,
        pooluuid,
        providerPoolManager,
        CONFIG,
        'stream'
    );

    if (credentialMarkedUnhealthy && currentRetry < maxRetries && providerPoolManager && CONFIG) {
        releaseCurrentSlot();
        const randomDelay = Math.floor(Math.random() * 10000);
        logger.info(`[Stream Retry] Credential marked unhealthy. Waiting ${randomDelay}ms before retry ${currentRetry + 1}/${maxRetries} with different credential...`);
        await sleep(randomDelay);
        if (progress.clientDisconnected.value || progress.combinedSignal.aborted) {
            CONFIG._requestFailed = true;
            logger.info('[Stream Retry] Client disconnected during retry backoff; aborting retry.');
            return true;
        }

        try {
            const { getApiServiceWithFallback } = await import('../services/service-manager.ts');
            const result = await getApiServiceWithFallback(CONFIG, retryModel, {
                acquireSlot: true,
                allowUnselectedModel: Boolean(CONFIG.customConfig),
                ...(CONFIG.customConfig ? { customModelConfig: CONFIG.customConfig } : {})
            });

            if (result && result.service && result.uuid !== pooluuid) {
                logger.info(`[Stream Retry] Switched to new credential: ${result.uuid} (provider: ${result.actualProviderType})`);
                const nextProvider = result.actualProviderType || toProvider;
                const nextModel = result.actualModel || requestedModel;
                const nextRequestBody = (nextProvider !== toProvider && typeof CONFIG._rebuildRequestBody === 'function')
                    ? CONFIG._rebuildRequestBody(nextProvider, nextModel)
                    : context.requestBody;
                const newRetryContext = createStreamRetryContext({
                    retryContext,
                    CONFIG,
                    currentRetry: currentRetry + 1,
                    maxRetries,
                    clientDisconnected: progress.clientDisconnected,
                    anyDataSent: progress.anyDataSent,
                    streamRequestId,
                    streamState: progress.streamState,
                    abortController: streamAbortController,
                    clientSignal
                });

                resetConverterStreamState(toProvider, streamRequestId, model);
                await handleStreamRequest({
                    ...context,
                    service: result.service,
                    model: nextModel,
                    requestBody: nextRequestBody,
                    toProvider: nextProvider,
                    pooluuid: result.uuid ?? null,
                    customName: result.serviceConfig?.customName || customName,
                    retryContext: newRetryContext
                });
                return false;
            }

            if (result && result.uuid && providerPoolManager) {
                providerPoolManager.releaseSlot(result.actualProviderType || toProvider, result.uuid);
            }
            if (result?.uuid === pooluuid) {
                logger.info('[Stream Retry] No alternative credential available in pool (selected same credential). Aborting switch retry.');
            } else {
                logger.info('[Stream Retry] No healthy credential available for retry.');
            }
        } catch (retryError) {
            logger.error('[Stream Retry] Failed to get alternative service:', getErrorMessage(retryError));
        }
    }

    CONFIG._requestFailed = true;
    writeSseErrorAndClose(res, pipelineError, fromProvider, progress.clientDisconnected);
    return true;
}

export async function handleStreamRequest(context: RequestHandlerContext) {
    const {
        res,
        service,
        requestBody,
        fromProvider,
        toProvider,
        promptLogMode: PROMPT_LOG_MODE,
        promptLogFilename: PROMPT_LOG_FILENAME,
        providerPoolManager,
        pooluuid,
        customName,
        retryContext
    } = context;
    const requestedModel = context.model;
    let responseClosed = false;
    const maxRetries = retryContext?.maxRetries ?? 5;
    const currentRetry = retryContext?.currentRetry ?? 0;
    const CONFIG = retryContext?.CONFIG || {};
    if (CONFIG && typeof CONFIG === 'object') {
        CONFIG._resolvedProvider = toProvider;
        CONFIG._resolvedModel = requestedModel;
    }
    // isRetry 用于判断当前调用是否是某次重试的递归帧：既包括凭证切换重试（currentRetry），
    // 也包括上游空响应重试（emptyResponseRetry，参见 resolveEmptyUpstreamResponseRetry）。只有最外层（非重试）的调用帧才负责
    // 绑定/解绑客户端事件监听器、发送响应头、以及在 finally 中写入流结束标记 / res.end()。
    const isRetry = currentRetry > 0 || (retryContext?.emptyResponseRetry ?? 0) > 0;

    // 连接生命周期与取消信号（Node 26 using + AbortSignal.any()）
    using streamScope = createStreamAbortScope({ res, retryContext, isRetryFrame: isRetry });
    const { abortController: streamAbortController, combinedSignal, clientDisconnected, clientSignal } = streamScope;

    // 只在首帧发送响应头（重试时响应头已发送）。
    if (!isRetry) {
        await handleUnifiedResponse(res, '', true);
    }

    // 结束标志与完整输出文本由外层帧与重试帧共享：内层重试帧发送 message_stop /
    // response.completed 后，外层帧的 finally 不应再补发一次终止事件，且日志应记录最终成功帧的输出。
    const streamState = retryContext?.streamState || { hasMessageStop: false, fullResponseText: '' };
    streamState.fullResponseText = '';

    const releaseCurrentSlot = createSlotReleaser(providerPoolManager, () => ({
        providerType: toProvider,
        uuid: pooluuid
    }));

    const maxPreContentFrames = Number(CONFIG?.PRE_CONTENT_BUFFER_MAX_FRAMES) > 0
        ? Number(CONFIG.PRE_CONTENT_BUFFER_MAX_FRAMES)
        : PRE_CONTENT_BUFFER_MAX_FRAMES;
    const maxPreContentBytes = Number(CONFIG?.PRE_CONTENT_BUFFER_MAX_BYTES) > 0
        ? Number(CONFIG.PRE_CONTENT_BUFFER_MAX_BYTES)
        : PRE_CONTENT_BUFFER_MAX_BYTES;
    const progress: StreamPumpProgress = {
        model: requestedModel,
        fullResponseText: '',
        anyDataSent: retryContext?.anyDataSent || false,
        hasToolCall: false,
        sawMeaningfulContent: false,
        sawStreamError: false,
        lastFinishReason: '',
        lastFinishMessage: '',
        streamState,
        preContentBuffer: new PreContentBuffer(maxPreContentFrames, maxPreContentBytes),
        maxPreContentFrames,
        maxPreContentBytes,
        clientDisconnected,
        combinedSignal
    };

    const preContentHeartbeat = startPreContentHeartbeat({
        res,
        shouldWrite: () => !progress.sawMeaningfulContent && !clientDisconnected.value,
        onError: (heartbeatErr) => {
            logger.error('[Stream] Failed to write keep-alive:', getErrorMessage(heartbeatErr));
            clientDisconnected.value = true;
        }
    });

    // 请求与响应转换共用同一个 requestId，确保 Codex 等转换器的工具名反向映射可以命中。
    // 必须在 try 外声明：finally 的兜底收尾也需要它。
    const streamRequestId = retryContext?.requestId || `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    resetConverterStreamState(toProvider, streamRequestId, progress.model);

    try {
        const opened = await openUpstreamStream(
            service,
            requestBody,
            progress.model,
            fromProvider,
            toProvider,
            combinedSignal
        );
        progress.model = opened.actualModel;
        if (CONFIG && typeof CONFIG === 'object') {
            CONFIG._resolvedModel = opened.actualModel;
        }

        await pumpUpstreamStream(
            res,
            opened.nativeStream,
            fromProvider,
            toProvider,
            CONFIG,
            streamRequestId,
            opened,
            progress
        );

        await finalizeUpstreamOutcome(
            res,
            toProvider,
            pooluuid,
            customName,
            providerPoolManager,
            CONFIG,
            progress
        );
    } catch (error) {
        // 必须在进入重试递归前立即清理当前帧心跳，否则外层定时器会在重试及正常流式期间持续写入 keep-alive
        clearInterval(preContentHeartbeat);
        responseClosed = await handleStreamFailureRetry(
            error,
            context,
            {
                model: progress.model,
                requestedModel,
                CONFIG,
                maxRetries,
                currentRetry,
                streamRequestId,
                streamAbortController,
                clientSignal
            },
            releaseCurrentSlot,
            progress
        );
    } finally {
        clearInterval(preContentHeartbeat);

        // 请求级状态治理：只在非重试帧清理，避免重试帧丢失工具名反向映射。
        if (!isRetry) {
            clearCustomTools(streamRequestId);
        }

        // 释放并发插槽（幂等）
        releaseCurrentSlot();

        // 在 writeStreamCompletion（可能触发 res.end() -> 'close'）之前先解绑首帧监听器
        streamScope.detach();

        if (!responseClosed && !clientDisconnected.value && !isRetry) {
            writeStreamCompletion({ res, fromProvider, streamState, streamRequestId, model: progress.model });
        }

        if (!isRetry) {
            const outputText = streamState.fullResponseText || progress.fullResponseText;
            if (CONFIG._deferOutputLog) {
                CONFIG._outputLogText = outputText;
            } else {
                await logConversation('output', outputText, PROMPT_LOG_MODE, PROMPT_LOG_FILENAME);
            }
        }
    }
}


function prepareRequestBodyForProvider(
    originalRequestBody: RequestHandlerContext['requestBody'],
    fromProvider: string,
    toProvider: string,
    model: string,
    customModelConfig: RequestHandlerContext['requestBody'] | null,
    conversationRequestId: string,
    downstreamSessionId: string | null | undefined,
    monitorRequestId: unknown
): { processedRequestBody: RequestHandlerContext['requestBody']; nativeProtocol: string } {
    // 使用浅拷贝以避免直接变异 originalRequestBody，保持原始数据的纯净性以供后续钩子及跨协议回退使用
    let processedRequestBody: RequestHandlerContext['requestBody'] = { ...originalRequestBody };

    if (monitorRequestId) {
        processedRequestBody._monitorRequestId = monitorRequestId;
    }

    if (downstreamSessionId) {
        processedRequestBody._downstreamSessionId = String(downstreamSessionId);
    }

    // 保留客户端原始思考档位与显式关闭标记（不可枚举，防止跨协议转换器吸附/截断后丢失原始档位）
    const rawThinkingEffort = originalRequestBody.reasoning_effort
        ?? originalRequestBody.reasoning?.effort
        ?? originalRequestBody.output_config?.effort
        ?? originalRequestBody.thinking?.effort
        ?? originalRequestBody.extra_body?.anthropic?.thinking?.effort;
    const rawThinkingDisabled =
        String(rawThinkingEffort || '').trim().toLowerCase() === 'none' ||
        String(originalRequestBody.thinking?.type || '').trim().toLowerCase() === 'disabled' ||
        String(originalRequestBody.extra_body?.anthropic?.thinking?.type || '').trim().toLowerCase() === 'disabled';

    // 请求侧桥接计划（与响应/流式共用）：Codex 的 /v1/responses 0-Hop 直通、
    // Trae 三端 1-Hop 直出时都不应调用 Converter，由 Provider 直接消化下游协议请求体。
    const requestBridgePlan = resolveBridgePlan(fromProvider, toProvider, model);
    if (requestBridgePlan.needsConversion) {
        logger.info(`[Request Convert] Converting request from ${fromProvider} to ${toProvider}`);
        const preConvertBody = processedRequestBody;
        processedRequestBody = convertData(preConvertBody, 'request', fromProvider, toProvider, model, conversationRequestId) as RequestHandlerContext['requestBody'];

        // 保持以 _ 开头的内部属性（如 _monitorRequestId）
        Object.keys(preConvertBody).forEach(key => {
            if (key.startsWith('_') && processedRequestBody[key] === undefined) {
                processedRequestBody[key] = preConvertBody[key];
            }
        });
    } else {
        logger.info(`[Request Convert] Request format matches backend provider. No conversion needed.`);
    }

    if (rawThinkingEffort !== undefined && rawThinkingEffort !== null && String(rawThinkingEffort).trim() !== '') {
        Object.defineProperty(processedRequestBody, '_rawThinkingEffort', {
            value: String(rawThinkingEffort).trim(),
            enumerable: false,
            configurable: true,
            writable: true
        });
    }
    if (rawThinkingDisabled) {
        Object.defineProperty(processedRequestBody, '_rawThinkingDisabled', {
            value: true,
            enumerable: false,
            configurable: true,
            writable: true
        });
    }

    // 若发往 Claude 协议前缀的上游（包括直通 claude-custom / zed），剥离虚拟签名避免服务端报 400
    if (getProtocolPrefix(toProvider, model) === MODEL_PROTOCOL_PREFIX.CLAUDE &&
        Array.isArray(processedRequestBody.messages) &&
        isSignatureStrippingEnabled()) {
        const { messages: strippedMessages, stripped } = stripVirtualSignatures(processedRequestBody.messages);
        if (stripped > 0) {
            logger.debug(`[Request Pipeline] Stripped ${stripped} virtual signature thinking block(s) before sending to Claude upstream`);
            processedRequestBody.messages = strippedMessages;
        }
    }

    // 应用自定义模型参数 (max_output_tokens)
    if (customModelConfig) {
        _applyCustomModelParameters(processedRequestBody, customModelConfig, toProvider, model, requestBridgePlan.nativeProtocol);
    }

    return { processedRequestBody, nativeProtocol: requestBridgePlan.nativeProtocol };
}

/**
 * Handles requests for listing available models. It fetches models from the
 * service, transforms them to the format expected by the client (OpenAI, Claude, etc.),
 * and sends the JSON response.
 * @param {import('node:http').IncomingMessage} req The HTTP request object.
 * @param {import('node:http').ServerResponse} res The HTTP response object.
 * @param {Object} service - The API service instance.
 * @param {string} endpointType The type of endpoint being called (e.g., OPENAI_MODEL_LIST).
 * @param {Object} CONFIG - The server configuration object.
 * @param {Object} providerPoolManager - The provider pool manager instance.
 * @param {string} pooluuid - The selected provider UUID.
 */
export async function handleModelListRequest(
    res: ServerResponse,
    endpointType: string,
    CONFIG: DynamicPayload,
    providerPoolManager: DynamicPayload
): Promise<void> {
    const clientProviderMap = {
        [ENDPOINT_TYPE.OPENAI_MODEL_LIST]: MODEL_PROTOCOL_PREFIX.OPENAI,
    };

    const fromProvider = clientProviderMap[endpointType];

    try {        
        if (!fromProvider) {
            throw new Error(`Unsupported endpoint type for model list: ${endpointType}`);
        }

        let clientModelList;

        const buildConfiguredModelListResponse = (
            models: string[],
            providerType: string,
            listEndpointType: string,
            modelMetadata: Record<string, ModelMetadata> = {}
        ) => {
            if (listEndpointType === ENDPOINT_TYPE.OPENAI_MODEL_LIST) {
                return {
                    object: 'list',
                    data: models.map((modelId: string) => {
                        const customConfig = getCustomModelConfig(modelId, providerType);
                        const modelResponse: DynamicPayload = {
                            id: modelId,
                            object: 'model',
                            created: Math.floor(Date.now() / 1000),
                            owned_by: providerType
                        };

                        // 注入上游模型元数据（display_name / context_length / max_output_tokens / support_efforts）
                        applyModelMetadata(modelResponse, modelMetadata[modelId]);

                        // 注入自定义元数据（优先级高于上游元数据）
                        if (customConfig) {
                            applyCustomModelMetadata(modelResponse, customConfig);
                        }

                        return modelResponse;
                    })
                };
            }

            return { data: [] };
        };

        // --- 核心逻辑: auto 路由模式下的模型聚合 ---
        if (CONFIG.MODEL_PROVIDER === MODEL_PROVIDER.AUTO && providerPoolManager) {
            logger.info(`[ModelList] Aggregating models for 'auto' mode...`);
            clientModelList = await providerPoolManager.getAllAvailableModels(endpointType);
        } else {
            // --- 单提供商逻辑：统一使用分组最终集（节点选择并集 ∪ 自定义模型） ---
            const toProvider = CONFIG.MODEL_PROVIDER;
            const nodes = providerPoolManager?.providerStatus?.[toProvider]?.length
                ? providerPoolManager.providerStatus[toProvider]
                : (providerPoolManager?.providerPools?.[toProvider] || CONFIG.providerPools?.[toProvider] || []);
            const capability = resolveProviderCapabilityWithRefresh(toProvider, nodes);
            logger.info(`[ModelList] Using capability models for ${toProvider}: ${capability.models.length} models (source=${capability.source}, stale=${capability.stale})`);
            clientModelList = buildConfiguredModelListResponse(
                capability.models,
                toProvider,
                endpointType,
                (capability.modelMetadata || {}) as Record<string, ModelMetadata>
            );
        }

        if (CONFIG.MODEL_PROVIDER === MODEL_PROVIDER.AUTO) {
            const customEntries = getCustomModelEntriesForProvider(CONFIG, null, { prefixProvider: true });
            clientModelList = appendCustomModelsToModelList(clientModelList, customEntries, MODEL_PROVIDER.AUTO, endpointType);
        }

        // logger.info(`[ModelList Response] Sending model list to client: ${JSON.stringify(clientModelList)}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(clientModelList));
    } catch (error) {
        logger.error('\n[Server] Error during model list processing:', (error as PipelineError).stack);
        handleError(res, error as PipelineError, CONFIG.MODEL_PROVIDER, fromProvider);
    }
}

/** 需要严格校验 reasoning_effort 的 provider（上游提供动态档位元数据）。 */
const REASONING_EFFORT_PROVIDERS = new Set([
    MODEL_PROVIDER.CODEX_API,
    MODEL_PROVIDER.ZED,
    MODEL_PROVIDER.TRAE,
    MODEL_PROVIDER.TRAE_CHAT_V3
]);

/**
 * 在写出任何响应字节之前处理下游 reasoning_effort：
 * - Antigravity 的 support_efforts 固定为 null（档位固化在模型 ID 中），下游 effort 一律剥离，不校验；
 * - 其余动态档位 Provider 在响应头写出前完成严格校验，保证三种协议（Chat / Responses / Messages）
 *   的流式与非流式请求都能返回真正的 HTTP 400，而不是流内错误。
 */
export async function prepareReasoningEffortBeforeDispatch(
    service: DynamicPayload | null,
    providerType: string,
    model: string,
    requestBody: DynamicPayload
): Promise<void> {
    const baseProviderType = getProviderDefinition(providerType)?.type || providerType;

    if (baseProviderType === MODEL_PROVIDER.ANTIGRAVITY) {
        if (stripRequestedReasoningEffort(requestBody)) {
            logger.debug(`[Content Generation] Stripped downstream reasoning_effort for Antigravity model '${model}'`);
        }
        return;
    }

    if (!REASONING_EFFORT_PROVIDERS.has(baseProviderType)) return;

    const requested = extractRequestedReasoningEffort(requestBody);
    if (requested === undefined || requested === null || String(requested).trim() === '') return;
    if (isDisableEffort(requested)) return;

    if (!service || typeof service.getNodeModelMetadata !== 'function') return;
    let metadataMap: Record<string, DynamicPayload> | null = null;
    try {
        metadataMap = await service.getNodeModelMetadata();
    } catch {
        return;
    }
    const metadata = metadataMap?.[model];
    if (!metadata) return;

    const supported = Array.isArray(metadata.support_efforts) ? metadata.support_efforts : null;

    // 抛出的错误带 status/statusCode=400 与 response.status=400，管线不会误判为上游故障。
    resolveStrictEffort({ requested, supported, model, provider: baseProviderType });
}

/**
 * Handles requests for content generation (both unary and streaming). This function
 * orchestrates request body parsing, conversion to the internal Gemini format,
 * logging, and dispatching to the appropriate stream or unary handler.
 * @param {import('node:http').IncomingMessage} req The HTTP request object.
 * @param {import('node:http').ServerResponse} res The HTTP response object.
 * @param {string} endpointType The type of endpoint being called (e.g., OPENAI_CHAT).
 * @param {Object} CONFIG - The server configuration object.
 * @param {string} PROMPT_LOG_FILENAME - The prompt log filename.
 */
export async function handleContentGenerationRequest(
    req: IncomingMessage,
    res: ServerResponse,
    service: DynamicPayload | null,
    endpointType: string,
    CONFIG: DynamicPayload,
    PROMPT_LOG_FILENAME: string,
    providerPoolManager: DynamicPayload,
    pooluuid: string | null
) {
    const originalRequestBody = await getRequestBody(req, { maxBytes: CONFIG.REQUEST_BODY_MAX_BYTES }) as DynamicPayload;

    if (!originalRequestBody) {
        throw new Error("Request body is missing for content generation.");
    }

    const clientProviderMap = {
        [ENDPOINT_TYPE.OPENAI_CHAT]: MODEL_PROTOCOL_PREFIX.OPENAI,
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES,
        [ENDPOINT_TYPE.CLAUDE_MESSAGE]: MODEL_PROTOCOL_PREFIX.CLAUDE,
    };

    const fromProvider = clientProviderMap[endpointType];
    // 请求转换与响应/流式转换共用同一个 ID（Codex 工具名反向映射依赖它）。
    const conversationRequestId = CONFIG._monitorRequestId || `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    // 使用实际的提供商类型（可能是 fallback 后的类型）
    let toProvider = CONFIG.actualProviderType || CONFIG.MODEL_PROVIDER;
    let actualUuid = pooluuid;
    
    if (!fromProvider) {
        throw new Error(`Unsupported endpoint type for content generation: ${endpointType}`);
    }

    // 2. Extract model and determine if the request is for streaming.
    let { model, isStream } = _extractModelAndStreamInfo(req, originalRequestBody, fromProvider);

    if (!model) {
        throw new Error("Could not determine the model from the request.");
    }
    
    // 2.1. 处理自定义模型映射和别名
    const customModelConfig = getCustomModelConfig(model, CONFIG.MODEL_PROVIDER);
    CONFIG.customConfig = customModelConfig || null;
    if (customModelConfig) {
        const customRouting = resolveCustomModelRouting(model, CONFIG.MODEL_PROVIDER, customModelConfig);
        logger.info(`[Custom Model] Resolved '${model}' to actual model '${customRouting.actualModel}'`);
        
        if (customRouting.actualProvider && customRouting.actualProvider !== CONFIG.MODEL_PROVIDER) {
            CONFIG.MODEL_PROVIDER = customRouting.actualProvider;
            toProvider = customRouting.actualProvider;
            logger.info(`[Custom Model] Switched provider to '${CONFIG.MODEL_PROVIDER}' based on custom model config`);
        }

        // 映射到实际模型 ID
        if (customRouting.actualModel) {
            model = customRouting.actualModel;
        }
    }

    // ── 本地请求体校验（在触碰任何上游之前）──────────────────────────────
    // 目的：把「必然失败的客户端请求」在本地以 4xx 快速失败。
    // 此前缺少这个校验，一个缺 `messages` 的请求会一路走到 provider，
    // 因此**先烧掉 5 次上游重试**（每次都是 400）才最终以 502 返回，
    // 既浪费上游配额，也让客户端误判为网关故障。
    {
        const body = (originalRequestBody || {}) as DynamicPayload;
        // 仅对「生成类」请求校验 messages；模型列表等其它路径不走这里。
        const messages = body.messages;
        const hasMessages = Array.isArray(messages) && messages.length > 0;
        // 某些协议用 input / contents / prompt 表达输入（Responses / Gemini / 单字符串）
        const hasAltInput = (typeof body.input === 'string' && body.input.trim() !== '')
            || (Array.isArray(body.input) && body.input.length > 0)
            || (Array.isArray(body.contents) && body.contents.length > 0)
            || (typeof body.prompt === 'string' && body.prompt.trim() !== '');
        if (!hasMessages && !hasAltInput) {
            const validationError = new Error(
                'Invalid request: `messages` must be a non-empty array. '
                + 'Provide at least one message (e.g. [{"role":"user","content":"hi"}]).'
            ) as PipelineError;
            validationError.clientError = true;
            validationError.statusCode = 400;
            throw validationError;
        }
    }

    logger.info(`[Content Generation] Model: ${model}, Stream: ${isStream}`);

    let actualCustomName = CONFIG.customName;

    // 提取客户端会话亲和性标识。
    // 实测该标识对上游 KV cache 无作用（命中由内容前缀决定）。
    // 号池的节点粘滞（_sessionNodeMap）已因无收益被移除，故它现在只剩一个用途：
    //   codex 的会话缓存键隔离（缺失时会归入 'default'，导致跨客户端共享上游会话）
    // 因此默认保持「无显式 id 时从首条消息派生」；如需让无状态客户端不被赋予合成 id，
    // 可设置 SESSION_AFFINITY_DERIVE=false 关闭派生。
    const deriveSessionAffinity = (CONFIG as DynamicPayload)?.SESSION_AFFINITY_DERIVE !== false
        && (CONFIG as DynamicPayload)?.SESSION_AFFINITY_DERIVE !== 'false';
    const downstreamSessionId = resolveSessionAffinityId(req, originalRequestBody, {
        deriveFromMessages: deriveSessionAffinity
    });

    // 2.5. 根据模型选择服务适配器：
    // - service 缺失时（例如上游未预先注入）进行兜底选择
    // - 使用号池/AUTO 时按模型重选
    // 注意：仅在号池场景开启 acquireSlot，占用并发名额或进入队列
    const shouldSelectByPool = Boolean(
        providerPoolManager && (CONFIG.MODEL_PROVIDER === MODEL_PROVIDER.AUTO || (CONFIG.providerPools && CONFIG.providerPools[CONFIG.MODEL_PROVIDER]))
    );
    const requestedRoutingModel = model;
    let slotOwnedByPipeline = false;
    if (!service || shouldSelectByPool) {
        const { getApiServiceWithFallback } = await import('../services/service-manager.ts');
        const result = await getApiServiceWithFallback(CONFIG, requestedRoutingModel, {
            acquireSlot: shouldSelectByPool,
            allowUnselectedModel: Boolean(customModelConfig),
            customModelConfig: customModelConfig || null
        });

        service = result.service as DynamicPayload;
        toProvider = result.actualProviderType;
        actualUuid = result.uuid || pooluuid;
        actualCustomName = result.serviceConfig?.customName || CONFIG.customName;
        slotOwnedByPipeline = Boolean(shouldSelectByPool && actualUuid);

        // 如果发生了模型级别的重写，需要更新请求使用的模型
        if (result.actualModel && result.actualModel !== model) {
            logger.info(`[Content Generation] Model Fallback: ${model} -> ${result.actualModel}`);
            model = result.actualModel;
        }

        logger.info(`[Content Generation] Selected service adapter based on model: ${model}`);
    }

    let processedRequestBody: DynamicPayload;
    let retryContext: PipelineRetryContext;
    try {
        // 延迟解析后仍无可用 service：直接走统一错误处理，避免把空对象传给 handleUnaryRequest/handleStreamRequest。
        if (!service) {
            throw new Error(`No service available for provider '${toProvider}'.`);
        }

        // 1.1 在响应头写出前处理 reasoning_effort（Antigravity 剥离；其余 Provider 严格校验）。
        await prepareReasoningEffortBeforeDispatch(service, toProvider, model, originalRequestBody);

        // 1. Convert request body from client format to backend format, if necessary.
        const prepared = prepareRequestBodyForProvider(
            originalRequestBody,
            fromProvider,
            toProvider,
            model,
            customModelConfig || null,
            conversationRequestId,
            downstreamSessionId,
            CONFIG._monitorRequestId
        );
        processedRequestBody = prepared.processedRequestBody;

        // 4. Log the incoming prompt (after potential conversion to the backend's format).
        const promptText = extractPromptText(processedRequestBody, toProvider, model, prepared.nativeProtocol);
        await logConversation('input', promptText, CONFIG.PROMPT_LOG_MODE, PROMPT_LOG_FILENAME);

        CONFIG._deferOutputLog = true;
        CONFIG._outputLogText = '';
        CONFIG._requestedRoutingModel = requestedRoutingModel;
        CONFIG._resolvedProvider = toProvider;
        CONFIG._resolvedModel = model;
        CONFIG._rebuildRequestBody = (nextProvider: string, nextModel: string) =>
            prepareRequestBodyForProvider(
                originalRequestBody,
                fromProvider,
                nextProvider,
                nextModel,
                customModelConfig || null,
                conversationRequestId,
                downstreamSessionId,
                CONFIG._monitorRequestId
            ).processedRequestBody;

        const credentialSwitchMaxRetries = CONFIG.CREDENTIAL_SWITCH_MAX_RETRIES || 5;
        const clientSignal = (req as DynamicPayload)?.signal;
        retryContext = {
            CONFIG,
            currentRetry: 0,
            maxRetries: credentialSwitchMaxRetries,
            requestId: conversationRequestId,
            clientSignal
        };
        // 即将交由 handleStreamRequest / handleUnaryRequest 接管插槽释放责任
        slotOwnedByPipeline = false;
    } catch (prepError) {
        if (slotOwnedByPipeline && providerPoolManager && actualUuid) {
            providerPoolManager.releaseSlot(toProvider, actualUuid);
            slotOwnedByPipeline = false;
        }
        throw prepError;
    }

    const handlerContext: RequestHandlerContext = {
        res,
        service,
        model,
        requestBody: processedRequestBody,
        fromProvider,
        toProvider,
        promptLogMode: CONFIG.PROMPT_LOG_MODE,
        promptLogFilename: PROMPT_LOG_FILENAME,
        providerPoolManager,
        pooluuid: actualUuid,
        customName: actualCustomName,
        retryContext
    };

    try {
        if (isStream) {
            await handleStreamRequest(handlerContext);
        } else {
            await handleUnaryRequest(handlerContext);
        }
    } catch (err) {
        CONFIG._requestFailed = true;
        throw err;
    } finally {
        const finalProvider = (typeof CONFIG._resolvedProvider === 'string' && CONFIG._resolvedProvider) || toProvider;
        let finalModel = (typeof CONFIG._resolvedModel === 'string' && CONFIG._resolvedModel) || model;
        if (finalModel === model && processedRequestBody.model && processedRequestBody.model !== model) {
            finalModel = processedRequestBody.model;
        }
        delete CONFIG._rebuildRequestBody;

        // 令牌管理 (API Keys) 记账与结算：必须在 post-response 日志 I/O 之前完成，
        // 避免 res.end() 触发 close -> setImmediate 提前归还预扣引发双倍结算。
        try {
            await finalizeApiKeyUsage({
                requestId: CONFIG._monitorRequestId as string | null,
                apiKey: (CONFIG.apiKey || CONFIG.potluckApiKey) as string | null,
                reserved: Number(CONFIG.apiKeyReserved ?? CONFIG.potluckReserved) || 0,
                reservationToken: (CONFIG.apiKeyReservationToken || CONFIG.potluckReservationToken) as string | null,
                statusCode: res.statusCode,
                requestFailed: Boolean(CONFIG._requestFailed),
                provider: finalProvider,
                model: finalModel
            });
        } catch (e) { /* 静默失败，不影响主流程 */ }

        // 核心用量结算：必须独立执行
        // requestId 直接取 CONFIG._monitorRequestId（request-handler.ts 对每个请求设置）。
        // finalizeRequest 内部 try/catch。
        finalizeRequest({
            requestId: getMonitorRequestId(CONFIG),
            model: finalModel,
            provider: finalProvider,
            fromProvider,
            isStream
        });
    }

    if (CONFIG._outputLogText) {
        const outputLogText = CONFIG._outputLogText;
        delete CONFIG._outputLogText;
        await logConversation('output', outputLogText, CONFIG.PROMPT_LOG_MODE, PROMPT_LOG_FILENAME);
    }
}

/**
 * Helper function to extract model and stream information from the request.
 * @param {import('node:http').IncomingMessage} req The HTTP request object.
 * @param {Object} requestBody The parsed request body.
 * @param {string} fromProvider The type of endpoint being called.
 * @returns {{model: string, isStream: boolean}} An object containing the model name and stream status.
 */
function _extractModelAndStreamInfo(req: IncomingMessage, requestBody: DynamicPayload, fromProvider: string): { model: string; isStream: boolean } {
    const strategy = ProviderStrategyFactory.getStrategy(getProtocolPrefix(fromProvider));
    return strategy.extractModelAndStreamInfo(req, requestBody);
}

// Helper functions for content extraction and conversion (from convert.js, but needed here)


/**
 * 应用自定义模型参数到请求体
 * @param {Object} requestBody - 处理后的请求体
 * @param {Object} customConfig - 自定义模型配置
 * @param {string} provider - 目标提供商
 * @param {string} [model] - 模型名称
 * @param {string} [protocolOverride] - 协议覆盖（直通/直出时使用有效协议）
 */
function _applyCustomModelParameters(
    requestBody: DynamicPayload,
    customConfig: DynamicPayload | null,
    provider: string,
    model?: string,
    protocolOverride?: string
): void {
    const maxOutputTokens = customConfig?.max_output_tokens;
    if (maxOutputTokens === undefined || maxOutputTokens === null) return;

    const effectiveModel = model || (typeof requestBody?.model === 'string' ? requestBody.model : undefined);
    const protocol = resolvePayloadProtocol(provider, effectiveModel, protocolOverride);

    switch (protocol) {
        case MODEL_PROTOCOL_PREFIX.OPENAI:
        case MODEL_PROTOCOL_PREFIX.CLAUDE:
            requestBody.max_tokens = maxOutputTokens;
            logger.debug(`[Custom Model] Applied max_output_tokens=${maxOutputTokens} to request (max_tokens)`);
            break;
        case MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES:
            requestBody.max_output_tokens = maxOutputTokens;
            logger.debug(`[Custom Model] Applied max_output_tokens=${maxOutputTokens} to request (max_output_tokens)`);
            break;
        case MODEL_PROTOCOL_PREFIX.GEMINI:
            if (!requestBody.generationConfig) requestBody.generationConfig = {};
            requestBody.generationConfig.maxOutputTokens = maxOutputTokens;
            logger.debug(`[Custom Model] Applied nested parameter generationConfig.maxOutputTokens=${maxOutputTokens}`);
            break;
    }
}

import { handleError, createStreamErrorResponse } from './pipeline/error-response.ts';
