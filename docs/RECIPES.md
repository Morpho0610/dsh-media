# Agnes 图片生成与视频生成用法

两个工具都走 Agnes 的 OpenAI 兼容接口（默认 Base URL `https://apihub.agnes-ai.com`；
国内站 Key 需在设置页把 Base URL 改成 `https://api.agnes-ai.cn`），设置页填一次
Agnes API Key 即可共用。

## 图片生成 `agnes_image`

### 文生图

```jsonc
{ "prompt": "白色影棚里的玻璃立方体，柔和阴影，高细节", "size": "1K", "ratio": "1:1" }
```

`size` 支持 `1K` / `2K` / `3K` / `4K`，也可传 `1024x768` 这类像素尺寸（此时忽略 `ratio`）。
`ratio` 支持 `1:1` / `3:4` / `4:3` / `16:9` / `9:16` / `2:3` / `3:2` / `21:9`。

### 图生图

```jsonc
{
  "prompt": "把这张图改成电影感赛博朋克风格，保留主体与构图",
  "size": "1K",
  "ratio": "16:9",
  "image": ["ai-images/ai-20261206-101500-ab12cd.jpg"]
}
```

`image` 中的工作区相对路径会读成 data URI；公网 URL 原样传给 Agnes。

### 多图合成

```jsonc
{
  "prompt": "把两个角色合成到同一场战斗里，动态光效，电影构图",
  "size": "2K",
  "ratio": "16:9",
  "image": ["https://example.com/a.png", "https://example.com/b.png"]
}
```

## 视频生成 `agnes_video`

视频是异步任务：Host 提交 `POST /v1/videos`，拿到 `video_id`，每 2 秒轮询
`GET /agnesapi?video_id=...&model_name=...`，完成后下载到工作区。

### 文生视频

```jsonc
{
  "mode": "text",
  "prompt": "雨后的未来城市街道，霓虹灯倒映在地面，一辆银色跑车缓慢驶过，电影级运镜",
  "seconds": 5,
  "size": "720P",
  "aspect_ratio": "16:9"
}
```

### 首尾帧控制

```jsonc
{
  "mode": "keyframe",
  "prompt": "人物从首帧姿态自然转身走向窗边，镜头缓慢推进，平滑过渡到尾帧构图",
  "seconds": 5,
  "first_frame": "https://example.com/first.png",
  "last_frame": "https://example.com/last.png"
}
```

`first_frame` 与 `last_frame` 至少给一个，且都必须是公网 URL。

### 多模态参考

```jsonc
{
  "mode": "reference",
  "prompt": "以 <Picture 1> 中的角色和美术风格为参考，角色在花田中奔跑，低机位跟拍",
  "seconds": 5,
  "aspect_ratio": "9:16",
  "images": ["https://example.com/character.png"]
}
```

`images` 最多 8 张（flash 5 张），`audios` 最多 3 段，`videos` 最多 1 个（flash 不支持）。
提示词里用 `<Picture N>` / `<Audio N>` / `<Video N>` 指代对应素材。

## 参数限制速查

| 参数 | 规则 |
|---|---|
| `seconds` | 4-12 的整数 |
| `size`（视频） | `720P` / `1080P` / `1K` / `2K`；`agnes-video-2.5-flash` 仅 `720P` |
| `aspect_ratio` | `21:9` / `16:9` / `4:3` / `1:1` / `3:4` / `9:16` |
| 素材 | 公网可访问 URL，Agnes 服务端自行拉取 |
| 模式互斥 | `text` 不收素材；`keyframe` 只收首/尾帧；`reference` 至少一类参考素材 |

## 环境变量（仅离线测试用）

- `DSH_MEDIA_AGNES_BASE_URL`：把 Agnes 请求指向本地 mock（会放行 HTTP 环回地址）。
