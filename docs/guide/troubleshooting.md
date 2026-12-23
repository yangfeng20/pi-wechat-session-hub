# 故障排查与开发验证

[返回首页](../../README.md) · [场景示例](examples.md)

## 先按现象排查

| 现象 | 先看什么 | 怎么处理 |
| --- | --- | --- |
| 微信没有回复 | 本机 `/wx status` | 检查连接、授权目录和当前会话是否接入 |
| `/help task` 不识别 | 前后台版本是否一致 | [升级并重载](setup.md#升级), 确认当前版本包含分类帮助 |
| 任务列表为空或暂停 | [任务配置](../decisions/independent-tasks.md) | 检查文件所在目录、项目、模型和 `paused` |
| 后台容量不足 | `/watch` 和 `/last 12` | 等待任务结束或关闭确认不用的空闲会话, 不要盲目强关 |
| 已批准但没有回执 | 来源会话的最近一轮对话 | 核实实际结果后再决定下一步, 不要直接重试 |

## 常见问题

**Q: 非 Windows 系统能用吗?**
能装能用后台模式, 但不能创建可见 UI 会话. `/new` 用默认后台模式正常; `/new --mode ui`、`/wx autostart on` 会返回"仅支持 Windows"并拒绝执行.

**Q: 提示"未找到 Windows Terminal (wt.exe)"怎么办?**
从 Microsoft Store 安装 Windows Terminal, 或确认 `%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe` 存在且在 PATH 中. 安装后不必重启 daemon, 直接重试即可(失败结果不缓存). 也可一直使用后台模式, 不依赖 `wt.exe`.

> Windows Terminal 常以 App Execution Alias 形式存在. 该目录权限受限, 对它执行 `Test-Path` / `existsSync` 会返回 false, 因此探测逻辑不依赖文件存在性, 而以 `where.exe` 解析结果与路径归属为准.

**Q: 扫码后 `/wx start` 报需要重新授权?**
凭证文件只在不存在时 create-only 写入, 不会覆盖. 若授权失效, 重新执行 `/wx login` 覆盖 Hub 自己的凭证文件即可.

**Q: 微信消息一直没回复?**
先 `/wx status` 看当前终端接入状态与未完成消息数. 单条消息处理或回复投递失败时, 该消息会被自动跳过, 微信会收到一条包含消息 ID 的提示, 后续消息不受影响; 需要重新执行时用 `/retry <message-id> --confirm`, 该操作可能产生副作用.

**Q: 为什么 `/sessions` 看不到我在别的目录开的会话?**
Hub 只管理 `allowedProjectRoots` 内的会话, 且不扫描本机其他 session 文件. 用 `/wx roots add <绝对路径>` 授权该目录后重新打开会话即可接入.

**Q: 安装时 npm 拉依赖失败?**
`pi install git:` 与 `npm install` 需要访问 npm registry. 可配置 npm 镜像, 或在 `settings.json` 中用 `npmCommand` 指定包装命令(如 `mise`、`asdf`).

**Q: `/last` 和 `/resume` 区别?**
`/last` 纯只读, 看完不动 route, 适合先确认上下文再决定下一步; `/resume` 会真实切换当前微信 route 并可能重启 Pi worker. 两者都支持索引和唯一名称选择器.

**Q: 升级后行为异常?**
执行 `pi update --all` 拉齐 Pi 与包版本, 然后 `/wx restart`. 版本兼容范围见 `package.json` 的 `piCompatibility`.

**Q: 二次开发后我的修改需要公开吗?**
本仓库使用 AGPL-3.0-or-later. 分发修改后的版本, 或将其作为网络服务提供给他人在线使用, 都需要以同等许可开放对应源码. 详见[许可说明](setup.md#许可证).

## 开发与验证

**会话状态约定**: 微信命令和智能路由工具统一使用 `readSessionActivity`. `active` 只表示在线, 执行状态看 `runtimeState`. 新增状态时同步检查 `/watch`、`/sessions`、`/status`、`router_list_sessions`、`router_status` 和后台回收保护, 不用展示状态替代回收前的安全复核.

```bash
npm install
npm run typecheck
npm test
npm run test:pi-runtime
```

当前自动化测试覆盖配置/索引迁移、Gateway IPC 和 detached daemon 启动失败保护、Windows 登录任务参数、前后台 session handoff、durable queue、iLink fake transport、typing indicator、凭证隔离、UI 模式平台阻塞、worker 生命周期, 以及定时预唤醒/同周期关闭抑制/并发回滚/重启核查去重/空闲自动释放/容量回收/PID 复用恢复的正反与边界回归. `npm test` 使用 fake Pi/iLink 和隔离临时目录, 不访问真实微信服务、不启动真实 Windows Terminal, 也不调用模型或真实定时任务. 条件 ACL 集成测试默认跳过, 可单独启用:

```bash
PI_WECHAT_VERIFY_WINDOWS_ACL=1 node --experimental-transform-types --test --test-name-pattern="Windows manager ACL integration" tests/credential-store.test.ts
```

Pi RPC smoke 使用隔离配置检查扩展命令注册, 不访问真实账号凭证. 版本兼容范围和 CI 矩阵见 `package.json` 的 `piCompatibility` 与 `.github/workflows/pi-compat.yml`. 独立隔离验证: Pi 0.85.1 与 1.10.0 均能恢复会话、读取真实 `get_state` 并释放空闲实例. 原生定时触发使用 Pi 1.10.0 + pi-subagents 0.90.0 验证; 仓库内的旧 Pi 0.85.1 加载该插件缺少 `toToolDeclaration`, 不能用这一组合执行定时任务. 系统睡眠、断电和实际 PID 复用未做破坏性实测.

设计背景见 `docs/implementation-spec.md` 与 `docs/decisions/`.
