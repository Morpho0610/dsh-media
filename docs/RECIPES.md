# 视频编排：单条 / 接力式 / 分镜式

`ai_video` 的 `mode` 参数决定编排方式。三种模式共用同一个异步管线：

1. `POST /videos/generations` 提交任务，拿到 `id`；
2. 每 5 秒轮询 `GET /async-result/{id}`，直到 `SUCCESS` / `FAIL`；
3. 成功立刻下载临时链接（智谱返回的是临时 URL）；
4. 需要拼接时用 ffmpeg 合成，最后只把工作区内的路径交回会话。

## 1. single（默认）

```jsonc
{ "prompt": "镜头缓慢向前推进，晨雾中的松林", "size": "1280x960", "duration": 5 }
```

给了 `image` 就是图生视频（首帧），示例：

```jsonc
{ "prompt": "镜头缓慢拉远", "image": "ai-images/ai-20261129-101500-ab12cd.jpg" }
```

## 2. relay（首尾帧接力）

上一段的最后一帧自动抽出来，作为下一段的首帧，串成一条长片；实测流程等价于
`chain-test.sh`（`ffmpeg -sseof -0.1 -frames:v 1` 抽尾帧）。

```jsonc
{ "mode": "relay", "clips": 3, "prompt": "镜头缓慢向前推进", "image": "chain-first.jpg", "size": "1280x960" }
```

- `clips` 范围 1-6，默认 2；`image` 可选（不填则第一段走文生视频）。
- 每段的尾帧落在临时目录，成片完成后自动清理；被取消时同样清理。
- 需要本机有 `ffmpeg`（抽帧与拼接都依赖它）。

## 3. storyboard（分镜批量出片）

`shots` 是分镜数组，每项 `{ prompt, image? }`；逐镜提交、并行等待，最后按 `fade`
交叉淡化拼接（`fade: 0` 为硬切），等价于 `storyboard.py` 的 xfade 链。

```jsonc
{
  "mode": "storyboard",
  "fade": 0.6,
  "shots": [
    { "prompt": "清晨森林，镜头缓慢推进" },
    { "prompt": "溪水特写，光斑闪烁" },
    { "prompt": "远景山脊，云海流动", "image": "frame-03.jpg" }
  ]
}
```

- 最多 8 个分镜；每个 prompt ≤ 512 字符。
- 任一镜失败即整体失败，错误信息会带任务 id；已下载的分镜保留在临时目录直到
  工具返回（无论成功或失败都会清理）。
- 单镜时不做拼接，直接输出该段。

## 取消语义

工具跟随 `exec.signal`：取消会立即停止轮询/下载并清理临时目录。智谱没有撤销接口，
已提交的远端任务会按其自身超时结束，不会产生本地孤儿进程或临时文件；错误信息会
写明这一点。

## 参数速查

| 参数 | 说明 |
|---|---|
| `mode` | `single` / `relay` / `storyboard` |
| `clips` | relay 段数，1-6，默认 2 |
| `shots` | storyboard 分镜数组（≤8） |
| `image` | single/relay 的首帧（工作区内 jpeg/png/webp） |
| `model` | 默认取设置页；`cogvideox-flash`（5s、仅首帧）或 `cogvideox-3`（5/10s、可首尾帧） |
| `size` | 默认 `1280x960`；flash 支持 `1280x960` / `1920x1080` / `1080x1920` |
| `duration` | flash 仅 5；`cogvideox-3` 支持 5 或 10 |
| `fade` | 拼接淡化秒数，默认 0.6，0 为硬切 |
| `watermark` | 是否保留平台水印，默认 false |
| `out` | 输出文件名或工作区内相对路径 |


## 已知限制

- **内容安全审核**：智谱对提示词与参考图做审核，可能误杀正常描述（实测「镜头缓慢拉远，湖面…」被拒，换成英文中性描述即通过）。失败信息会原样带回审核原因，重试时换更中性的描述即可。
- **远端任务不可撤销**：取消只停止本地轮询/下载并清理临时目录；已提交的远端任务会按其超时自行结束，接口没有撤销入口。
- **拼接依赖 ffmpeg**：relay / storyboard 的抽尾帧与合成需要本机 `ffmpeg`、`ffprobe`。
