import { existsSync, readFileSync } from 'fs';
import { atomicWriteFile, withFileLock } from '../utils/file-lock.ts';
import logger from '../utils/logger.ts';
import { isTestEnv } from '../utils/test-env.ts';
import { CONFIG } from '../core/config-manager.ts';
import { getProviderPoolManager } from './pool-context.ts';
import {
    getConfiguredSupportedModels,
    getCustomModelIdsForProvider,
    getProviderModels,
    normalizeModelIds,
    usesManagedModelList
} from './provider-models.ts';
import { getDynamicProviderTypes, getProviderCapabilityTtlMs } from './provider-registry.ts';
import { mergeModelMetadata, normalizeModelMetadataMap } from './model-metadata.ts';
import type { ModelMetadata } from './model-metadata.ts';
import type { GlobalConfigLike, ProviderConfig } from './provider-types.ts';
import type { DynamicPayload } from '../../types/dynamic-payload.js';

/**
 * 模型能力层（Model Capability）
 *
 * 设计原则：
 * - 配置只存“用户意图”（supportedModels / supportedModelsBaseline）；
 * - 模型发现结果只存“运行时缓存”（per providerType:uuid）；
 * - 节点候选集只来自上游发现或静态基线，不注入自定义模型；
 * - 自定义模型只在分组最终集中并入。
 *
 * 该模块是模型列表的唯一读取入口，端点、路由、健康检查都不应再自行推导模型集合。
 */

export const CAPABILITY_SOURCE = {
    LIVE: 'live',
    PERSISTED: 'persisted',
    BASELINE: 'baseline',
    STATIC: 'static'
};

const DEFAULT_CACHE_PATH = 'configs/model-capability-cache.json';
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const DEFAULT_COLD_START_TIMEOUT_MS = 2000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;
const BASE_BACKOFF_MS = 60 * 1000;

const PROVIDER_TTL_MS = getProviderCapabilityTtlMs();
const DYNAMIC_PROVIDERS = getDynamicProviderTypes();

const SOURCE_PRIORITY: Record<string, number> = {
    [CAPABILITY_SOURCE.LIVE]: 4,
    [CAPABILITY_SOURCE.PERSISTED]: 3,
    [CAPABILITY_SOURCE.STATIC]: 2,
    [CAPABILITY_SOURCE.BASELINE]: 1
};

function getBaseProviderType(providerType: string | null | undefined): string {
    if (!providerType) return '';
    for (const known of DYNAMIC_PROVIDERS) {
        if (providerType === known || providerType.startsWith(known + '-')) {
            return known;
        }
    }
    return providerType;
}

export function isDynamicProvider(providerType: string | null | undefined): boolean {
    return DYNAMIC_PROVIDERS.has(getBaseProviderType(providerType));
}

export function capabilityKey(providerType: string, nodeConfig: DynamicPayload = {}): string {
    return `${providerType}:${nodeConfig?.uuid || 'default'}`;
}

function getCacheFilePath() {
    return CONFIG.MODEL_CAPABILITY_CACHE_PATH || DEFAULT_CACHE_PATH;
}

function getTtlMs(providerType: string): number {
    const configured = Number(CONFIG.MODEL_CACHE_TTL_MS);
    if (Number.isFinite(configured) && configured > 0) {
        return configured;
    }
    return PROVIDER_TTL_MS[getBaseProviderType(providerType)] || DEFAULT_TTL_MS;
}

function getColdStartTimeoutMs() {
    const configured = Number(CONFIG.MODEL_CACHE_COLD_START_TIMEOUT_MS);
    if (Number.isFinite(configured) && configured >= 0) {
        return configured;
    }
    return DEFAULT_COLD_START_TIMEOUT_MS;
}

function getBaselineModels(providerType: string): string[] {
    return normalizeModelIds(getProviderModels(providerType));
}

function pickSource(sources: string[]): string {
    let best = CAPABILITY_SOURCE.BASELINE;
    for (const source of sources) {
        if ((SOURCE_PRIORITY[source] || 0) > (SOURCE_PRIORITY[best] || 0)) {
            best = source;
        }
    }
    return best;
}

/**
 * 内存缓存实现（测试与降级使用）
 */
export class MemoryCapabilityStore {
    entries: Map<string, DynamicPayload>;

    constructor(initial: DynamicPayload | null = null) {
        this.entries = new Map();
        if (initial && typeof initial === 'object') {
            const nodes = initial.nodes && typeof initial.nodes === 'object' ? initial.nodes : initial;
            for (const [key, entry] of Object.entries(nodes)) {
                if (entry && typeof entry === 'object') {
                    this.entries.set(key, entry);
                }
            }
        }
    }

    getEntry(key: string): DynamicPayload | null {
        return this.entries.get(key) || null;
    }

    setEntry(key: string, entry: DynamicPayload): void {
        this.entries.set(key, entry);
    }

