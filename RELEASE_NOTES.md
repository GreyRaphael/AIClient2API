# AIClient-2API 发布说明 (v8.9.9)

> ## 🛡️ 全仓稳定性、计费结算一致性、资源回收与接口安全系统性加固
>
> **版本重点**：围绕真实生产运行稳定性完成 P0 / P1 / P2 三阶段系统性加固，集中解决计费结算竞态与空白 `dailyTokenCap` 误封、流式心跳/SSE 死连接与 OAuth 回调资源泄漏、TLS Sidecar 连接与参数透传缺陷、SQLite/文件锁/日志轮转可靠性，以及多协议流式转换与 WebUI 并发边界问题。

---

## ⚠️ 升级与兼容性说明

- **运行时要求**：Node.js >= 26.0.0（与 v8.9.x 系列一致）。
- **兼容性**：无破坏性 HTTP API 或配置文件结构变更，可直接从 v8.9.x 平滑升级。

---

## 一、核心修复概览

1. **计费结算、配额与路由管线可靠性（Batch P0 + 能力竞态治理）**
   - 修正 `request-pipeline.ts`、`unary-handler.ts` 与 `reservation.ts` 的结算时序与 `finally` 收口，消除 `res.end()` 与 `logConversation` 之间的双倍结算竞态，并增加 `pendingUsage` 懒清理与重试断连中止守卫；跨协议回退按赢家模型与协议重建请求体并准确计费。
   - 修复新建/更新 Key 套餐时空白 `dailyTokenCap` 被转为 `0` 导致不可用的问题；消除 Key 与模型维度速率（QPS/RPM/TPS）双倍统计及 `dirtyKeys` 落盘丢失隐患。
   - 引入 `refreshGenerations` 刷新代数与 `dryRun` 隔离，避免旧能力强刷回写覆盖新保存基线。

2. **管理接口安全、SSE 广播与原子更新保障（Batch P0）**
   - 强化 `provider-api` 响应与广播脱敏、`upload-config-api` 敏感文件与符号链接逃逸防护、`access-api` `NO_STORE_HEADERS`、`oauth-api` 活跃 OAuth 端口白名单校验与禁止重定向、`auth.ts` `timingSafeEqual` 长度守卫，以及 `update-api` 并发锁、超时控制与 `.update_temp/_backup` 失败回滚。
   - 修复 `event-broadcast` 死连接修剪/重复 hook 注册与 `system-api` 日志下载流泄漏。

3. **TLS Sidecar、生命周期收口与基础设施工具加固（Batch P1）**
   - Go `tls-sidecar` 增加 H2 并发连接去重、H1 禁用复用、`rtCache` 容量上限回收与 `CONNECT` 状态行/超时严格校验；Node 侧补齐 `config.params`（如 `?alt=sse`）透传至 `X-Target-Url` 及重启定时器清理。
   - 完善 `api-server-core`、`health-check-scheduler`、`master-core`、`provider-pool-manager`、`codex-oauth` / `zed-oauth`、`key-db` / `stats-db` / `usage-cache` 的优雅停机资源释放、陈旧池适配器驱逐、移除节点等待者拒绝、32 位定时器上限钳位与 SQLite 初始化句柄清理。
   - 修复 `proxy-utils` `agentCache` 256 上限 LRU 驱逐、`file-lock` 映射清理与 `fd === 0` 守卫、`logger` 轮转异常重开流与清理容错。

4. **多协议转换细节与 WebUI 边界修复（Batch P2）**
   - 修复 `OpenAIConverter`、`ClaudeConverter`、`OpenAIResponsesConverter`、`CodexConverter`、`GeminiConverter`、`ResponsesSseEmitter` 及 `claude-core`/`trae-core`/`zed-core` 中的多行 SSE 解析、状态码透传、块索引重置、Done 后重开归档与估算/签名边界问题；加固 `provider-config-linker` 路径前缀校验与锁内读改写。
   - 完善 `scripts/subset-fontawesome.mjs --check` 纯内存非改写校验，并修复前端 `api.js`、`sse.js`、`playground/service.js`、`useSecretReveal.js`、`ProviderManagerModal.js`、`config-model.js` 与 `toast.js` 并发竞态、资源取消与参数校验问题。

---

## 二、验证结果

| 检查项 | 结果 |
|---|---|
| `npm run check:imports` | 150 个文件全部通过 |
| `SMOKE_SERVER=1 npm run test:runtime` | 模块图加载与服务 `/health` 冒烟通过 |
| `npm run gen:webui-html:check` | WebUI HTML 外壳与真源一致 |
| `npm run vendor:fa:check` | Font Awesome 6.7.2（126 图标）一致且工作区干净 |
| `tls-sidecar` Go 校验（`go vet ./...` & `go test -v -race ./...`） | `ok tls-sidecar`（3 组 / 6 项竞态检测全部通过） |
| 后端核心单元测试（`npm test`） | **1139 通过**（7 个依赖未安装 `preact` 开发依赖的前端套件及 `typecheck` 等完整门禁由 GitHub Actions CI 自动执行） |

---

**完整变更明细**：见 [CHANGELOG.md](https://github.com/GreyRaphael/AIClient2API/blob/main/CHANGELOG.md)
