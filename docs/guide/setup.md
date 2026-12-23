# 安装与授权

[返回首页](../../README.md) · [场景示例](examples.md)

## 系统要求

| 项 | 要求 | 说明 |
|---|---|---|
| 操作系统 | 推荐 Windows, 其他平台可用后台模式 | 可见 UI 模式依赖 Windows Terminal; 登录后自动启动使用当前用户 Run 注册表项 |
| Node.js | `>= 22.19.0` | 与 `package.json` 的 `engines` 一致 |
| Pi | `>= 0.85.1 < 2.0.0` | CI 矩阵覆盖 `0.85.1` / `1.0.0` / `1.3.0` |
| Windows Terminal | 建议安装 | 缺少 `wt.exe` 时阻塞可见 UI 操作, 后台模式仍可用 |
| PowerShell 7 | 建议安装 | 可见 UI tab 通过 `pwsh.exe` 启动固定脚本 |
| 微信 | iLink 能力账号 | 需能通过 `/wx login` 扫码授权 |

CI 在 `ubuntu-latest` 上跑 Pi 三版本兼容矩阵, 在 `windows-latest` 上额外覆盖 `0.85.1` 与 `1.3.0` 并验证真实平台的 `wt.exe` 探测逻辑.

### 平台限制的实际影响

非 Windows 平台, 或 Windows 上找不到 `wt.exe` 时:

- 扩展本身可以加载, `/wx login`、`/wx start`、`/wx status` 等本机命令可用
- 后台模式会话(`/new` 默认模式)完全可用
- **可见 UI 模式会被阻塞**: 微信端 `/new --mode ui`、`/resume` 到 UI 会话 都会返回明确原因并拒绝执行, 不会静默降级或产生半启动状态
- `/wx status` 与微信端 `/status` 会单独显示 `可见 UI 模式: 不可用 (原因)`, 便于提前判断

阻塞点位于 UI worker 启动前的平台与 `wt.exe` 能力校验, 因此不会留下孤儿窗口或未完成的 UI worker. 失败结果不缓存, 安装 Windows Terminal 后无需重启 daemon 即可重试.

## 安装

### 方式一: 从官方渠道安装(推荐普通用户)

Pi 会从 npm 或 git 拉取包并自动安装依赖, 扩展注册到用户级配置.

```bash
# 从 npm 安装, 最省事, 版本可追
pi install npm:pi-wechat-session-hub

# 固定版本, 避免升级带来的行为差异
pi install npm:pi-wechat-session-hub@0.2.1

# 从 GitHub 安装, 跟随默认分支, 适合追最新提交
pi install git:github.com/yangfeng20/pi-wechat-session-hub

# 固定到 tag 或 commit
pi install git:github.com/yangfeng20/pi-wechat-session-hub@v0.2.1
```

安装后:

```bash
pi list                                                    # 确认已在已安装包列表中
pi update --all                                            # 升级 Pi 与该包
pi remove npm:pi-wechat-session-hub                         # 卸载 npm 版本
pi remove git:github.com/yangfeng20/pi-wechat-session-hub   # 卸载 git 版本
```

> 只装到当前项目而非全局时, 在任意命令后加 `-l`, 包会写入 `.pi/settings.json`.

只想临时试用, 不注册为已安装包, 用 `-e` 单次加载:

```bash
pi -e npm:pi-wechat-session-hub
```

### 方式二: 从源码本地开发安装

适合二次开发、调试与提交 PR.

```bash
git clone https://github.com/yangfeng20/pi-wechat-session-hub.git
cd pi-wechat-session-hub
npm install
npm run typecheck
npm test
```

三种加载方式, 按调试需求选择:

```bash
# A. 单次加载, 不改动任何设置, 最轻量
pi --extension ./extensions/wechat-session-hub.ts

# B. 把当前目录注册为本地包, 之后启动即生效(路径不会被复制)
pi install /absolute/path/to/pi-wechat-session-hub

# C. 项目级注册, 只对当前仓库生效
pi install -l .
```

方式 B/C 下修改源码后需要 `/reload` 或重启 Pi TUI; 若修改的是后台 daemon 代码, 还需 `/wx restart` 让新 daemon 生效.

## 升级

等待所有在途任务完成后更新插件. 在各个前台会话执行 `/reload`, 再任选一个执行 `/wx restart` 和 `/wx status`. 回退前先排空队列. 旧版本可能无法识别图文合并事件. 参见[更新日志](../../CHANGELOG.md).

## 首次使用

Node.js 需满足 `package.json` 中的最低版本. 首次使用顺序:

1. 在 Pi TUI 执行 `/wx login` 扫码授权.
2. 在 Pi TUI 执行 `/wx start` 启动后台服务. 如果 `allowedProjectRoots` 为空, Hub 会将当前 session 的 cwd 设为初始授权根, 并自动建立项目记录和默认项目.
3. 授权根内打开的 Pi session 会按当前文件夹名自动识别, 不需要逐个 `/projects add`. 如果后续要授权其他目录, 在本机 TUI 执行 `/wx roots add-current`, 或用 `/wx roots add <绝对路径>` 添加工作区根目录.

盘符根目录和用户主目录等过宽范围会要求本机确认. 授权根外的 Pi session 仍可在本机使用, 但不会接入 Hub; TUI 会提示如何添加授权根. Hub 不会扫描其他 session 文件.

配置和授权凭证保存在用户专属 Hub 目录, 仓库不包含账号凭证或授权 ID.

## 许可证

本项目以 [GNU Affero General Public License v3.0 or later](../../LICENSE) 发布, SPDX 标识为 `AGPL-3.0-or-later`.

选择 AGPL 而非宽松许可, 是为了保证基于本项目的二次开发也持续开源:

- 修改并分发本项目或其衍生作品, 必须公开对应源码
- 将修改后的版本作为网络服务提供给他人使用, 同样必须提供源码
- 必须保留版权声明与许可证, 并用相同许可证发布衍生作品

若你的组织无法接受 AGPL 的传染性条款, 需要单独的商业授权, 请通过仓库 Issue 联系维护者.