    deleteEntry(key: string): void {
        this.entries.delete(key);
    }

    allEntries(): DynamicPayload[] {
        return Array.from(this.entries.values());
    }

    toJSON() {
        const nodes: Record<string, DynamicPayload> = {};
        for (const [key, entry] of this.entries.entries()) {
            // 只持久化「成功的非空发现」。
            //
            // 过去判据是 `source === LIVE && !lastError`，但一次上游失败返回空数组
            // 也会被记成 source=LIVE / lastError=null，于是空列表被当成成功落盘，
            // 覆盖掉磁盘上原本正确的模型清单。现在额外要求 models 非空，
            // 失败元数据（含仅有 lastError 的条目）一律只留在内存里。
            const hasModels = Array.isArray(entry?.models) && entry.models.length > 0;
            if (hasModels && entry?.source === CAPABILITY_SOURCE.LIVE && !entry.lastError) {
                nodes[key] = entry;
            }
        }
        return { version: 1, nodes };
    }

    flush(): Promise<unknown> {
        // 内存实现无需落盘
        return Promise.resolve();
    }
}

/**
 * 文件缓存实现（生产使用）
 */
export class FileCapabilityStore extends MemoryCapabilityStore {
    filePath: string;
    _writeChain: Promise<unknown>;

    constructor(filePath: string) {
        super();
        this.filePath = filePath;
        this._writeChain = Promise.resolve();
        this._load();
    }

    _load() {
        try {
            if (!existsSync(this.filePath)) return;
            const parsed: DynamicPayload = JSON.parse(readFileSync(this.filePath, 'utf-8'));
            const nodes: Record<string, DynamicPayload> | null = parsed?.nodes && typeof parsed.nodes === 'object' ? parsed.nodes : null;
            if (!nodes) return;
            for (const [key, entry] of Object.entries(nodes)) {
                if (entry && typeof entry === 'object' && Array.isArray(entry.models)) {
                    this.entries.set(key, entry);
                }
            }
        } catch (caught) { const error = caught as DynamicPayload;
            logger.warn(`[ModelCapability] Failed to load cache ${this.filePath}: ${error.message}`);
        }
    }

    override async flush() {
        this._writeChain = this._writeChain
            .then(() => withFileLock(this.filePath, () => atomicWriteFile(
                this.filePath,
                JSON.stringify(this.toJSON(), null, 2),
                { encoding: 'utf8', mode: 0o600 }
            )))
            .catch((error: unknown) => {
                const err = error as DynamicPayload;
                logger.warn(`[ModelCapability] Failed to persist cache ${this.filePath}: ${err.message}`);
            });
        return this._writeChain;
    }
}

let capabilityStore: MemoryCapabilityStore | null = null;

export function setCapabilityStore(store: MemoryCapabilityStore | null): void {
    capabilityStore = store;
    inFlightRefreshes.clear();
    refreshGenerations.clear();
}

export function resetCapabilityStore() {
    capabilityStore = null;
    inFlightRefreshes.clear();
    refreshGenerations.clear();
}

export function getCapabilityStore(): MemoryCapabilityStore {
    if (capabilityStore) return capabilityStore;

    if (isTestEnv() || process.env.MODEL_CAPABILITY_CACHE_DISABLED === '1') {
        capabilityStore = new MemoryCapabilityStore();
    } else {
        capabilityStore = new FileCapabilityStore(getCacheFilePath());
    }
    return capabilityStore;
}

/**
 * 计算节点选择集。
 *
 * - supportedModels 缺失：跟随上游候选全选；
 * - supportedModels 为数组：保留显式选择，并自动吸收相对上次候选快照的新模型；
 * - 结果始终与当前候选集取交集，确保节点候选只与上游 model_list 一致。
 */
function resolveSelectedModels(
    nodeConfig: DynamicPayload,
    candidateModels: string[]
): { selectedModels: string[]; selectionMode: 'all' | 'explicit' } {
    if (!Array.isArray(nodeConfig?.supportedModels)) {
        return {
            selectedModels: candidateModels,
            selectionMode: 'all'
        };
    }

    const supportedModels = getConfiguredSupportedModels(nodeConfig);
    const baselineModels = Array.isArray(nodeConfig?.supportedModelsBaseline)
        ? normalizeModelIds(nodeConfig.supportedModelsBaseline)
        : candidateModels;
    const baselineSet = new Set(baselineModels);
    const candidateSet = new Set(candidateModels);
    const newModels = Array.from(candidateSet.difference(baselineSet));
    const mergedCandidates = new Set([...supportedModels, ...newModels]);
    const selectedModels = normalizeModelIds(Array.from(mergedCandidates.intersection(candidateSet)));

    return {
        selectedModels,
        selectionMode: 'explicit'
    };
}

/**
 * 解析单个节点的模型能力（同步，不发起网络请求）。
 */
