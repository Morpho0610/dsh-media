/**
 * AI media toolkit: text-to-image (Cloudflare Workers AI) and async video generation
 * (Zhipu CogVideoX) with a browser settings page.
 *
 * Settings live in `<DSH_HOME>/integrations/dsh-media/settings.json` so a browser save takes
 * effect without reloading the plugin. Secret values never enter that file: the browser writes
 * them through `ctx.credentials` under reference names, and every response carries only
 * presence metadata from `credentials.describe()`.
 *
 * The two capabilities are gated per model step with `tools.register(..., { when })`, so
 * turning a switch off removes the tool from the agent's tool list instead of failing at call
 * time.
 * @module @local/dsh-media
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { defineTool } from '@deepseek-ai/dsh-tools'

const run = promisify(execFile)

const name = 'tool-media'
const inject = ['tools', 'connection']

/** Cloudflare Workers AI image limits, unchanged from the single-purpose plugin. */
const EDGE_MIN = 256
const EDGE_MAX = 1920
const PROMPT_MAX = 2048

/** Zhipu CogVideoX limits verified against the official OpenAPI. */
const VIDEO_PROMPT_MAX = 512
const VIDEO_IMAGE_MAX_BYTES = 5 * 1024 * 1024
const VIDEO_POLL_INTERVAL_MS = 5000
const VIDEO_POLL_TIMEOUT_MS = 600000

/** One image request: multi-megabyte base64 upload plus distilled 4-step inference. */
const IMAGE_REQUEST_TIMEOUT_MS = 120000
/** One video tool call: submit, poll, download, and (for composed modes) ffmpeg assembly. */
const VIDEO_TOOL_TIMEOUT_MS = 900000

const IMAGE_MODEL_PATTERN = /^@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/
const SIZE_PATTERN = /^\d{3,4}x\d{3,4}$/

/**
 * Zhipu OpenAPI base. `DSH_MEDIA_ZHIPU_BASE_URL` exists only so an offline harness can point the
 * pipeline at a local mock; production leaves it unset.
 */
const ZHIPU_BASE = (typeof process.env.DSH_MEDIA_ZHIPU_BASE_URL === 'string' && process.env.DSH_MEDIA_ZHIPU_BASE_URL.trim() !== '')
  ? process.env.DSH_MEDIA_ZHIPU_BASE_URL.trim().replace(/\/+$/, '')
  : 'https://open.bigmodel.cn/api/paas/v4'

const DEFAULTS = {
  enableImage: true,
  enableVideo: true,
  apiKeyEnv: 'CF_API_TOKEN',
  accountIdEnv: 'CF_ACCOUNT_ID',
  accountId: '',
  model: '@cf/black-forest-labs/flux-2-klein-4b',
  outputDir: 'ai-images',
  zhipuRef: 'ZHIPU_API_KEY',
  videoModel: 'cogvideox-flash',
  videoSize: '1280x960',
  videoDuration: 5,
  videoOutputDir: 'ai-videos',
}

/** Text fields the settings page may patch; every one is non-secret. */
const TEXT_FIELDS = [
  'apiKeyEnv', 'accountIdEnv', 'accountId', 'model', 'outputDir',
  'zhipuRef', 'videoModel', 'videoSize', 'videoOutputDir',
]

/**
 * Harness home directory, matching the host's own default resolution.
 * @returns the absolute directory holding `.credentials.yaml` and plugin state.
 */
function homeDir() {
  const env = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return env !== '' ? env : join(homedir(), '.dsh')
}

/** Absolute path of the plugin's settings document. */
function settingsFile() {
  return join(homeDir(), 'integrations', 'dsh-media', 'settings.json')
}

/** In-memory settings cache keyed by file identity, so per-step gating costs one `stat`. */
const cache = { mtimeMs: -1, size: -1, value: undefined }

/**
 * Read the settings document, falling back to the last good value or defaults.
 * The synchronous path keeps `when` predicates cheap; the document is tiny.
 * @returns the merged non-secret settings.
 */
function readSettings() {
  const path = settingsFile()
  try {
    const info = statSync(path)
    if (cache.value !== undefined && cache.mtimeMs === info.mtimeMs && cache.size === info.size) return cache.value
    const merged = mergeSettings(JSON.parse(readFileSync(path, 'utf8')))
    cache.mtimeMs = info.mtimeMs
    cache.size = info.size
    cache.value = merged
    return merged
  } catch {
    return cache.value ?? { ...DEFAULTS }
  }
}

/**
 * Merge a stored settings object over defaults, ignoring blank strings and wrong types.
 * @param raw - parsed settings document.
 * @returns the resolved settings.
 */
function mergeSettings(raw) {
  const out = { ...DEFAULTS }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const field of TEXT_FIELDS) {
    const value = raw[field]
    if (typeof value === 'string' && value.trim() !== '') out[field] = value.trim()
  }
  for (const field of ['enableImage', 'enableVideo']) {
    if (typeof raw[field] === 'boolean') out[field] = raw[field]
  }
  if (Number.isInteger(raw.videoDuration) && raw.videoDuration > 0) out.videoDuration = raw.videoDuration
  return out
}

/**
 * Persist a patch over the current settings document.
 * @param patch - fields to merge; unknown keys are ignored by {@link mergeSettings}.
 * @returns the new resolved settings.
 */
