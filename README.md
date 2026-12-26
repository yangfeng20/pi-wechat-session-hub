# Pi 微信会话枢纽

[![npm](https://img.shields.io/npm/v/pi-wechat-session-hub?style=flat-square)](https://www.npmjs.com/package/pi-wechat-session-hub)
[![license](https://img.shields.io/npm/l/pi-wechat-session-hub?style=flat-square)](LICENSE)
[![node](https://img.shields.io/node/v/pi-wechat-session-hub?style=flat-square)](package.json)
[![Pi 版本兼容性](https://github.com/yangfeng20/pi-wechat-session-hub/actions/workflows/pi-compat.yml/badge.svg)](https://github.com/yangfeng20/pi-wechat-session-hub/actions/workflows/pi-compat.yml)

**离开电脑, 也能在微信里接着用 Pi.** 查测试进度、发报错截图、审核草稿, 任务仍由自己电脑上的 Pi 执行.

> **智能路由 · 不用记编号, 也不用来回切换会话.**
>
> 在微信发 `/router on`, 就可以直接说: "给刚才排查导出失败的会话回复: 先补回归测试."

[快速开始](#快速开始) · [智能路由](#智能路由) · [使用场景](#使用场景) · [微信图片](docs/guide/attachments.md) · [人工审核](docs/guide/review.md) · [命令速查](docs/guide/commands.md) · [常见问题](docs/guide/troubleshooting.md) · [更新日志](CHANGELOG.md)

```mermaid
flowchart LR
    accTitle: 微信与本机 Pi 会话的连接方式
    accDescr: 微信通过 iLink 连接本机 Hub. Hub 可请智能路由选择目标, 再将任务交给一个前台或后台会话.
    W(["微信"])
    subgraph PC["你的电脑"]
        H["Hub 网关"] <-->|选择目标| R(["智能路由 · 可选"])
        H <-->|IPC| T["前台 Pi 终端"]
        H <-->|RPC| B["后台 Pi 会话"]
    end
    W <-->|iLink| H
    style R fill:#dcfce7,stroke:#168552,stroke-width:2px,color:#14532d
```

Hub 每次只把任务交给一个选中的会话, 不会广播给所有项目. [了解前后台如何交接](docs/guide/sessions.md#架构与会话行为)

## 快速开始

需要 Node.js `>=22.19.0`、Pi `>=0.85.1 <2` 和支持 iLink 扫码的微信账号. 后台模式无需保持终端窗口打开. 从手机新开可见窗口则需要 Windows 和 Windows Terminal.

**1. 在电脑终端安装扩展.**

```bash
pi install npm:pi-wechat-session-hub
```

**2. 在要授权的项目目录启动 Pi.** 依次输入以下命令:

| 在 Pi 里输入 | 预期结果 |
| --- | --- |
| `/wx login` | 用微信扫描二维码, 授权 Hub |
| `/wx start` | 启动本机后台服务, 接入当前项目 |
| `/wx status` | 确认连接、当前会话和授权目录 |

> 首次启动且未设置授权根时, Hub 会授权当前目录及其子目录. 建议从具体项目目录启动, 不要从用户主目录或磁盘根目录启动.

**3. 在微信里试一次.** 每行单独发送, 把 `12` 换成列表里的实际会话编号.

```text
/sessions
/resume 12
只读查看最近三次提交, 用三句话说明改了什么.
```

收到回复就说明已经连通. 如果列表为空, 先发 `/projects` 确认项目, 再用 `/new` 在默认项目新建后台会话.

## 智能路由

默认是**直连模式**, 普通消息发给当前绑定的会话. 在微信发送 `/router on` 后, Hub 会结合项目、会话名称和近期对话判断你在说哪件事. 如果有多个可能的目标, 它会先请你选择.

| 你在微信里说 | Hub 会怎么做 |
| --- | --- |
| 给刚才排查导出失败的会话回复: 先补回归测试. | 找到对应会话, 只转发 "先补回归测试." |
| 恢复上次检查文档的会话, 继续查断链. | 恢复原会话, 沿用之前的上下文 |
| 在 demo 项目新开一个会话, 整理本周提交. | 在已授权的项目中新建后台会话, 把任务交给它 |

发 `/router status` 查看当前模式, `/router off` 回到直连. 想切换路由模型或了解它能看到哪些消息, 请看[智能路由与模型](docs/guide/router.md).

## 使用场景

### 出门后, 看一眼任务进度

发 `/watch` 查看打开的会话、最近提问和运行状态. 想知道某个会话刚才说了什么, 发 `/last 12`. **只读回顾不会切换目标, 也不会调用模型.**

| 示例状态 | 怎么理解 |
| --- | --- |
| 🟢 运行中 (+2) | 主会话和两个子代理都在工作 |
| 🟣 子代理运行中 ×2 | 主会话空闲, 子代理还没结束 |
| 🔴 异常 | 先查最近回复, 核对哪些操作已经完成, 再决定是否重试 |

关闭 Pi 窗口后, 只要电脑开机联网、后台服务仍在运行, 就可以继续用微信. 空闲后台实例会自动释放, 历史记录保留. 用 `/sessions --state saved` 查找已保存的会话.

### 把报错截图交给指定会话

发截图时附上 "#12, 帮我看这张报错截图". 智能路由根据文字选择会话, 不读取图片内容. 目标会话的模型需要支持图片.

反过来, 也可以让工作会话把本机截图发到你的微信, 直接点开查看大图. 发送前请确认图片不含无关敏感信息. 详见[主动发送图片](docs/guide/attachments.md#主动发送图片).

### 每周自动检查文档, 今天也想临时跑一次

按[配置示例](docs/decisions/independent-tasks.md)在电脑上启用 `weekly-check`. 到点后 Hub 会新建独立后台会话, 不打断当前对话. 在微信发 `/task list` 确认任务, 再发 `/task run weekly-check` 就能试跑一次.

只检查首页时, 发 `/task run weekly-check 只查首页`. 如果配置了手动短语并开启智能路由, 也可以说 "帮我检查文档链接, 只查首页". 本次要求不会改动下次计划.

独立任务默认关闭, 支持单次、每日和每周计划. 手动运行不占用下一次定时计划. **每条新请求都可能再执行一次**, 收到受理提示后请先查进度.

### 审核前先问清楚

在智能路由模式下, 收到草稿后可以直接问 "第二条的结论是怎么得出的?". 原会话会回答问题, 不会因此批准或改稿. 等待审核期间也可以继续处理其他工作.

如果需要先看预览再执行, 工作会话可以在第一阶段通过后发来截图, 请你再次核对. 对要求 `确认提交` 的版本, 普通的 `通过` 不会触发提交. [查看审核规则](docs/guide/review.md)

### 草稿改好后, 再确认执行

当工作会话发起审核时, 微信会收到待审内容. 例如可以回复 `修改 1002: 补充验证结果`. 等新版送达后核对标题、版本和新编号, 确认无误再回复 `通过 1003` (以通知实际编号为准, 不用列表位置). 通过会让原会话继续工作, 最终是否成功要看执行回执.

## 常用操作

| 我想做什么 | 在微信里发送 |
| --- | --- |
| 查看连接和当前会话 | `/status` |
| 新开后台会话, 原任务继续 | `/new --name 文档检查` |
| 只中断当前任务, 保留会话 | `/abort 12` |
| 关闭不再需要的会话实例 | `/stop 12` |
| 查看全部历史和异常会话 | `/watch --all` |
| 看操作示例或审核说明 | `/help examples` 或 `/help review` |

电脑上的 Pi 用 **`/wx help`** 查本机管理命令. 微信里用 **`/help`** 查命令总览, 也可以发 `/help sessions`、`/help watch`、`/help router`、`/help task` 查看对应主题.

## 进一步了解

- **连接与安全**: [安装、升级与授权](docs/guide/setup.md) · [配置与安全边界](docs/guide/config.md)
- **日常使用**: [分步示例](docs/guide/examples.md) · [附件与通知](docs/guide/attachments.md) · [找回上下文](docs/guide/history.md)
- **任务管理**: [路由与模型](docs/guide/router.md) · [人工审核](docs/guide/review.md) · [后台回收与原生定时任务](docs/guide/sessions.md)

<details>
<summary>升级后如何让前台和后台都用上新版本?</summary>

等在途任务完成后更新插件. 在各前台 Pi 会话中执行 `/reload`, 再任选一个会话执行一次 `/wx restart` 和 `/wx status`. 通常不需要重新扫码. 回退旧版本前先排空队列.

</details>

---

[AGPL-3.0-or-later](LICENSE) · [许可说明](docs/guide/setup.md#许可证) · [社区](https://linux.do)