export function resolveNodeCapability(providerType: string, nodeConfig: DynamicPayload = {}): DynamicPayload {
    const key = capabilityKey(providerType, nodeConfig);
    const entry = getCapabilityStore().getEntry(key);
    const dynamic = isDynamicProvider(providerType);

    let candidateModels: string[] = [];
    let source = CAPABILITY_SOURCE.BASELINE;
    let fetchedAt = 0;
    let known = false;

    // 只有「真的拿到模型」才算可靠发现。
    //
    // 关键：4 个动态 provider（antigravity / codex / trae / zed）在上游失败时
    // **不抛异常**，而是返回各自已空的 fallback 数组；它们的静态基线在本版本也已清空。
    // 若把「空数组 + fetchedAt>0」当成可靠发现，就会得到 known=true / candidateModels=[]，
    // 于是路由守卫（nodeSupportsModel）开始拒绝一切模型，整组节点变不可用。
    //
    // 判据只看 models 是否非空：fetchedAt 描述的是「新鲜度」（进 stale 计算），
    // 不是「可用性」。因此 fetchedAt=0 但带 last-known 模型的旧条目仍然可用，
    // 只是会被标记 stale 并触发后台刷新。
    const hasUsableDiscovery = Boolean(entry)
        && Array.isArray(entry?.models)
        && (entry?.models.length ?? 0) > 0;

    if (hasUsableDiscovery && entry) {
        candidateModels = normalizeModelIds(entry.models || []);
        source = entry.source || CAPABILITY_SOURCE.LIVE;
        fetchedAt = entry.fetchedAt || 0;
        known = true;
    } else {
        candidateModels = getBaselineModels(providerType);
        source = dynamic ? CAPABILITY_SOURCE.BASELINE : CAPABILITY_SOURCE.STATIC;
        // 没有发现记录时不做路由守卫：静态 provider 的别名/映射可能在 resolver 之外处理，
        // 动态 provider 也需要放行新模型，避免基线误拦截。
        known = false;
    }

    const { selectedModels, selectionMode } = resolveSelectedModels(nodeConfig, candidateModels);
    const ttl = getTtlMs(providerType);
    // 旧版缓存只有模型 ID，或元数据缺少 support_images；动态 provider 需要重新发现一次以补齐 /v1/models 字段。
    const entryMetadata = (entry?.modelMetadata || {}) as Record<string, unknown>;
    const metadataMissing = Boolean(entry) && dynamic && (
        entry?.modelMetadata === undefined
        || Object.values(entryMetadata).some((metadata) => (
            metadata !== null
            && typeof metadata === 'object'
            && !Object.hasOwn(metadata, 'support_images')
        ))
    );
    const stale = entry
        ? (Boolean(entry.lastError) || metadataMissing || (Date.now() - fetchedAt) > ttl)
        : dynamic;

    return {
        key,
        uuid: nodeConfig?.uuid || null,
        models: selectedModels,
        candidateModels,
        selectedModels,
        selectionMode,
        source,
        fetchedAt,
        stale,
        known,
        entry,
        modelMetadata: entry?.modelMetadata || {}
    };
}

/**
 * 解析一个 providerType 下所有节点的能力（同步）。
 *
 * 分组最终集 = 活跃节点选择集的并集 ∪ 该分组的自定义模型。
 * 已知能力的节点优先，避免“无能力节点”的静态基线污染实时列表。
 */
export function resolveProviderCapability(providerType: string, nodes: unknown[] = [], options: DynamicPayload = {}): DynamicPayload {
    const { includeUnhealthy = false } = options;
    const configs = (Array.isArray(nodes) ? (nodes as DynamicPayload[]) : [])
        .map((node: DynamicPayload) => node?.config || node)
        .filter(Boolean)
        .filter((config: DynamicPayload) => !config.isDisabled)
        .filter((config: DynamicPayload) => includeUnhealthy || config.isHealthy !== false);

    const nodeCapabilities = configs.map((config: DynamicPayload): DynamicPayload => ({
        ...resolveNodeCapability(providerType, config),
        config
    }));

    const knownCapabilities = nodeCapabilities.filter((capability: DynamicPayload) => capability.known);
    const contributors = knownCapabilities.length > 0 ? knownCapabilities : nodeCapabilities;

    const modelSet = new Set<string>();
    for (const capability of contributors) {
        for (const model of capability.selectedModels) {
            modelSet.add(model);
        }
    }

    // 分组没有任何活跃节点时不暴露任何模型（含自定义模型），避免出现“列表可见但无人可服务”
    const customModels = contributors.length > 0
        ? getCustomModelIdsForProvider(CONFIG.customModels, providerType)
        : [];
    for (const model of customModels) {
        modelSet.add(model);
    }

    const models = Array.from(modelSet).sort((a: string, b: string) => a.localeCompare(b));
    // 聚合各节点元数据，只保留最终集中可见的模型；多节点字段互补。
    const modelMetadata: Record<string, ModelMetadata> = {};
    for (const capability of contributors) {
        const entries = (capability.modelMetadata || {}) as Record<string, ModelMetadata>;
        for (const [modelId, metadata] of Object.entries(entries)) {
            if (!modelSet.has(modelId)) continue;
            modelMetadata[modelId] = mergeModelMetadata(modelMetadata[modelId], metadata);
        }
    }
    const fetchedAt = contributors.reduce((max: number, capability: DynamicPayload) => Math.max(max, capability.fetchedAt || 0), 0);
    const stale = contributors.length > 0 ? contributors.every((capability: DynamicPayload) => capability.stale) : true;

    return {
        models,
        nodes: nodeCapabilities,
        customModels,
        modelMetadata,
        selectionMode: contributors.length > 0 && contributors.every((capability: DynamicPayload) => capability.selectionMode === 'explicit')
            ? 'explicit'
            : 'all',
        source: pickSource(contributors.map((capability: DynamicPayload) => String(capability.source))),
        fetchedAt,
        stale,
        known: knownCapabilities.length > 0
    };
}