async function saveSettings(patch) {
  const path = settingsFile()
  const current = readSettings()
  const next = mergeSettings({ ...current, ...patch })
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomBytes(3).toString('hex')}.tmp`
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  await rename(temporary, path)
  // Non-secret, but it names the Cloudflare account and output layout: keep it owner-only.
  await chmod(path, 0o600)
  const info = await stat(path)
  cache.mtimeMs = info.mtimeMs
  cache.size = info.size
  cache.value = next
  return next
}

/**
 * Tighten an already-existing settings document to owner-only.
 * Files written by earlier builds kept the umask default; the next save would fix them,
 * but startup normalization makes the current state correct immediately.
 */
async function ensureSettingsPermissions() {
  try {
    await chmod(settingsFile(), 0o600)
  } catch {
    // Absent file or read-only home: nothing to tighten.
  }
}

/**
 * Read one named secret through the credential service, falling back to the launch environment.
 * @param ctx - plugin context that may carry the credentials service.
 * @param ref - credential reference name.
 * @returns the value, or undefined when none is stored.
 */
async function resolveSecret(ctx, ref) {
  const read = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    const hit = await credentials.resolve(ref)
    return hit === undefined ? undefined : read(hit.value)
  }
  return read(process.env[ref])
}

/**
 * Presence metadata for the settings page: never the value.
 * @param ctx - plugin context that may carry the credentials service.
 * @param refs - reference names to describe in one call.
 * @returns one entry per reference.
 */
async function describeCredentials(ctx, refs) {
  const out = {}
  const credentials = ctx.get('credentials')
  for (const ref of refs) {
    if (credentials === undefined) {
      const value = typeof process.env[ref] === 'string' && process.env[ref].trim() !== ''
      out[ref] = { configured: value, source: value ? 'environment' : undefined }
      continue
    }
    try {
      const info = await credentials.describe(ref)
      out[ref] = { configured: info.configured === true, source: info.source }
    } catch {
      out[ref] = { configured: false }
    }
  }
  return out
}

/**
 * The directory the calling session works in, used to resolve relative output paths.
 * @param ctx - plugin context that may carry the working-directory service.
 * @param exec - execution identity of the calling agent.
 * @returns an absolute directory.
 */
function workingDirOf(ctx, exec) {
  try {
    const service = ctx.get('workingDirectory')
    const directory = service?.get(exec.agent?.session)
    if (typeof directory === 'string' && directory !== '') return directory
  } catch {
    // Directory lookup must never fail generation.
  }
  return process.cwd()
}

/**
 * Resolve a configured output directory against the session workspace.
 * @param base - session workspace directory.
 * @param configured - configured directory, absolute or workspace-relative.
 * @returns an absolute directory.
 */
function outputDirOf(base, configured) {
  return isAbsolute(configured) ? configured : join(base, configured)
}

/**
 * Build a filesystem-safe, chronologically sorting file name.
 * @param prefix - leading token, e.g. `ai` or `ai-video`.
 * @param extension - file extension without the dot.
 * @returns the file name.
 */
function fileName(prefix, extension) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  return `${prefix}-${stamp}-${randomBytes(3).toString('hex')}.${extension}`
}

/**
 * Identify an image container from magic bytes.
 * @param bytes - decoded image payload.
 * @returns the extension, or undefined when unrecognized.
 */
function imageExtension(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  return undefined
}

/**
 * Validate one image edge length.
 * @param label - parameter name used in the failure message.
 * @param value - candidate edge length.
 */
function checkEdge(label, value) {
  if (!Number.isInteger(value) || value < EDGE_MIN || value > EDGE_MAX) {
    throw new Error(`${label} 必须是 ${EDGE_MIN}-${EDGE_MAX} 之间的整数，收到 ${String(value)}`)
  }
}

/**
 * Greatest common divisor used only to describe an aspect ratio.
 * @param a - first positive integer.
 * @param b - second positive integer.
 * @returns the divisor, at least 1.
 */
function gcd(a, b) {
  let x = Math.abs(a)
  let y = Math.abs(b)
  while (y !== 0) {
    const next = x % y
    x = y
    y = next
  }
  return x === 0 ? 1 : x
}

/**
 * Run one Workers AI image request.
 * @param endpoint - account-scoped run URL.
 * @param token - API token.
 * @param fields - generation fields.
 * @param signal - cancellation fused with the deadline.
 * @returns the decoded image bytes.
 */
async function generateImage(endpoint, token, fields, signal) {
  const form = new FormData()
  form.append('prompt', fields.prompt)
  form.append('width', String(fields.width))
  form.append('height', String(fields.height))
  if (fields.seed !== undefined) form.append('seed', String(fields.seed))
  if (fields.guidance !== undefined) form.append('guidance', String(fields.guidance))

  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      body: form,
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw new Error('图片生成超时或已取消')
    const cause = error?.cause?.code ?? error?.cause?.message
    throw new Error(`无法连接 Workers AI（${endpoint}）：${cause ?? error.message}`)
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(`Cloudflare 拒绝了 API Token（HTTP ${response.status}）：请确认 Token 具有 Workers AI 读写权限`)
  }

  let payload
  try {
    payload = await response.json()
  } catch {
    if (signal.aborted) throw new Error('图片生成超时或已取消')
    throw new Error(`Workers AI 返回的不是 JSON（HTTP ${response.status}）`)
  }

  if (!response.ok || payload?.success === false) {
    const detail = Array.isArray(payload?.errors) && payload.errors.length > 0
      ? payload.errors.map(item => item?.message ?? String(item)).join('；')
      : `HTTP ${response.status}`
    throw new Error(`Workers AI 生成失败：${detail}`)
  }

  const base64 = payload?.result?.image
  if (typeof base64 !== 'string' || base64 === '') throw new Error('Workers AI 没有返回图片数据')
  return Buffer.from(base64.replace(/^data:[^;,]+;base64,/, ''), 'base64')
}

/* ------------------------------------------------------------------ video ---- */

/**
 * Encode a local image as a data URI for `image_url`.
 * @param path - absolute image path.
 * @returns the data URI.
 */
async function imageDataUri(path) {
  const info = await stat(path)
  if (info.size > VIDEO_IMAGE_MAX_BYTES) {
    throw new Error(`参考图 ${path} 为 ${(info.size / 1024 / 1024).toFixed(1)} MB，超过智谱 5 MB 上限`)
  }
  const bytes = await readFile(path)
  const extension = imageExtension(bytes)
  if (extension === undefined) throw new Error(`参考图 ${path} 不是可识别的 JPEG/PNG/WebP`)
  const mime = extension === 'jpg' ? 'image/jpeg' : `image/${extension}`
  return `data:${mime};base64,${bytes.toString('base64')}`
}

/**
 * One Zhipu OpenAPI call.
 * @param path - path below the API base.
 * @param key - API key (never logged).
 * @param init - request overrides.
 * @returns the parsed JSON body.
 */
async function zhipuRequest(path, key, init, signal) {
  let response
  try {
    response = await fetch(`${ZHIPU_BASE}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw cancelledError()
    const cause = error?.cause?.code ?? error?.cause?.message
    throw new Error(`无法连接智谱开放平台：${cause ?? error.message}`)
  }

  const text = await response.text()
  let payload
  try {
    payload = text === '' ? {} : JSON.parse(text)
  } catch {
    throw new Error(`智谱接口返回的不是 JSON（HTTP ${response.status}）`)
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(`智谱拒绝了 API Key（HTTP ${response.status}）：请确认 Key 有效且已开通 CogVideoX 权限`)
  }
  if (!response.ok) {
    const message = payload?.error?.message ?? payload?.message ?? `HTTP ${response.status}`
    throw new Error(`智谱接口失败：${message}`)
  }
  return payload
}

