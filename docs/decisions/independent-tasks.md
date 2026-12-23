# 独立会话定时任务

此能力默认关闭. 只读取 Hub 数据目录下的 `independent-tasks.json`, 不读取项目内的任务配置. 该文件能以本机用户权限启动 AI 任务, 只能由受信任的操作者维护. 不在文件内存放密钥. 项目必须已登记且仍在授权根内.

## 首次配置

1. 在电脑的 Pi 中执行 `/wx status` 和 `/wx projects`, 确认目标目录已授权, 记下项目别名.
2. 默认文件是 `~/.pi/agent/wechat-session-manager/independent-tasks.json`. 如设置了 `PI_CODING_AGENT_DIR`, 用它替换 `~/.pi/agent`. 这是本机私有文件, 不要放进项目仓库.
3. 首次配置可复制下面的数组. 已有任务时请保留原有条目, 只追加新对象. 替换项目别名、模型和思考等级, 先保留 `paused: true`.
4. 在微信发 `/task list` 确认能看到暂停的任务. 核对计划后, 将 `paused` 改为 `false`. 避开计划时间, 用 `/task run weekly-check` 试跑, 再用 `/watch` 查进度.

需要人工确认生成内容时, 由工作会话[发起审核](../guide/review.md). 仅仅配置定时任务不会自动提审.

## 示例

```json
[
  {
    "id": "weekly-check",
    "project": "demo",
    "sessionName": "文档检查-{date}",
    "task": "只读检查项目文档中的断链, 列出发现.",
    "manualAliases": ["检查文档链接"],
    "model": "provider/model-id",
    "thinking": "high",
    "activate": false,
    "paused": true,
    "trigger": { "type": "weekly", "time": "18:00", "timezone": "Asia/Shanghai", "on": [5] }
  }
]
```

示例默认暂停. `id` 使用小写字母、数字、短横线、下划线, 首字符为字母或数字. 不同任务不能复用 ID. `activate` 只能省略或为 false. 任务名和正文中的 `{date}` 替换为触发时区的本地日期. 日期选择、工作日判断、素材范围、审核和发送均由业务 Skill 负责. 启用前先排除与旧任务重复触发的可能.

- 每日: `{"type":"daily","time":"18:00","timezone":"Asia/Shanghai"}`.
- 每周: `on` 为 1 至 7 的数组, 1 为周一. 每日与每周按当地分钟匹配, 夏令时回拨同一日只执行一次, 跳过的分钟不补跑.
- 单次: `{"type":"once","at":"2026-12-25T10:00:00Z","timezone":"Asia/Shanghai"}`. `at` 为 UTC 时间, 时区用于日期渲染. 每个 ID 只自动执行一次.
- 微信主动执行: `/task list` 查看已配置的任务, `/task run weekly-check` 新建会话执行一次. 可选 `manualAliases` 指定完整短语, 如 `检查文档链接`. 不进行模糊匹配, 不向任务传入聊天内容. 相同入口和消息 ID 去重, 另一条新消息可以再次执行. 跨当地日期的排队消息不会触发任务. `{trigger}` 在指令中替换为 `manual` 或 `scheduled`. 指令已受理不代表任务完成.
- 文件主动执行: 在任务顶层设置 `manualAt` 为新的 UTC 时间戳, 如 `2026-12-25T10:30:00.000Z`. 在指定时刻起 60 秒内由 Gateway 领取, 之后不再补跑. 不消费正常计划. 同一时间戳只执行一次, 改为新时间戳即新请求. 暂停同时阻止自动和手动执行. 任务结果的业务去重由使用方负责.

## 执行与恢复

Gateway 复用现有生命周期检查, 默认约 10 秒一次. 配置作为整体校验, 建议原子替换. 到期后新建后台会话, 不恢复旧任务, 不切换默认目标. 后台启动和恢复只显式加载 Hub 和内置 MCP 扩展, 不加载 pi-subagents. 不自动批准项目, 需预先核实项目可信、Skill 可用和模型已配置. 新会话非空或实际模型、思考等级不符时停止投递.

`independent-runs/<任务ID>.<本地日期或once或manual-毫秒或wx-消息摘要>/` 为持久占用, 不要删除以重试. `claimed.json` 表示已领取, `dispatching.json` 记录目标会话并准备投递, `settled.json` 仅表示 AI 回合返回, 不能证明业务成功、审核到达或消息发出. `uncertain.json` 或 `interrupted.json` 表示无法确认, 重启不自动重投. 先核实目标会话和业务结果, 再决定是否需要新任务. 目录只记录时间和会话 ID, 不写入任务正文或模型回复.

## 后台容量与恢复

独立会话成功结束一轮后, 空闲满 10 秒即进入下一轮回收检查. 容量满时优先检查已完成的独立任务, 不必等待普通会话的空闲阈值. 只认本次后台实例的成功标记, 刚恢复、执行失败、用户选中的当前目标不能走快速回收. 仍需通过运行状态、队列、审核续接、异步任务和持久化检查, 在关闭前再核实一次. 等待用户审批不占用后台进程, 回复时按原会话 ID 恢复. 回合结束不等于业务已成功.

## 验证

运行 `npm run typecheck` 和 `npm test`. 如需验证真实后台 Pi 启动, 设置 `HUB_TEST_PI_CLI` 为已安装 Pi 的 `dist/cli.js` 绝对路径, `HUB_TEST_MODEL` 为支持测试所需思考等级 max 的 `provider/model` 后再执行测试. 真实测试使用临时目录, 不投递模型消息, 不发起审核或对外发送.