/**
 * 判断一个错误是否属于「凭据/鉴权失效」，用于决定要不要立刻把节点标红。
 *
 * 刻意不用裸词匹配：早先的实现是
 *   /\b(401|403)\b/i || /\b(...|credentials|Token|OAuth)\b/i || code === 'ENOENT'
 * 结果 `model token budget exceeded`、`Daily OAuth quota exhausted` 这类
 * **限流/业务错误**也会被判成鉴权失效，于是被 markProviderUnhealthyImmediately
 * 永久标红（而红条正是控制台新增的 UI，用户直接看到）。限流应当走 429 冷却，
 * 不该升级成「凭据坏了」。
 *
 * 这里改成两类可靠信号：
 *   1. 结构化状态码 401 / 403（上游真的拒了凭据）；
 *   2. 明确的鉴权错误短语（整词匹配，且排除限流语境）。
 */
const CREDENTIAL_ERROR_PHRASES = [
    'unauthorized',
    'forbidden',
    'invalid api key',
    'invalid_api_key',
    'incorrect api key',
    'invalid token',
    'invalid access token',
    'expired token',
    'token expired',
    'access denied',
    'accessdenied',
    'authentication failed',
    'authenticationerror',
    'not authenticated',
    'credentials not found',
    'no credentials',
    'permission denied',
    'oauth token has been revoked',
    'invalid_grant',
    'invalid_client'
];

/** 出现这些词说明是配额/限流，不是凭据失效 —— 不应把节点标红 */
const QUOTA_HINTS = ['quota', 'rate limit', 'ratelimit', 'too many requests', 'throttl', 'budget', 'capacity'];

export function isCredentialFailure(error: unknown, message?: string | null): boolean {
    const record = (error ?? {}) as DynamicPayload;
    const text = String(message ?? record.message ?? '').toLowerCase();

    if (QUOTA_HINTS.some((hint) => text.includes(hint))) return false;

    // 结构化状态码优先：axios 的 response.status、以及各 provider 透传的 status/code
    const status = Number(record.response?.status ?? record.status ?? 0);
    if (status === 401 || status === 403) return true;

    if (record.code === 'ENOENT') return true;

    return CREDENTIAL_ERROR_PHRASES.some((phrase) => text.includes(phrase));
}

/**
 * 路由守卫：判断一个节点是否支持目标模型。
 * - 节点没有可靠发现结果时不做守卫（保持既有行为，避免阻断新模型）；
 * - 有发现结果时，支持 -high / -thinking 后缀兼容。
 */