/** The cancellation error every long stage raises. */
function cancelledError() {
  return new Error('视频生成已取消（远端任务无法撤销，会按其自身超时结束）')
}

/**
 * Submit one video generation task.
 * @param key - Zhipu API key.
 * @param body - model, prompt, size, fps, watermark, and optional image_url.
 * @param signal - caller cancellation.
 * @returns the task id.
 */
async function submitVideo(key, body, signal) {
  const payload = await zhipuRequest('/videos/generations', key, {
    method: 'POST',
    body: JSON.stringify(body),
  }, signal)
  const id = payload?.id
  if (typeof id !== 'string' || id === '') throw new Error('智谱没有返回任务 id')
  return id
}

/**
 * Poll one task until it settles, honoring caller cancellation and the polling deadline.
 * @param key - Zhipu API key.
 * @param id - task id.
 * @param signal - cancellation signal (already fused with the deadline).
 * @returns the first video result entry.
 */
async function pollVideo(key, id, signal) {
  for (;;) {
    if (signal.aborted) throw cancelledError()
    await sleep(VIDEO_POLL_INTERVAL_MS, signal)
    const result = await zhipuRequest(`/async-result/${encodeURIComponent(id)}`, key, { method: 'GET' }, signal)
    const status = result?.task_status
    if (status === 'SUCCESS') {
      const videos = Array.isArray(result.video_result) ? result.video_result : []
      const first = videos[0]
      if (first === undefined || typeof first.url !== 'string' || first.url === '') {
        throw new Error(`任务 ${id} 成功但没有视频结果`)
      }
      return first
    }
    if (status === 'FAIL') {
      const reason = result?.error?.message ?? result?.message ?? '未知原因'
      throw new Error(`任务 ${id} 失败：${reason}`)
    }
  }
}

/**
 * Sleep that rejects as soon as the signal aborts.
 * @param ms - duration.
 * @param signal - cancellation signal.
 */
