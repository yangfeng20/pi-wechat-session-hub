# 配置与安全

[返回首页](../../README.md) · [场景示例](examples.md)

## 独立定时任务

可在 Hub 私有数据目录配置单次、每日或每周任务. 到点新建独立后台会话, 不切换微信当前会话. 微信发送 `/task list` 查看任务, `/task run <任务ID>` 单独运行一次, 不影响定时计划. 默认不启用, 详见[独立任务配置与恢复](../decisions/independent-tasks.md).

## 配置

默认配置位置:

```text
%USERPROFILE%\.pi\agent\wechat-session-manager.json
```

如果设置了 `PI_CODING_AGENT_DIR`, 配置保存在该目录下的 `wechat-session-manager.json`. 首次在 Pi TUI 执行 `/wx start` 时, Hub 会自动创建缺省配置并初始化当前 session 的授权根和项目记录. `allowedProjectRoots` 是安全边界, 一个根目录覆盖其子目录. 授权范围内的当前 Pi session 会按 cwd 文件夹名自动登记, 不需要逐个添加项目 alias, 也不会扫描其他目录或 Pi session 文件. 后续授权新工作区时, 可在本机 TUI 执行 `/wx roots add-current` 或 `/wx roots add <绝对路径>`. 示例:

```json
{
  "schemaVersion": 1,
  "autoStartOnWindowsLogon": false,
  "allowedProjectRoots": [],
  "projects": {},
  "wechat": {
    "authorizedUserId": ""
  },
  "notification": {
    "overflowPolicy": "queue"
  },
  "runtime": {
    "heartbeatIntervalMs": 5000,
    "staleAfterMs": 20000,
    "maxBackgroundWorkers": 4,
    "maxQueuePerSession": 20,
    "scheduleWakeLeadMs": 120000,
    "imageMergeWindowMs": 1500,
    "backgroundIdleReleaseMs": 1800000
  },
  "routing": {
    "mode": "direct",
    "routerSessionName": "智能路由",
    "routerProject": "demo",
    "context": { "recentTurns": 5, "maxHistoryTokens": 2000 }
  }
}
```

`notification.overflowPolicy` 控制通知通道 token 过期后的处理策略: `queue` 为积压待续命后补发 (默认), `drop` 为直接拒绝并返回错误。`runtime` 中 `scheduleWakeLeadMs` 为定时预唤醒提前量 (默认 120000 毫秒, 正整数), `backgroundIdleReleaseMs` 为普通后台空闲自动释放阈值 (默认 1800000 毫秒, 正整数); `maxBackgroundWorkers` 同时用于新建与恢复后台 worker. `routing.mode` 为 `direct` 或 `smart`; `routing.routerSessionName` 指定智能路由 session 名称, `routing.routerProject` 可指定其项目 alias. `routing.context` 控制路由轮次注入的有界摘要: `recentTurns` 默认 5 条, `maxHistoryTokens` 默认 2000. 详见[通知入口](attachments.md)与[路由上下文预算](router.md#上下文预算与业务不重发).

缺省字段会使用安全默认值. 历史配置中的 `defaultMode` 字段为兼容旧配置保留, 不决定微信端 `/new` 的运行模式; `/new` 默认创建后台会话, 也可通过 `--mode ui` 显式创建可见 UI 会话. `wechat.credentialFile` 固定指向 manager 数据目录中的 `credentials.json`; reader 拒绝目录外路径、符号链接、未知 schema 或授权用户不匹配. QR 凭证只在文件不存在时 create-only 写入, 不读取或覆盖其他应用数据.

Windows 首次创建空 manager 目录时会关闭继承 ACL, 仅授权当前用户、SYSTEM 和 Administrators; 已有非空目录不会自动修改权限, 登录和启动时会验证目录树. POSIX 要求 manager 目录和凭证文件无 group/other 权限, 且父目录不能被 group/other 写入. 权限无法验证时 fail-closed.

## 安全与运行边界

- Pi session JSONL 是对话历史事实源; Gateway 不直接编辑 transcript.
- Gateway 通过 `manager.lock` 保证单实例. control IPC 使用当前 lease token 完成 HMAC challenge, UI attach 使用 manager 目录 ACL 保护的稳定随机 key; 在线状态由活跃 IPC 校验, 不依赖过期 `gateway.json`.
- route 绑定、会话索引和 worker owner 持久保存; session 恢复前重新验证项目路径是否仍位于 `allowedProjectRoots`.
- 审计事件不记录消息正文、模型输出或凭证。私有队列在处理或保留供重试时保存原消息、`replyContext` 和附件引用，不保存附件字节；完成后压缩移除 payload，并保留最近 1000 个 messageId 的 SHA-256 摘要用于去重。
- 智能路由使用独立 system prompt 和 `session_before_compact` 摘要; 路由模式、默认目标和审核记录由 Hub 结构化持久化, 不依赖模型记忆.
- Gateway control IPC 的 extension 请求仍使用 lease HMAC 认证, 仅允许本机受控的路由和审核操作.
- 通知入口使用 manager 目录 ACL 保护的 `notify-shared.key` HMAC 鉴权, 不监听 TCP; 通知积压仅存内存, 不落盘; 详见 ADR 0002.
- iLink `sendtyping` 仅提供 best-effort "正在输入"提示. Pi turn settled 后 Hub 发送一条完整最终回复, 不做 token 级微信流式回传.
- 关闭服务后不会自动登录或生成 QR. 自动启动仅由 `autoStartOnWindowsLogon` 和当前用户登录启动项控制.
- 可见 UI 模式在执行前校验平台和 `wt.exe`, 校验不通过即阻塞, 不产生半启动进程.
- 自动释放与定时预唤醒只作用于已授权项目和 registry 登记的真实会话文件, 不编辑 schedule/session 文件, 不终止任意进程; 无法确认空闲、任务完成或实例身份时一律保留.
- 定时唤醒与中断告警只发送脱敏后的项目 alias、schedule 摘要、状态与原因, 不包含会话正文、凭证或任意文件路径; 告警去重状态保存在 manager 目录的 `lifecycle-state.json` (仅当前 Gateway lease 可写).