export function nodeSupportsModel(capability: DynamicPayload | null | undefined, model: unknown, models: string[] | null = null): boolean {
    if (!capability || !capability.known) return true;
    const requested = String(model || '').replace(/^models\//, '');
    if (!requested) return true;
    const candidates = new Set([
        requested,
        requested.replace(/^models\//, ''),
        `${requested}-high`,
        `${requested}-thinking`
    ]);
    const modelList: string[] = Array.isArray(models) ? models : capability.models;
    return modelList.some((item: string) => candidates.has(item));
}

function isBackgroundRefreshEnabled() {
    if (process.env.MODEL_CAPABILITY_BACKGROUND_REFRESH === '0') return false;
    return !isTestEnv();
}

const inFlightRefreshes = new Map<string, Promise<DynamicPayload | null>>();
const refreshGenerations = new Map<string, number>();

function bumpRefreshGeneration(key: string): number {
    const next = (refreshGenerations.get(key) ?? 0) + 1;
    refreshGenerations.set(key, next);
    // 配置已保存变更：作废旧在途任务，避免后续强刷复用旧配置/旧 adapter 的 Promise
    inFlightRefreshes.delete(key);
    return next;
}

async function resolveAdapterForNode(providerType: string, nodeConfig: DynamicPayload, globalConfig: DynamicPayload | null, transient = false): Promise<DynamicPayload> {
    const { getServiceAdapter, createTransientServiceAdapter } = await import('./adapter.ts');
    const config: DynamicPayload = {
        ...(globalConfig || CONFIG),
        ...(nodeConfig || {}),
        MODEL_PROVIDER: providerType
    };
    delete config.providerPools;
    return transient ? createTransientServiceAdapter(config) : getServiceAdapter(config);
}

/**
 * 刷新意图。
 *
 * 之前用布尔 `force` 同时表达两件事，导致「刷新是否穿透失败退避」这个语义被反着用：
 * 读路径为了拿到新鲜数据一律传 `force: true`，于是 `nextRefreshAt` 退避永远被绕过——
 * 失败节点会因为每次 `/v1/models` 都被迫再打一次上游，进而再次失败，
 * 形成「失败 → 永久 stale → 每次读列表都重刷 → 再失败」的闭环。
 *
 * 这里把意图显式化，只有用户主动点「刷新上游模型」才是 `force`：
 * - `respect-backoff`：常规刷新（读路径 / 定时 / 启动预热）。退避期内直接返回既有条目，不打上游。
 * - `force`：用户显式要求重新发现。无视退避，同时穿透 adapter 自身的模型列表缓存。
 *
 * 为什么不保留 `cache-only` / `if-stale` 两个额外档位：`refreshNodeCapability` 只有在
 * 调用方已经判定「需要刷新」时才会被调用（`resolveProviderCapabilityWithRefresh` 与
 * `ensureProviderCapability` 都在 `!known || stale` 时才进来），所以「是否该刷」
 * 由调用方决定，「退避期内是否允许打上游」才是本函数唯一的第二决策点。
 */
export type RefreshIntent = 'respect-backoff' | 'force';

interface RefreshNodeOptions extends DynamicPayload {
    intent?: RefreshIntent;
    reason?: string;
    globalConfig?: DynamicPayload;
    adapter?: DynamicPayload | null;
    dryRun?: boolean;
}

/**
 * 刷新单个节点的模型能力（异步，单飞 + 退避）。
 */
export async function refreshNodeCapability(
    providerType: string,
    nodeConfig: DynamicPayload,
    options: RefreshNodeOptions = {}
): Promise<DynamicPayload | null> {
    const {
        intent = 'respect-backoff',
        reason = 'manual',
        globalConfig = CONFIG,
        adapter = null,
        // 只读探测：不写能力缓存、不动节点健康状态、不落盘。
        // 控制台的「检查模型」用的是**尚未保存的草稿配置**，它的 uuid 与线上节点相同，
        // 因此绝不能走正常写入路径：用户在表单里打错一个凭据路径还没来得及保存，
        // 线上节点的能力缓存就会被覆写、健康状态被标红。
        dryRun = false
    } = options;

    if (!providerType || !nodeConfig || nodeConfig.isDisabled) {
        return null;
    }
    if (!isDynamicProvider(providerType) && !usesManagedModelList(providerType)) {
        return null;
    }

    const key = capabilityKey(providerType, nodeConfig);
    const store = getCapabilityStore();
    const existing = store.getEntry(key);
    const now = Date.now();

    // 退避期内直接返回既有条目：不打上游、不改状态。
    // 这是修复「失败节点被自身轮询打爆」的唯一闸门，读路径必须走这里。
    if (intent !== 'force' && existing?.nextRefreshAt && existing.nextRefreshAt > now) {
        return existing;
    }
    if (!dryRun && inFlightRefreshes.has(key)) {
        return inFlightRefreshes.get(key) ?? null;
    }

    const myGeneration = refreshGenerations.get(key) ?? 0;
    const isStaleRun = () => getCapabilityStore() !== store || (refreshGenerations.get(key) ?? 0) !== myGeneration;

    const refreshPromise = (async () => {
        let transientAdapter: { dispose?: () => unknown } | null = null;
        try {
            let resolvedAdapter = adapter;
            if (!resolvedAdapter) {
                resolvedAdapter = await resolveAdapterForNode(providerType, nodeConfig, globalConfig, dryRun);
                if (dryRun) {
                    transientAdapter = resolvedAdapter;
                }
            }
            if (!resolvedAdapter || typeof resolvedAdapter.getNodeAvailableModels !== 'function') {
                return existing;
            }

            // adapter 的 force 与能力层的退避是两回事：前者控制它自己的模型列表缓存，
            // 只有能力层决定「穿透退避」时才连带穿透，否则会绕过 adapter 缓存造成额外上游压力。
            const result = await resolvedAdapter.getNodeAvailableModels(intent === 'force');
            if (!Array.isArray(result)) {
                return existing;
            }

            const normalizedModels = normalizeModelIds(result);

            // 空结果一律视为「本次发现失败」，绝不写进缓存、更不能落盘。
            //
            // 上游失败时四个动态 provider 都返回空数组而非抛错（见 resolveNodeCapability
            // 里的说明），所以「空数组」在过去会被记成 source=live / lastError=null 的
            // 成功发现，把磁盘上原本正确的模型清单覆盖成 []，并且因为 stale=false
            // 连后台刷新都不再触发，只能等 TTL 过期才自愈。
            // 这里改为走失败分支：保留既有良好条目，只累加失败计数与退避。
            if (normalizedModels.length === 0) {
                throw new Error('上游返回了空的模型列表');
            }

            let rawMetadata: unknown = null;
            if (typeof resolvedAdapter.getNodeModelMetadata === 'function') {
                try {
                    rawMetadata = await resolvedAdapter.getNodeModelMetadata();
                } catch (error) {
                    logger.debug(`[ModelCapability] ${key} metadata fetch failed: ${(error as Error).message}`);
                }
            }

            const entry: DynamicPayload = {
                providerType,
                uuid: nodeConfig.uuid || null,
                models: normalizedModels,
                modelMetadata: normalizeModelMetadataMap(rawMetadata, new Set(normalizedModels)),
                fetchedAt: Date.now(),
                source: CAPABILITY_SOURCE.LIVE,
                lastError: null,
                consecutiveFailures: 0,
                nextRefreshAt: 0
            };
            // 只读探测：结果直接返回给调用方（控制台渲染候选模型下拉），
            // 不写缓存、不落盘、不改节点健康状态。
            if (dryRun) {
                logger.debug(`[ModelCapability] ${key} dry-run probe: ${entry.models.length} models (${reason})`);
                return entry;
            }
            if (isStaleRun()) {
                logger.debug(`[ModelCapability] ${key} discarded stale refresh result (${reason})`);
                return getCapabilityStore().getEntry(key);
            }
            store.setEntry(key, entry);
            await store.flush();
            logger.info(`[ModelCapability] ${key} refreshed: ${entry.models.length} models (${reason})`);
            const poolManager = getProviderPoolManager();
            if (poolManager && nodeConfig.uuid && entry.models.length > 0) {
                const node = (poolManager as DynamicPayload)._findProvider?.(providerType, nodeConfig.uuid);
                if (node && (!node.config.isHealthy || node.config.lastErrorMessage)) {
                    // 仅同步健康状态，不动 usageCount / lastUsed（见 syncProviderIdentity 注释）
                    poolManager.syncProviderIdentity?.(providerType, nodeConfig.uuid);
                }
            }
            return entry;
        } catch (caught) { const error = caught as DynamicPayload;
            if (dryRun) {
                const probeError = {
                    ...(existing || {
                        providerType,
                        uuid: nodeConfig.uuid || null,
                        models: [],
                        fetchedAt: 0,
                        source: CAPABILITY_SOURCE.PERSISTED
                    }),
                    lastError: error.message || 'Unknown error'
                };
                logger.debug(`[ModelCapability] ${key} dry-run probe failed: ${probeError.lastError}`);
                return probeError;
            }
            if (isStaleRun()) {
                logger.debug(`[ModelCapability] ${key} ignored stale refresh error (${reason}): ${error.message || 'Unknown error'}`);
                return getCapabilityStore().getEntry(key);
            }
            // 读取最新 store 条目再叠加失败元数据，避免旧快照覆盖并发写入的新 baseline
            const latestExisting = store.getEntry(key) || existing;
            const consecutiveFailures = (latestExisting?.consecutiveFailures || 0) + 1;
            const backoffMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, consecutiveFailures - 1));
            // 关键：失败时**保留**已有的良好发现（models / fetchedAt / source 全部沿用），
            // 只叠加失败元数据。否则一次瞬时网络抖动就会把磁盘上正确的模型清单抹成空，
            // 导致该节点在 TTL 到期前一直被路由守卫拒绝。
            const failureEntry = {
                ...(latestExisting || {
                    providerType,
                    uuid: nodeConfig.uuid || null,
                    models: [],
                    fetchedAt: 0,
                    source: CAPABILITY_SOURCE.PERSISTED
                }),
                lastError: error.message || 'Unknown error',
                consecutiveFailures,
                nextRefreshAt: Date.now() + backoffMs
            };
            store.setEntry(key, failureEntry);
            logger.warn(`[ModelCapability] ${key} refresh failed (attempt ${consecutiveFailures}), next in ${Math.round(backoffMs / 1000)}s: ${failureEntry.lastError}`);
            const poolManager = getProviderPoolManager();
            if (poolManager && nodeConfig?.uuid && isCredentialFailure(error, error.message)) {
                poolManager.markProviderUnhealthyImmediately(providerType, nodeConfig, error.message || 'Capability refresh failed');
            }
            return failureEntry;
        } finally {
            await transientAdapter?.dispose?.();
            if (!dryRun && inFlightRefreshes.get(key) === refreshPromise) {
                inFlightRefreshes.delete(key);
            }
        }
    })();

    if (!dryRun) {
        inFlightRefreshes.set(key, refreshPromise);
    }
    return refreshPromise;
}