function sleep(ms, signal) {
  return new Promise((resolvePromise, reject) => {
    if (signal.aborted) {
      reject(cancelledError())
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(cancelledError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Resolve a workspace directory through its symlinks, falling back to the lexical path.
 * @param base - session workspace.
 * @returns the real path used for containment checks.
 */
async function realWorkspace(base) {
  try {
    return await realpath(base)
  } catch {
    return resolve(base)
  }
}

/**
 * Reject a path that escapes the workspace, including through a symlinked ancestor.
 * @param base - session workspace.
 * @param candidate - existing or prospective path.
 * @param label - parameter name for failure messages.
 * @returns the real path inside the workspace.
 */
async function assertInsideWorkspace(base, candidate, label) {
  const root = await realWorkspace(base)
  let current = candidate
  const suffix = []
  for (;;) {
    try {
      const real = await realpath(current)
      const effective = suffix.length === 0 ? real : join(real, ...suffix)
      const rel = relative(root, effective)
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`${label} 必须位于工作区内（工作区：${root}），收到 ${JSON.stringify(candidate)}`)
      }
      return effective
    } catch (error) {
      if (error instanceof Error && error.message.startsWith(`${label} 必须位于工作区内`)) throw error
      if (error?.code !== 'ENOENT') {
        throw new Error(`${label} 路径不可解析：${error instanceof Error ? error.message : String(error)}`)
      }
      const parent = dirname(current)
      if (parent === current) throw new Error(`${label} 路径不可解析：${JSON.stringify(candidate)}`)
      suffix.unshift(basename(current))
      current = parent
    }
  }
}

/**
 * Run one ffmpeg/ffprobe child, converting cancellation into the shared error.
 * @param command - executable name.
 * @param args - argument vector, never a shell string.
 * @param signal - cancellation signal; aborting kills the child.
 * @returns stdout.
 */
async function runMedia(command, args, signal) {
  try {
    const { stdout } = await run(command, args, { signal })
    return stdout
  } catch (error) {
    if (signal.aborted) throw cancelledError()
    throw error
  }
}

/**
 * Whether a hostname is loopback, link-local, or a private address.
 * @param hostname - URL hostname.
 * @returns true for addresses a remote video URL must never target.
 */
function isPrivateHostname(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0') return true
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true
  const octets = host.split('.')
  if (octets.length !== 4) return false
  const [a, b] = octets.map(Number)
  if (!Number.isInteger(a) || !Number.isInteger(b)) return false
  if (a === 127 || a === 10 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  return false
}

/**
 * Restrict the download target: only HTTPS, and never a private/loopback address.
 * The URL comes from the provider response, so it is treated as untrusted input.
 * @param raw - provider-supplied video URL.
 * @returns the parsed URL.
 */
function assertDownloadUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error('智谱返回的视频链接不是合法 URL')
  }
  const mockAllowed = typeof process.env.DSH_MEDIA_ZHIPU_BASE_URL === 'string'
    && process.env.DSH_MEDIA_ZHIPU_BASE_URL.trim() !== ''
  if (url.protocol === 'http:') {
    // Plain HTTP is acceptable only for the loopback mock used by the offline harness.
    if (!(mockAllowed && isPrivateHostname(url.hostname))) {
      throw new Error(`视频链接必须使用 HTTPS，拒绝 ${url.protocol}`)
    }
    return url
  }
  if (url.protocol !== 'https:') throw new Error(`视频链接必须使用 HTTPS，拒绝 ${url.protocol}`)
  if (isPrivateHostname(url.hostname)) {
    throw new Error(`视频链接指向内网地址，拒绝下载：${url.hostname}`)
  }
  return url
}

/**
 * Download one settled video to a local path.
 * @param url - temporary video URL.
 * @param path - destination path.
 * @param signal - cancellation signal.
 * @returns the byte length.
 */
async function downloadVideo(url, path, signal) {
  const target = assertDownloadUrl(url)
  let response
  try {
    response = await fetch(target, { signal })
  } catch (error) {
    if (signal.aborted) throw cancelledError()
    throw new Error(`下载视频失败：${error.message}`)
  }
  if (!response.ok) throw new Error(`下载视频失败：HTTP ${response.status}`)
  const MAX_BYTES = 256 * 1024 * 1024
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    throw new Error(`视频文件超过 ${MAX_BYTES / 1024 / 1024} MB 上限，拒绝下载`)
  }
  if (response.body === null) throw new Error('下载视频失败：响应没有内容')
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    if (signal.aborted) throw cancelledError()
    total += chunk.byteLength
    if (total > MAX_BYTES) throw new Error(`视频文件超过 ${MAX_BYTES / 1024 / 1024} MB 上限，已中止下载`)
    chunks.push(Buffer.from(chunk))
  }
  const bytes = Buffer.concat(chunks, total)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes)
  return bytes.byteLength
}

/**
 * Probe a clip's duration in seconds.
 * @param path - media path.
 * @param signal - cancellation signal.
 * @returns the duration.
 */
async function probeDuration(path, signal) {
  const stdout = await runMedia('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path,
  ], signal)
  const value = Number.parseFloat(stdout.trim())
  if (!Number.isFinite(value) || value <= 0) throw new Error(`无法读取视频时长：${path}`)
  return value
}

/**
 * Extract the last frame of a clip for relay chaining.
 * @param clip - source clip.
 * @param framePath - destination JPEG.
 * @param signal - cancellation signal.
 */
async function extractLastFrame(clip, framePath, signal) {
  try {
    await runMedia('ffmpeg', ['-v', 'error', '-y', '-sseof', '-0.1', '-i', clip, '-frames:v', '1', '-q:v', '2', framePath], signal)
  } catch (error) {
    if (signal.aborted) throw cancelledError()
    throw new Error(`提取接力尾帧失败（需要 ffmpeg）：${error.message}`)
  }
}

/**
 * Concatenate clips into one file, with optional cross-fade.
 * @param clips - ordered clip paths.
 * @param output - destination path.
 * @param fade - cross-fade seconds; 0 means a hard cut.
 * @param signal - cancellation signal; aborting kills the encoder.
 */
async function composeClips(clips, output, fade, signal) {
  await mkdir(dirname(output), { recursive: true })
  const args = ['-v', 'error', '-y']
  for (const clip of clips) args.push('-i', clip)

  if (clips.length === 1 || fade <= 0) {
    const streams = clips.map((_clip, index) => `[${index}:v]`).join('')
    args.push(
      '-filter_complex', `${streams}concat=n=${clips.length}:v=1:a=0[v]`,
      '-map', '[v]', '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p',
      output,
    )
    await runMedia('ffmpeg', args, signal)
    return
  }

  const durations = await Promise.all(clips.map(clip => probeDuration(clip, signal)))
  const parts = []
  let offset = 0
  let label = '0:v'
  for (let index = 1; index < clips.length; index += 1) {
    offset += durations[index - 1] - fade
    const next = index < clips.length - 1 ? `x${index}` : 'v'
    parts.push(`[${label}][${index}:v]xfade=transition=fade:duration=${fade}:offset=${offset.toFixed(3)}[${next}]`)
    label = next
  }
  args.push(
    '-filter_complex', parts.join(';'),
    '-map', '[v]', '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p',
    output,
  )
  await runMedia('ffmpeg', args, signal)
}

/**
 * Resolve one model-provided local image path inside the session workspace.
 * @param base - session workspace.
 * @param raw - absolute or workspace-relative path.
 * @param label - parameter name for failure messages.
 * @returns the absolute path.
 */
