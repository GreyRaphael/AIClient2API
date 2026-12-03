# AIClient-2API 发布说明 (v8.9.8)

> ## 🧹 运行时内存/句柄泄漏治理与节点保存能力同步优化
>
> **版本重点**：修复 Node 26 下 `AbortSignal.any()` 监听器未解绑导致的请求级内存永久泄漏与日志流文件描述符泄漏；同步优化 WebUI 保存提供商节点时的能力缓存收敛与异步强刷，消除保存按钮阻塞延迟与模型列表回退旧缓存的问题。

---

## ⚠️ 升级与兼容性说明

- **运行时要求**：Node.js >= 26.0.0（与 v8.9.x 系列一致）。
- **兼容性**：无破坏性 HTTP API 或配置文件变更，可直接从 v8.9.x 平滑升级。

---

## 一、运行时内存与句柄泄漏修复

1. **修复 `AbortSignal.any()` 组合信号监听器强引用泄漏**
   - 在 `src/handlers/stream-lifecycle.ts` 的 `createStreamAbortScope` 中，将 `combinedSignal.removeEventListener('abort', onAbort)` 移至 `!isFirstFrame` 判断之前执行。
   - 首帧与重试帧在 `detach()` / `using` 作用域退出时均会卸载组合信号上的 `abort` 监听器，防止正常结束的请求被 Node 内部 `gcPersistentSignals` 长期强引用并连带滞留 `res` / `req` / 请求体数据。

2. **立即释放请求体解析原始分片**
   - 在 `src/utils/common.ts` 的 `getRequestBody` 中，于 `fail`、`rejectTooLarge` 以及 `end`（含 `finally` 兜底）阶段及时执行 `chunks.length = 0`，避免 `req` 闭包长期持有请求体原始 `Buffer[]`。

3. **修复日志流重载与模式切换时的文件描述符泄漏**
   - 在 `src/utils/logger.ts` 的 `Logger.initialize` 与 `Logger.initializeFileLogging` 中统一通过 `this.close()` 关闭旧写入流并置空引用，确保 WebUI 重载配置或切换至 `console` / `none` 模式时及时释放旧 fd。

---

## 二、节点保存能力缓存同步与非阻塞优化

1. **立即按基线收敛本地缓存 + 后台异步强刷**
   - 在 `src/providers/model-capability.ts` 新增 `syncSavedNodeCapability`，并在 `src/ui-modules/provider-api.ts` 的 `handleUpdateProvider` 保存节点后调用：
     - 保存落盘后优先按表单提交的 `supportedModelsBaseline` 立即同步本地能力缓存并裁剪元数据，避免刷新上游模型后回退旧列表；
     - 将启用节点的 `refreshNodeCapability` 改为后台异步执行，彻底消除前端保存按钮等待上游强刷的阻塞延迟。

---

## 三、验证结果

| 检查项 | 结果 |
|---|---|
| `node scripts/check-imports.mjs` | 150 个文件全部通过 |
| `SMOKE_SERVER=1 npm run test:runtime` | 模块图加载与服务 `/health` 冒烟通过 |
| 能力缓存与泄漏治理专项单测（5 个测试文件） | **56 / 56 通过**（含 `WeakRef` + GC 回收与 `WriteStream` 关闭回归） |
| 后端核心单元测试（`npm test`） | **1044 通过**（WebUI 与完整门禁由 GitHub Actions CI 自动执行） |

---

**完整变更明细**：见 [CHANGELOG.md](https://github.com/GreyRaphael/AIClient2API/blob/main/CHANGELOG.md)