interface SyncSavedCapabilityOptions {
    globalConfig?: GlobalConfigLike;
    adapter?: {
        getNodeAvailableModels?: (force?: boolean) => Promise<string[] | null>;
        getNodeModelMetadata?: () => Promise<Record<string, ModelMetadata> | null>;
    } | null;
    waitForRefresh?: boolean;
}

/**
 * 节点配置保存后同步能力缓存。
 * 先用随表单提交的 supportedModelsBaseline 立即收敛本地缓存，避免保存接口阻塞在网络探测上；
 * 启用节点再异步触发后台强刷以补齐最新上游模型与 modelMetadata。
 */
export async function syncSavedNodeCapability(
    providerType: string,
    nodeConfig: ProviderConfig,
    options: SyncSavedCapabilityOptions = {}
): Promise<void> {
    if (!providerType || !nodeConfig) return;
    if (!isDynamicProvider(providerType) && !usesManagedModelList(providerType)) return;

    const { globalConfig = CONFIG, adapter = null, waitForRefresh = false } = options;
    const key = capabilityKey(providerType, nodeConfig);
    // 节点配置已保存更新，递增代数并清理旧在途任务，确保后续强刷使用新配置且不被旧请求覆盖
    bumpRefreshGeneration(key);

    const baselineModels = Array.isArray(nodeConfig.supportedModelsBaseline)
        ? normalizeModelIds(nodeConfig.supportedModelsBaseline)
        : [];
    if (baselineModels.length > 0) {
        const store = getCapabilityStore();
        const existing = store.getEntry(key);
        const existingModels = normalizeModelIds(existing?.models || []);
        const changed = !existing
            || existingModels.length !== baselineModels.length
            || existingModels.some((model, index) => model !== baselineModels[index]);

        if (changed) {
            const allowed = new Set(baselineModels);
            const filteredMetadata: Record<string, ModelMetadata> = {};
            const rawMetadata = (existing?.modelMetadata || {}) as Record<string, ModelMetadata>;
            for (const [modelId, metadata] of Object.entries(rawMetadata)) {
                if (allowed.has(modelId)) {
                    filteredMetadata[modelId] = metadata;
                }
            }
            const hasNewModelsWithoutMetadata = baselineModels.some(
                (modelId) => !Object.hasOwn(filteredMetadata, modelId)
            );
            // 此前失败占位条目（models=[] 且 source='persisted'）被新 baseline 替换后应提升为 LIVE，
            // 否则 MemoryCapabilityStore.toJSON() 会跳过持久化导致重启或失败后丢失新列表。
            const source = existingModels.length > 0 && existing?.source
                ? existing.source
                : CAPABILITY_SOURCE.LIVE;

            store.setEntry(key, {
                ...(existing || {}),
                providerType,
                uuid: nodeConfig.uuid || null,
                models: baselineModels,
                modelMetadata: filteredMetadata,
                fetchedAt: hasNewModelsWithoutMetadata ? 0 : (existing?.fetchedAt || 0),
                source,
                lastError: null,
                consecutiveFailures: 0,
                nextRefreshAt: 0
            });
            await store.flush();
            logger.info(`[ModelCapability] ${key} aligned with saved baseline: ${baselineModels.length} models`);
        }
    }

    if (nodeConfig.isDisabled || (!adapter && !isBackgroundRefreshEnabled())) {
        return;
    }

    const refreshTask = refreshNodeCapability(providerType, nodeConfig, {
        intent: 'force',
        reason: 'node-updated',
        globalConfig,
        ...(adapter ? { adapter } : {})
    }).catch((error: unknown) => {
        logger.warn(`[ModelCapability] Background refresh after saving ${providerType}:${nodeConfig.uuid || 'default'} failed: ${(error as Error).message}`);
        return null;
    });

    if (waitForRefresh) {
        await refreshTask;
    } else {
        void refreshTask;
    }
}

