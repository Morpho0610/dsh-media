# 安全审计与加固记录

审计对象：`@local/dsh-media`（host `index.js` + client `client.js`），2026-11-29。

## 攻击面

| 面 | 入口 | 信任级别 |
|---|---|---|
| 设置读写 | `/api/dsh-media/settings`（`ctx.connection.fetch.register`） | 宿主已完成浏览器认证 + Host/Origin 校验；无 Cookie 401、跨源 403 |
| 模型可控参数 | `ai_image` / `ai_video` 的 prompt、image、shots、out、mode 等 | 不可信（模型产出） |
| 上游响应 | 智谱任务结果里的 `video_result[].url` | 不可信（网络对端） |
| 凭据 | `ctx.credentials`（`CF_API_TOKEN` / `CF_ACCOUNT_ID` / `ZHIPU_API_KEY`） | 仅主机内存与凭据库 |
| 本地子进程 | `ffmpeg` / `ffprobe` | 参数数组传参，不经 shell |

## 发现并已修复

1. **工作区符号链接越界（高危）**：原先只做字符串 `relative()` 前缀判断，工作区内一个指向外部的软链即可让 `image` 读任意图片、`out` 写到工作区外。→ 改为对**最深已存在祖先**做 `realpath` 并校验包含关系；`out` 若已存在且是符号链接直接拒绝；先做词法拒绝再 `mkdir`，避免为被拒路径创建目录。
2. **下载 URL 未限制（中危）**：`video_result[].url` 直接 `fetch`，可被诱导访问明文地址或内网/环回（SSRF、元数据端点）。→ 仅允许 `https:`；拒绝 `localhost`/`127/8`/`10/8`/`172.16-31`/`192.168/16`/`169.254/16`/IPv6 环回与链路本地；HTTP 仅对离线 harness 的环回 mock 放行（由 `DSH_MEDIA_ZHIPU_BASE_URL` 显式开启）。
3. **下载体积无上限（中危）**：`arrayBuffer()` 会把任意大响应读进内存。→ 流式读取，累加上限 256 MB，先校验 `content-length` 再逐块计数。
4. **子进程不跟随取消（低危）**：取消只停轮询，ffmpeg 编码可能短时残留。→ `execFile(..., { signal })`，abort 时杀子进程并转成统一的取消错误。
5. **RPC 请求体无上限（低危）**：可为大 JSON 放大内存。→ `content-length > 64 KiB` 返回 413。
6. **文件权限过宽（低危）**：设置文件默认 0644、临时工作目录默认 0755。→ 设置文件 `chmod 0600`，临时目录与输出目录 `0700`。
7. **信息泄露**：RPC 响应携带 Host home 绝对路径。→ 已移除。
8. **模型 id 未校验形状（低危）**：视频 `model` 任意字符串进入请求体。→ 限制为 `[A-Za-z0-9._-]+`；`size` 保持 `^\d{3,4}x\d{4}$` 白名单形状。

## 保持的设计约束

- 设置文件只存非密钥字段；密钥只经 `ctx.credentials.set()` 按固定引用名写入，`describe()` 只回显「是否配置」。
- 所有错误信息与工具返回值不含密钥、请求头或 Authorization。
- `out`、相对输出目录、参考图必须位于会话工作区内；**绝对路径**的图片/视频输出目录是运营者在设置页显式配置的信任项，不做工作区约束（与旧插件行为一致）。
- 客户端不读取其他插件 DOM、不写 `document.body`、仅用 `--dsw-alias-*` 主题 token，渲染失败由组件级 ErrorBoundary 兜底。

## 残余风险

- 若把设置页暴露给多用户，同一 DSH 实例下任何已认证浏览器都能改设置（宿主语义，非本插件引入）。
- 下载仍会访问公网任意 HTTPS 主机；如需更严可加域名白名单。
- 远端智谱任务无法撤销，取消后仍会在服务端消费额度直到其自行结束。

## 验证

- 离线安全 harness：越界路径、绝对路径、符号链接（读/写）、URL 策略（http / 127.0.0.1 / 169.254.169.254 / 10.0.0.5 / 192.168.1.2）、RPC 413、正常 single/relay 管线回归，全部通过。
- 实时验证：无 Cookie 401、跨源 Origin 403；加固后 `ai_image` 真实出图正常。
