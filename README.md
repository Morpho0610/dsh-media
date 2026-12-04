# AI Media Studio

AI 生图与生视频插件（DSH 级服务，装在 `/opt/dsh-plugins/`，不放 workspace），包名 **@local/dsh-media**。

## 目录结构

```
/opt/dsh-plugins/dsh-media/
├── package.json          # 包清单（dsh.bundle.patch + dsh.client 配置）
├── cordis.patch.yml      # bundle patch：插入插件行
├── index.js              # Host 半：ai_image/ai_video 工具 + 设置 HTTP API
├── client.js             # Client 半：设置页槽位 + React 面板
├── locale/
│   ├── en.json
│   └── zh.json
├── icon.svg
└── docs/
    └── RECIPES.md        # 接力式/分镜式视频编排 recipe
```

## 安装

```
/opt/dsh-plugins/dsh-media      # DSH 级服务，不要放进 workspace
```

在 DSH 的 Web/Desktop 里：Plugins → Add plugin → 选该目录；或由 agent 调用
`plugin_manager install_bundle`，target 指向该绝对路径。

插件本体常驻 `/opt`，生成的图片/视频按 `outputDir` 相对**会话 cwd** 解析，产物落在当前项目里，不会写进插件目录。


## 兼容性

需要 DeepSeek Harness ≥ **0.2.2-rc.5**。已在 `package.json` 的 `engines.dsh` 声明，装到别的机器上时由 `plugin_manager` 自动校验，版本不满足会直接拦下，不必人工核对版本。
## 设置页

注册到 `settings.section`，id=`dsh-media`，order=26。包含：
- 启用生图 / 启用生视频 两个独立开关
- 生图配置：Cloudflare API Token（凭证）、Account ID、模型、输出目录
- 生视频配置：智谱 API Key（凭证）、默认模型、默认尺寸、默认时长、输出目录

密钥字段只显示「已配置 / 未配置」，不回显明文。修改后通过 `/dsh-media/api/settings` 保存。

## 架构决策

Host 侧通过 `webServer.register()` 注册 HTTP 路由，读取/更新 settings.json（位于 dsh home 的 `integrations/dsh-media/settings.json`），并根据开关状态动态注册或撤销 `ai_image` / `ai_video` 工具。这样可在无需重启的情况下实现「关闭开关即从工具列表隐藏对应工具」。

凭证不写入 settings.json，仅通过 `ctx.credentials` 存取（引用名：`CF_API_TOKEN`、`CF_ACCOUNT_ID`、`ZHIPU_API_KEY`）。HTTP 返回只包含 `describe()` 的状态信息（configured/source），绝不回显明文。

Client 侧的 React 组件通过 `ctx.slots.inject('settings.section', ...)` 挂载，遵循 dsh-im / dsh-meme 已有模式。视觉上使用 `--dsw-alias-*` 主题 token，不引入自定义调色。


## 工具

- `ai_image`：参数与旧插件一致（`prompt` / `width` / `height` / `seed` / `guidance`），输出到图片目录，只返回路径。
- `ai_video`：`prompt`、`image`（工作区内首帧）、`model`、`size`、`duration`、`out`，另有 `mode` 选择
  `single` / `relay`（首尾帧接力）/ `storyboard`（分镜批量出片）。详见 [docs/RECIPES.md](docs/RECIPES.md)。

两个工具都用 `tools.register(..., { when })` 按设置页开关门控：关闭后对应工具不会进入
agent 的工具列表（不是调用时才报错），且无需重启 Host。

## 设置读写

浏览器通过 `ctx.connection.rpc.call('/api', 'dsh-media/settings', ...)` 调用 Host 的
`ctx.connection.fetch.register` 路由；该路由由宿主完成浏览器认证与 Host/Origin 校验。
设置文件位于 `$DSH_HOME/integrations/dsh-media/settings.json`，只含非密钥字段；密钥经
`ctx.credentials.set()` 按引用名写入凭据库。

## 已知限制

- 智谱内容安全审核可能误杀提示词（换更中性的描述即可）。
- 取消（`exec.signal`）只停止本地轮询与下载、清理临时目录；远端任务没有撤销接口，会自行超时结束。
- relay / storyboard 的抽帧与拼接依赖本机 `ffmpeg` / `ffprobe`。