/**
 * 刷新一个 providerType 下所有启用节点。
 */
export async function refreshProviderCapabilities(
    providerType: string,
    nodes: unknown[] = [],
    options: DynamicPayload = {}
): Promise<Array<DynamicPayload | null>> {
    if (!isBackgroundRefreshEnabled() && !options.adapter) {
        return [];
    }
    const configs = (Array.isArray(nodes) ? (nodes as DynamicPayload[]) : [])
        .map((node: DynamicPayload) => node?.config || node)
        .filter(Boolean)
        .filter((config: DynamicPayload) => !config.isDisabled);

    const results = await Promise.allSettled(
        configs.map((config: DynamicPayload) => refreshNodeCapability(providerType, config, options))
    );
    return results.map((result) => result.status === 'fulfilled' ? result.value : null);
}

/**
 * 读取能力，并在 stale / 冷启动时触发后台刷新。
 * 读路径本身不阻塞。
 */
export function resolveProviderCapabilityWithRefresh(providerType: string, nodes: unknown[] = [], options: DynamicPayload = {}): DynamicPayload {
    const capability = resolveProviderCapability(providerType, nodes, options);
    if (isBackgroundRefreshEnabled() && (!capability.known || capability.stale)) {
        // 读路径只在「已知但过期」时补刷，且必须遵守退避：
        // 传 force 会让退避失效，失败节点因此被每次模型列表请求反复打上游。
        refreshProviderCapabilities(providerType, nodes, {
            ...options,
            intent: 'respect-backoff',
            reason: options.reason || 'read-through'
        }).catch((error: unknown) => {
            const err = error as DynamicPayload;
            logger.debug(`[ModelCapability] Background refresh for ${providerType} failed: ${err.message}`);
        });
    }
    return capability;
}

