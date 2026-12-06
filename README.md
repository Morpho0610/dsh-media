# AI Media Studio

AI 生图与生视频插件（DSH 级服务，装在 `/opt/dsh-plugins/`，不放 workspace），包名 **@local/dsh-media**。

三个工具：

| 工具 | 提供方 | 能力 |
|---|---|---|
| `ai_image` | Cloudflare Workers AI（FLUX.2 [klein]） | 文生图，宽高可调，免费快 |
| `agnes_image` | Agnes Image 2.5 Flash | 文生图 / 图生图 / 多图合成，1K-4K 档位 + 画幅 |
| `agnes_video` | Agnes Video 2.5 | 文生视频 / 首尾帧控制 / 多模态参考，异步任务 |

## 目录结构

```
/opt/dsh-plugins/dsh-media/
├── package.json          # 包清单（dsh.bundle.patch + dsh.client 配置）
├── cordis.patch.yml      # bundle patch：插入插件行
├── index.js              # Host 半：ai_image / agnes_image / agnes_video + 设置 HTTP API
├── client.js             # Client 半：设置页槽位 + React 面板
├── locale/
│   ├── en.json
│   └── zh.json
├── icon.svg
└── docs/
    ├── RECIPES.md        # Agnes 生图 / 生视频用法示例
    └── SECURITY.md       # 安全审计与加固记录
```

## 安装

```
/opt/dsh-plugins/dsh-media      # DSH 级服务，不要放进 workspace
```

在 DSH 的 Web/Desktop 里：Plugins → Add plugin → 选该目录；或由 agent 调用
`plugin_manager install_bundle`，target 指向该绝对路径。

插件本体常驻 `/opt`，生成的图片/视频按输出目录配置相对**会话 cwd** 解析，产物落在当前项目里，不会写进插件目录。

## 兼容性

需要 DeepSeek Harness ≥ **0.2.2-rc.5**。已在 `package.json` 的 `engines.dsh` 声明，装到别的机器上时由 `plugin_manager` 自动校验，版本不满足会直接拦下，不必人工核对版本。

## 设置页

注册到 `settings.section`，id=`dsh-media`，order=26。包含四张卡片：

- **生图（Cloudflare）**：开关 + Cloudflare API Token（凭证）、Account ID、模型、输出目录
- **Agnes 账号**：Agnes API Key（生图与生视频共用，凭证引用 `AGNES_API_KEY`）+ Base URL（国际站 `https://apihub.agnes-ai.com`，国内站 `https://api.agnes-ai.cn`）
- **生图（Agnes）**：开关 + 默认模型、默认尺寸档位、默认画幅、输出目录
- **生视频（Agnes）**：开关 + 默认模型、默认分辨率、默认画幅、默认时长、输出目录

密钥字段只显示「已配置 / 未配置」，不回显明文。修改后通过 `/dsh-media/api/settings` 保存，立即生效。

## 架构决策

Host 侧通过 `webServer.register()` 注册 HTTP 路由，读取/更新 settings.json（位于 dsh home 的 `integrations/dsh-media/settings.json`），并根据开关状态动态注册或撤销三个工具。这样可在无需重启的情况下实现「关闭开关即从工具列表隐藏对应工具」。

凭证不写入 settings.json，仅通过 `ctx.credentials` 存取（引用名：`CF_API_TOKEN`、`CF_ACCOUNT_ID`、`AGNES_API_KEY`）。HTTP 返回只包含 `describe()` 的状态信息（configured/source），绝不回显明文。

Client 侧的 React 组件通过 `ctx.slots.inject('settings.section', ...)` 挂载，遵循 dsh-im / dsh-meme 已有模式。视觉上使用 `--dsw-alias-*` 主题 token，不引入自定义调色。

## 工具

### `ai_image`（Cloudflare）

参数：`prompt` / `width` / `height` / `seed` / `guidance`，输出到图片目录，只返回路径。

### `agnes_image`

参数：`prompt`、`size`（`1K` / `2K` / `3K` / `4K`，或兼容 `1024x768`）、`ratio`（`1:1` / `3:4` / `4:3` / `16:9` / `9:16` / `2:3` / `3:2` / `21:9`）、
`image`（参考图数组：公网 URL 或工作区内本地路径，本地会转 data URI）、`model`。
不传 `size` / `ratio` 时取设置页默认值。

### `agnes_video`

参数：`prompt`、`mode`（`text` / `keyframe` / `reference`）、`seconds`（4-12）、`size`（`720P` / `1080P` / `1K` / `2K`）、
`aspect_ratio`（`21:9` / `16:9` / `4:3` / `1:1` / `3:4` / `9:16`）、`seed`、
`first_frame` / `last_frame`（keyframe 模式，公网 URL）、`images` / `audios` / `videos`（reference 模式，公网 URL）、
`out`（输出路径）、`model`。

本地图片**不能**直接作为视频素材：Agnes 服务端要自行拉取素材，所以只接受公网可访问 URL；本地文件请先托管到公网。
示例见 [docs/RECIPES.md](docs/RECIPES.md)。

三个工具都用 `tools.register(..., { when })` 按设置页开关门控：关闭后对应工具不会进入
agent 的工具列表（不是调用时才报错），且无需重启 Host。

## 设置读写

浏览器通过 `ctx.connection.rpc.call('/api', 'dsh-media/settings', ...)` 调用 Host 的
`ctx.connection.fetch.register` 路由；该路由由宿主完成浏览器认证与 Host/Origin 校验。
设置文件位于 `$DSH_HOME/integrations/dsh-media/settings.json`，只含非密钥字段；密钥经
`ctx.credentials.set()` 按引用名写入凭据库。

## 已知限制

- Agnes 视频素材（首帧/尾帧/参考图/音频/视频）必须是公网可访问 URL，本地文件无法直接上传。
- Agnes 视频是异步任务：取消（`exec.signal`）只停止本地轮询与下载，远端任务没有撤销接口，会自行超时结束。
- `agnes-video-2.5-flash` 只支持 `720P`，参考图最多 5 张，不支持参考视频。
