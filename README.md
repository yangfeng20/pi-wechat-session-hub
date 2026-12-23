# Pi 微信会话枢纽

[![npm](https://img.shields.io/npm/v/pi-wechat-session-hub?style=flat-square)](https://www.npmjs.com/package/pi-wechat-session-hub)
[![license](https://img.shields.io/npm/l/pi-wechat-session-hub?style=flat-square)](LICENSE)
[![node](https://img.shields.io/node/v/pi-wechat-session-hub?style=flat-square)](package.json)
[![Pi 版本兼容性](https://github.com/yangfeng20/pi-wechat-session-hub/actions/workflows/pi-compat.yml/badge.svg)](https://github.com/yangfeng20/pi-wechat-session-hub/actions/workflows/pi-compat.yml)

**离开电脑, 也能在微信里接着用 Pi.** 看测试跑到哪了, 把报错截图交给正在排查的会话, 或者审核刚写好的草稿. 任务仍由自己电脑上的 Pi 执行.

[快速开始](#快速开始) · [使用场景](#使用场景) · [命令速查](docs/guide/commands.md) · [常见问题](docs/guide/troubleshooting.md) · [更新日志](CHANGELOG.md)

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

## 使用场景

### 出门后, 看一眼任务进度

发 `/watch` 查看打开的会话、最近提问和运行状态. 想知道某个会话刚才说了什么, 发 `/last 12`. **只读回顾不会切换目标, 也不会调用模型.**

| 示例状态 | 怎么理解 |
| --- | --- |
| 🟢 运行中 (+2) | 主会话和两个子代理都在工作 |
| 🟣 子代理运行中 ×2 | 主会话空闲, 子代理还没结束 |
| 🔴 异常 | 先查最近回复, 核对哪些操作已经完成, 再决定是否重试 |

关闭 Pi 窗口后, 只要电脑开机联网、后台服务仍在运行, 就可以继续用微信. 空闲后台实例会自动释放, 历史记录保留. 用 `/sessions --state saved` 查找已保存的会话.

### 两个项目同时进行, 不用来回切换

直连模式下, 普通消息发给当前绑定会话. 发 `/router on` 开启智能路由后, 可以直接说要找谁:

> **你**: 让 #12 检查刚才那份文档里的链接, 只列出失效项.
>
> **你**: 给修复导出问题的会话回复: 先补回归测试.

目标不明确时, 按提示选编号. 也可以发一张截图并附上 "#12, 帮我看这张报错截图". 路由模型不读取图片内容, 目标模型需要支持图片. 发 `/router off` 回到直连.

### 每周自动检查文档, 今天也想临时跑一次

按[配置示例](docs/decisions/independent-tasks.md)在电脑上启用 `weekly-check`. 到点后 Hub 会新建独立后台会话, 不打断当前对话. 在微信发 `/task list` 确认任务, 再发 `/task run weekly-check` 就能试跑一次.

独立任务默认关闭, 支持单次、每日和每周计划. 手动运行不占用下一次定时计划. **每条新请求都可能再执行一次**, 收到受理提示后请先查进度.

### 草稿改好后, 再确认执行

当工作会话发起审核时, 微信会收到待审内容. 例如有两项待审, 可以回复 `修改 2: 补充验证结果`. 等新版送达后核对标题、版本和序号, 确认无误再回复 `通过 2`. 通过会让原会话继续工作, 最终是否成功要看执行回执.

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