/**
 * 冷启动场景：在有限时间内等待一次刷新，然后返回能力。
 * 仅建议在启动预热或显式刷新接口中使用，普通读路径使用 resolveProviderCapabilityWithRefresh。
 */
export async function ensureProviderCapability(providerType: string, nodes: unknown[] = [], options: DynamicPayload = {}): Promise<DynamicPayload> {
    const capability = resolveProviderCapability(providerType, nodes, options);
    if (capability.known) {
        if (capability.stale) {
            refreshProviderCapabilities(providerType, nodes, { ...options, intent: 'respect-backoff', reason: options.reason || 'refresh' })
                .catch(() => {});
        }
        return capability;
    }

    const timeoutMs = Number.isFinite(Number(options.timeoutMs))
        ? Number(options.timeoutMs)
        : getColdStartTimeoutMs();

    if (timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
            refreshProviderCapabilities(providerType, nodes, { ...options, intent: 'respect-backoff', reason: options.reason || 'cold-start' }),
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, timeoutMs);
                if (timer.unref) timer.unref();
            })
        ]).catch(() => {});
        if (timer) clearTimeout(timer);
    }

    return resolveProviderCapability(providerType, nodes, options);
}

function getProviderNodeEntries(providerPoolManager: DynamicPayload | null | undefined): Array<[string, DynamicPayload[]]> {
    return (Object.entries(providerPoolManager?.providerStatus || {}) as Array<[string, DynamicPayload[]]>)
        .filter(([, nodes]) => Array.isArray(nodes) && nodes.length > 0);
}

/**
 * 刷新号池中所有 providerType 的启用节点（启动预热与定时任务共用）。
 */
export async function warmProviderCapabilities(providerPoolManager: DynamicPayload | null | undefined, options: DynamicPayload = {}): Promise<void> {
    const { intent = 'respect-backoff', reason = 'startup' } = options;
    const entries = getProviderNodeEntries(providerPoolManager);
    await Promise.allSettled(entries.map(([providerType, nodes]) =>
        refreshProviderCapabilities(providerType, nodes, { ...options, intent, reason })
    ));
}

let capabilityRefreshTimer: ReturnType<typeof setInterval> | null = null;

/**
 * 启动周期性模型能力刷新。
 * 与健康检查解耦，默认 15 分钟；测试环境自动禁用。
 */
export function startCapabilityRefreshLoop(providerPoolManager: DynamicPayload | null | undefined): ReturnType<typeof setInterval> | null {
    stopCapabilityRefreshLoop();
    if (!isBackgroundRefreshEnabled()) return null;

    const configured = Number(CONFIG.MODEL_CACHE_REFRESH_INTERVAL_MS);
    const intervalMs = Number.isFinite(configured) && configured > 0
        ? configured
        : 15 * 60 * 1000;

    capabilityRefreshTimer = setInterval(() => {
        // 定时任务本身已经是「周期性重试」，再传 force 会让单节点退避彻底失效。
        warmProviderCapabilities(providerPoolManager, { intent: 'respect-backoff', reason: 'scheduled' })
            .catch((error: unknown) => logger.debug(`[ModelCapability] Scheduled refresh failed: ${(error as DynamicPayload).message}`));
    }, intervalMs);
    if (capabilityRefreshTimer.unref) capabilityRefreshTimer.unref();
    return capabilityRefreshTimer;
}

export function stopCapabilityRefreshLoop() {
    if (capabilityRefreshTimer) {
        clearInterval(capabilityRefreshTimer);
        capabilityRefreshTimer = null;
    }
}