async function resolveLocalImage(base, raw, label) {
  const resolved = isAbsolute(raw) ? resolve(raw) : resolve(base, raw)
  let info
  try {
    info = await stat(resolved)
  } catch {
    throw new Error(`${label} 指向的图片不存在：${JSON.stringify(raw)}`)
  }
  if (!info.isFile()) throw new Error(`${label} 必须指向一个文件：${JSON.stringify(raw)}`)
  return await assertInsideWorkspace(base, resolved, label)
}

/* ------------------------------------------------------------------ tools ---- */

/**
 * Register the media tools and the settings RPC. Registration uses `when` so a switch
 * change is visible on the next model step without reloading the plugin.
 * @param ctx - plugin context carrying `tools`, `connection`, and optional services.
 * @param config - row-level fallbacks beneath the browser-managed settings document.
 */
function apply(ctx, config) {
  const rowConfig = config !== null && typeof config === 'object' ? config : {}
  void ensureSettingsPermissions()

  /**
   * Effective settings: the settings document first, row config as fallback for blank fields.
   * @returns the resolved settings.
   */
  const settings = () => mergeSettings({ ...rowConfig, ...readSettings() })

  /* ---- settings RPC over the authenticated /api carrier ---- */

  const fetchRegistry = ctx.connection?.fetch
  if (typeof fetchRegistry?.register === 'function') {
    ctx.effect(() => fetchRegistry.register({
      path: '/api/dsh-media/settings',
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
        if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
          return new Response('content type must be application/json', { status: 415 })
        }
        // The page sends a small JSON object; anything larger is hostile.
        const declared = Number(request.headers.get('content-length') ?? '0')
        if (Number.isFinite(declared) && declared > 64 * 1024) {
          return new Response('body too large', { status: 413 })
        }
        let message
        try {
          message = await request.json()
        } catch {
          return new Response('body is not JSON', { status: 400 })
        }
        const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : 'invalid-request'
        const call = message?.payload
        const valid = message !== null && typeof message === 'object' && message.type === 'client-request'
          && typeof message.rpcId === 'string' && message.method === 'dsh-media/settings'
          && call !== null && typeof call === 'object' && typeof call.method === 'string'
        if (!valid) return reply(rpcId, { ok: false, error: { code: 'gateway/bad-request', message: 'Invalid media settings request.' } })

        try {
          const result = await settingsHandler(ctx, call.method, call.payload)
          return reply(rpcId, result)
        } catch (error) {
          return reply(rpcId, { ok: false, error: { code: 'dsh-media/failed', message: error instanceof Error ? error.message : String(error) } })
        }
      },
    }), 'dsh-media: settings RPC')
  }

  /* ---- ai_image ---- */

  ctx.tools.register(defineTool({
    name: 'ai_image',
    description: '按文字描述生成图片（Cloudflare Workers AI · FLUX.2 [klein]）：生成一张图片存到工作区，只返回路径，可直接用 present 展示。',
    timeoutMs: IMAGE_REQUEST_TIMEOUT_MS,
    parameters: {
      prompt: { type: 'string', required: true, description: `图片内容描述，1-${PROMPT_MAX} 字符，英文效果最好。` },
      width: { type: 'integer', description: `宽度像素，默认 1024，范围 ${EDGE_MIN}-${EDGE_MAX}。` },
      height: { type: 'integer', description: `高度像素，默认 1024，范围 ${EDGE_MIN}-${EDGE_MAX}；与宽度一起决定比例。` },
      seed: { type: 'integer', description: '随机种子（非负整数）：相同种子与参数可复现同一张图。' },
      guidance: { type: 'number', description: '提示词跟随强度（非负数），越大越贴合描述；不填用模型默认值。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true, description: '写入的图片绝对路径。' },
          model: { type: 'string', required: true, description: '生图模型 id。' },
          width: { type: 'integer', required: true, description: '图片宽度。' },
          height: { type: 'integer', required: true, description: '图片高度。' },
          seed: { type: 'integer', description: '使用了请求中的 seed 时回传。' },
          bytes: { type: 'integer', required: true, description: '文件字节数。' },
        },
      },
      render: (_args, value) => {
        const ratio = gcd(value.width, value.height)
        const ratioText = value.width % ratio === 0 && value.height % ratio === 0
          ? `（${value.width / ratio}:${value.height / ratio}）`
          : ''
        const seedText = value.seed === undefined ? '' : `，seed ${value.seed}`
        return [{
          type: 'text',
          text: `已生成图片 ${value.width}×${value.height}${ratioText}${seedText}，${Math.round(value.bytes / 1024)} KB：${value.path}`,
        }]
      },
    },
    presentCall: args => ({ card: 'generic', title: `生成图片：${args.prompt.slice(0, 40)}`, kind: 'other', rawInput: {} }),
    async execute(args, exec) {
      const settingsNow = settings()
      const prompt = args.prompt.trim()
      if (prompt === '') throw new Error('prompt 不能为空')
      if (prompt.length > PROMPT_MAX) throw new Error(`prompt 超过 ${PROMPT_MAX} 字符（收到 ${prompt.length}）`)
      if (!IMAGE_MODEL_PATTERN.test(settingsNow.model)) {
        throw new Error(`模型 id 不合法：${JSON.stringify(settingsNow.model)}，应形如 @cf/black-forest-labs/flux-2-klein-4b`)
      }
      const width = args.width ?? 1024
      const height = args.height ?? 1024
      checkEdge('width', width)
      checkEdge('height', height)
      if (args.seed !== undefined && (!Number.isInteger(args.seed) || args.seed < 0)) {
        throw new Error(`seed 必须是非负整数，收到 ${String(args.seed)}`)
      }
      if (args.guidance !== undefined && (!Number.isFinite(args.guidance) || args.guidance < 0)) {
        throw new Error(`guidance 必须是非负数，收到 ${String(args.guidance)}`)
      }

      const token = await resolveSecret(ctx, settingsNow.apiKeyEnv)
      if (token === undefined) {
        throw new Error(`未找到凭证「${settingsNow.apiKeyEnv}」：请在设置页或 ~/.dsh/.credentials.yaml 的 refs 下保存 Cloudflare API Token`)
      }
      const accountId = settingsNow.accountId !== '' ? settingsNow.accountId : await resolveSecret(ctx, settingsNow.accountIdEnv)
      if (accountId === undefined) throw new Error(`未找到 Cloudflare Account ID（「${settingsNow.accountIdEnv}」或插件配置 accountId）`)

      const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${settingsNow.model}`
      const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(IMAGE_REQUEST_TIMEOUT_MS)])
      const bytes = await generateImage(endpoint, token, { prompt, width, height, seed: args.seed, guidance: args.guidance }, signal)

      const extension = imageExtension(bytes)
      if (extension === undefined) throw new Error('Workers AI 返回的数据不是可识别的图片（JPEG/PNG/WebP）')

      const workspace = workingDirOf(ctx, exec)
      let directory = outputDirOf(workspace, settingsNow.outputDir)
      if (!isAbsolute(settingsNow.outputDir)) {
        directory = await assertInsideWorkspace(workspace, directory, '图片输出目录')
      }
      const path = join(directory, fileName('ai', extension))
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        await writeFile(path, bytes)
      } catch (error) {
        throw new Error(`无法写入图片 ${path}：${error.message}`)
      }

      return {
        path,
        model: settingsNow.model,
        width,
        height,
        ...(args.seed === undefined ? {} : { seed: args.seed }),
        bytes: bytes.byteLength,
      }
    },
  }), { when: () => settings().enableImage === true })

  /* ---- ai_video ---- */

  ctx.tools.register(defineTool({
    name: 'ai_video',
    description: '按文字或首帧图生成视频（智谱 CogVideoX）。支持 single（单条）、relay（首尾帧接力）、storyboard（分镜批量出片）三种模式；异步提交后轮询下载，只返回工作区内的视频路径。',
    timeoutMs: VIDEO_TOOL_TIMEOUT_MS,
    parameters: {
      prompt: {
        type: 'string',
        description: `视频画面/运动描述，1-${VIDEO_PROMPT_MAX} 字符；storyboard 模式下可作为 shots 未提供 prompt 时的默认值。`,
      },
      image: {
        type: 'string',
        description: '可选首帧图片路径（工作区内，jpeg/png/webp）。给了就是图生视频。',
      },
      mode: {
        type: 'string',
        description: '生成模式：single（默认，生成一条）、relay（首尾帧接力，每条用上一段尾帧作下一段首帧）、storyboard（按 shots 逐镜生成并拼接）。',
      },
      clips: {
        type: 'integer',
        description: 'relay 模式的接力段数，默认 2，范围 1-6。',
      },
      shots: {
        type: 'array',
        description: 'storyboard 模式的分镜列表；每项为 { prompt, image? }。',
      },
      model: { type: 'string', description: '覆盖默认视频模型：cogvideox-flash（5 秒、仅首帧）或 cogvideox-3（5/10 秒、可首尾帧）。' },
      size: { type: 'string', description: '分辨率，默认 1280x960；flash 支持 1280x960 / 1920x1080 / 1080x1920。' },
      duration: { type: 'integer', description: '单段时长（秒）。flash 只支持 5；cogvideox-3 支持 5 或 10。' },
      fade: { type: 'number', description: '拼接时交叉淡化秒数，默认 0.6；0 表示硬切。仅 relay/storyboard 生效。' },
      watermark: { type: 'boolean', description: '是否保留平台「AI生成」水印，默认 false。' },
      out: { type: 'string', description: '输出文件名或工作区相对路径；省略则写到视频输出目录。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true, description: '成片绝对路径。' },
          mode: { type: 'string', required: true, description: 'single / relay / storyboard。' },
          model: { type: 'string', required: true, description: '实际使用的视频模型。' },
          size: { type: 'string', required: true, description: '实际使用的分辨率。' },
          duration: { type: 'integer', required: true, description: '单段时长（秒）。' },
          clips: {
            type: 'array',
            required: true,
            description: '每一段的本地路径与时长。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                seconds: { type: 'number', required: true },
              },
            },
          },
          bytes: { type: 'integer', required: true, description: '成片字节数。' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已生成视频（${value.mode} · ${value.model} · ${value.size} · ${value.duration}s × ${value.clips.length} 段），${Math.round(value.bytes / 1024)} KB：${value.path}`,
      }],
    },
    presentCall: args => ({ card: 'generic', title: `生成视频：${String(args.prompt ?? args.mode ?? 'video').slice(0, 36)}`, kind: 'other', rawInput: {} }),
    async execute(args, exec) {
      const settingsNow = settings()
      const workspace = workingDirOf(ctx, exec)
      const mode = normalizeMode(args.mode)
      const model = typeof args.model === 'string' && args.model.trim() !== '' ? args.model.trim() : settingsNow.videoModel
      const size = typeof args.size === 'string' && args.size.trim() !== '' ? args.size.trim() : settingsNow.videoSize
      const duration = args.duration ?? settingsNow.videoDuration
      const fade = args.fade === undefined ? 0.6 : args.fade

      if (!SIZE_PATTERN.test(size)) throw new Error(`size 不合法：${JSON.stringify(size)}，应形如 1280x960`)
      if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error(`model 不合法：${JSON.stringify(model)}`)
      if (!Number.isInteger(duration) || duration <= 0) throw new Error(`duration 必须是正整数秒，收到 ${String(duration)}`)
      if (model === 'cogvideox-flash' && duration !== 5) throw new Error('cogvideox-flash 只支持 5 秒：请把 duration 设为 5 或换用 cogvideox-3')
      if (model !== 'cogvideox-flash' && duration !== 5 && duration !== 10) throw new Error(`${model} 只支持 5 或 10 秒，收到 ${duration}`)
      if (!Number.isFinite(fade) || fade < 0 || fade > 4) throw new Error(`fade 必须在 0-4 秒之间，收到 ${String(fade)}`)

      const key = await resolveSecret(ctx, settingsNow.zhipuRef)
      if (key === undefined) {
        throw new Error(`未找到凭证「${settingsNow.zhipuRef}」：请在设置页或 ~/.dsh/.credentials.yaml 的 refs 下保存智谱 API Key`)
      }

      const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(VIDEO_POLL_TIMEOUT_MS)])
      const workDir = join(tmpdir(), `dsh-media-${randomBytes(4).toString('hex')}`)
      await mkdir(workDir, { recursive: true, mode: 0o700 })
      const clips = []
      const tasks = []

      try {

        if (mode === 'single' || mode === 'relay') {
          const basePrompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
          if (basePrompt === '') throw new Error('prompt 不能为空')
          if (basePrompt.length > VIDEO_PROMPT_MAX) throw new Error(`prompt 超过 ${VIDEO_PROMPT_MAX} 字符（收到 ${basePrompt.length}）`)
          const count = mode === 'relay' ? clampInteger(args.clips ?? 2, 1, 6, 'clips') : 1
          let firstFrame = typeof args.image === 'string' && args.image.trim() !== ''
            ? await resolveLocalImage(workspace, args.image.trim(), 'image')
            : undefined

          for (let index = 0; index < count; index += 1) {
            const body = {
              model,
              prompt: basePrompt,
              size,
              fps: 30,
              watermark_enabled: args.watermark === true,
            }
            if (model !== 'cogvideox-flash') body.duration = duration
            if (firstFrame !== undefined) body.image_url = await imageDataUri(firstFrame)

            const id = await submitVideo(key, body, signal)
            tasks.push(id)
            const result = await pollVideo(key, id, signal)
            const clipPath = join(workDir, `clip-${String(index + 1).padStart(2, '0')}.mp4`)
            await downloadVideo(result.url, clipPath, signal)
            clips.push({ path: clipPath, seconds: await probeDuration(clipPath, signal) })

            if (mode === 'relay' && index < count - 1) {
              const frame = join(workDir, `frame-${String(index + 1).padStart(2, '0')}.jpg`)
              await extractLastFrame(clipPath, frame, signal)
              firstFrame = frame
            }
          }
        } else {
          const shots = Array.isArray(args.shots) ? args.shots : []
          if (shots.length === 0) throw new Error('storyboard 模式需要 shots（至少一个分镜）')
          if (shots.length > 8) throw new Error('storyboard 最多 8 个分镜')
          const fallbackPrompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''

          for (let index = 0; index < shots.length; index += 1) {
            const shot = shots[index] ?? {}
            const shotPrompt = typeof shot.prompt === 'string' && shot.prompt.trim() !== '' ? shot.prompt.trim() : fallbackPrompt
            if (shotPrompt === '') throw new Error(`第 ${index + 1} 个分镜缺少 prompt`)
            if (shotPrompt.length > VIDEO_PROMPT_MAX) throw new Error(`第 ${index + 1} 个分镜 prompt 超过 ${VIDEO_PROMPT_MAX} 字符`)
            const body = {
              model,
              prompt: shotPrompt,
              size,
              fps: 30,
              watermark_enabled: args.watermark === true,
            }
            if (model !== 'cogvideox-flash') body.duration = duration
            if (typeof shot.image === 'string' && shot.image.trim() !== '') {
              body.image_url = await imageDataUri(await resolveLocalImage(workspace, shot.image.trim(), `shots[${index}].image`))
            }
            const id = await submitVideo(key, body, signal)
            tasks.push(id)
            const result = await pollVideo(key, id, signal)
            const clipPath = join(workDir, `shot-${String(index + 1).padStart(2, '0')}.mp4`)
            await downloadVideo(result.url, clipPath, signal)
            clips.push({ path: clipPath, seconds: await probeDuration(clipPath, signal) })
          }
        }

        const directory = outputDirOf(workspace, settingsNow.videoOutputDir)
        const target = await resolveOutputPath(workspace, directory, args.out, mode)
        await composeClips(clips.map(clip => clip.path), target, mode === 'single' ? 0 : fade, signal)
        const info = await stat(target)
        return {
          path: target,
          mode,
          model,
          size,
          duration,
          clips,
          bytes: info.size,
        }
      } catch (error) {
        // A deadline abort is not a user cancellation: name it precisely and keep the task ids.
        if (signal.aborted && !exec.signal.aborted) {
          const ids = tasks.length > 0 ? `（已提交任务 ${tasks.join(', ')}）` : ''
          throw new Error(`视频生成轮询超时：远端任务未在 ${Math.round(VIDEO_POLL_TIMEOUT_MS / 60000)} 分钟内完成${ids}`)
        }
        throw error
      } finally {
        await rm(workDir, { recursive: true, force: true })
      }
    },
  }), { when: () => settings().enableVideo === true })
}

/* ------------------------------------------------------------------ helpers ---- */

/**
 * Accept one `reply` envelope the connection RPC expects.
 * @param rpcId - request correlation id.
 * @param result - `{ ok, value }` or `{ ok: false, error }`.
 * @returns the JSON response.
 */
function reply(rpcId, result) {
  const value = result.ok === false ? { ...result, error: { ...result.error, details: result.error.details ?? {} } } : result
  return Response.json({ type: 'server-response', rpcId, result: value })
}

/**
 * Handle the settings page's two RPC methods.
 * @param ctx - plugin context.
 * @param method - `describe` or `update`.
 * @param payload - page payload.
 * @returns an RPC result envelope.
 */
async function settingsHandler(ctx, method, payload) {
  const refs = ['CF_API_TOKEN', 'CF_ACCOUNT_ID', 'ZHIPU_API_KEY']
  if (method === 'describe') {
    return {
      ok: true,
      value: {
        settings: publicSettings(),
        credentials: await describeCredentials(ctx, refs),
      },
    }
  }
  if (method === 'update') {
    const patch = payload !== null && typeof payload === 'object' ? payload : {}
    const nextPatch = {}
    for (const field of TEXT_FIELDS) {
      if (typeof patch[field] === 'string') nextPatch[field] = patch[field]
    }
    for (const field of ['enableImage', 'enableVideo']) {
      if (typeof patch[field] === 'boolean') nextPatch[field] = patch[field]
    }
    if (patch.videoDuration !== undefined) {
      if (!Number.isInteger(patch.videoDuration) || patch.videoDuration <= 0) {
        return { ok: false, error: { code: 'dsh-media/bad-request', message: 'videoDuration 必须是正整数秒' } }
      }
      nextPatch.videoDuration = patch.videoDuration
    }
    if (nextPatch.videoSize !== undefined && !SIZE_PATTERN.test(nextPatch.videoSize)) {
      return { ok: false, error: { code: 'dsh-media/bad-request', message: `videoSize 需形如 1280x960，收到 ${JSON.stringify(nextPatch.videoSize)}` } }
    }

    await saveSettings(nextPatch)

    const secretPatch = { cfToken: 'CF_API_TOKEN', zhipuKey: 'ZHIPU_API_KEY', cfAccountId: 'CF_ACCOUNT_ID' }
    const credentials = ctx.get('credentials')
    for (const [field, ref] of Object.entries(secretPatch)) {
      const value = patch[field]
      if (typeof value !== 'string' || value.trim() === '') continue
      if (credentials === undefined) {
        return { ok: false, error: { code: 'dsh-media/no-credentials', message: '本部署没有凭据服务，无法保存密钥' } }
      }
      await credentials.set(ref, value.trim())
    }

    return {
      ok: true,
      value: {
        settings: publicSettings(),
        credentials: await describeCredentials(ctx, refs),
      },
    }
  }
  return { ok: false, error: { code: 'dsh-media/bad-request', message: `未知方法：${method}` } }
}

/** The settings object exposed to the browser: non-secret fields only. */
function publicSettings() {
  const settings = readSettings()
  return {
    enableImage: settings.enableImage,
    enableVideo: settings.enableVideo,
    apiKeyEnv: settings.apiKeyEnv,
    accountIdEnv: settings.accountIdEnv,
    accountId: settings.accountId,
    model: settings.model,
    outputDir: settings.outputDir,
    zhipuRef: settings.zhipuRef,
    videoModel: settings.videoModel,
    videoSize: settings.videoSize,
    videoDuration: settings.videoDuration,
    videoOutputDir: settings.videoOutputDir,
  }
}

/**
 * Normalize the `mode` argument.
 * @param raw - caller value.
 * @returns one of the three modes.
 */
function normalizeMode(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (value === '' || value === 'single') return 'single'
  if (value === 'relay' || value === 'storyboard') return value
  throw new Error(`mode 只能是 single / relay / storyboard，收到 ${JSON.stringify(raw)}`)
}

/**
 * Clamp one integer argument into an inclusive range.
 * @param value - candidate.
 * @param min - lower bound.
 * @param max - upper bound.
 * @param label - parameter name.
 * @returns the integer.
 */
function clampInteger(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} 必须是 ${min}-${max} 之间的整数，收到 ${String(value)}`)
  }
  return value
}

/**
 * Resolve the final video path from the optional `out` argument.
 * @param workspace - session workspace root.
 * @param directory - configured output directory.
 * @param out - caller path or file name.
 * @param mode - generation mode, used for the default name.
 * @returns an absolute path inside the workspace.
 */
async function resolveOutputPath(workspace, directory, out, mode) {
  let target
  if (typeof out !== 'string' || out.trim() === '') {
    target = join(directory, fileName(`ai-video-${mode}`, 'mp4'))
  } else {
    const trimmed = out.trim()
    target = isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspace, trimmed)
    if (!target.endsWith('.mp4')) target = `${target}.mp4`
    // Lexical refusal before any directory creation: a rejected path must not leave dirs behind.
    const lexicalRoot = resolve(workspace)
    const lexicalRel = relative(lexicalRoot, target)
    if (lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
      throw new Error(`out 必须位于工作区内：${JSON.stringify(out)}`)
    }
  }
  // Create the parent first so the containment check sees the real directory, then refuse
  // an existing symlink at the target: a workspace symlink must not redirect the write out.
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const realDir = await assertInsideWorkspace(workspace, dirname(target), 'out')
  const candidate = join(realDir, basename(target))
  try {
    const info = await lstat(candidate)
    if (info.isSymbolicLink()) throw new Error(`out 不能是符号链接：${JSON.stringify(out)}`)
    if (info.isDirectory()) throw new Error(`out 不能指向目录：${JSON.stringify(out)}`)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  return candidate
}

/**
 * Test seam for the offline security harness: URL policy is asserted without a live API.
 * Production code only reaches it through `downloadVideo`.
 */
const __internals = { assertDownloadUrl, assertInsideWorkspace }

export { apply, inject, name, __internals }
