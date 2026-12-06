/**
 * AI media toolkit: text-to-image through Cloudflare Workers AI (`ai_image`), Agnes image
 * generation/editing (`agnes_image`), and asynchronous Agnes video generation (`agnes_video`),
 * with a browser settings page.
 *
 * Settings live in `<DSH_HOME>/integrations/dsh-media/settings.json` so a browser save takes
 * effect without reloading the plugin. Secret values never enter that file: the browser writes
 * them through `ctx.credentials` under reference names, and every response carries only
 * presence metadata from `credentials.describe()`.
 *
 * Every capability is gated per model step with `tools.register(..., { when })`, so turning a
 * switch off removes the tool from the agent's tool list instead of failing at call time.
 * @module @local/dsh-media
 */
import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { readFileSync, statSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { defineTool } from '@deepseek-ai/dsh-tools'

const name = 'tool-media'
const inject = ['tools', 'connection']

/** Cloudflare Workers AI image limits, unchanged from the single-purpose plugin. */
const EDGE_MIN = 256
const EDGE_MAX = 1920
const PROMPT_MAX = 2048

/** Agnes API limits, from the official quickstart and model pages. */
const AGNES_PROMPT_MAX = 512
const AGNES_IMAGE_REF_MAX_BYTES = 15 * 1024 * 1024
const AGNES_IMAGE_DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024
const AGNES_VIDEO_DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024
const AGNES_POLL_INTERVAL_MS = 2000
/** One video tool call: submit, poll, download. Video generation is genuinely slow. */
const AGNES_POLL_TIMEOUT_MS = 20 * 60 * 1000
const AGNES_VIDEO_TOOL_TIMEOUT_MS = 22 * 60 * 1000

/** One Cloudflare image request: multi-megabyte base64 upload plus distilled 4-step inference. */
const IMAGE_REQUEST_TIMEOUT_MS = 120000
/** One Agnes image request: generation plus a result download. */
const AGNES_IMAGE_TIMEOUT_MS = 180000

const IMAGE_MODEL_PATTERN = /^@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/
const AGNES_MODEL_PATTERN = /^[A-Za-z0-9._-]+$/
const SIZE_PATTERN = /^\d{3,4}x\d{3,4}$/

/** Agnes output size tiers and aspect ratios, exactly as documented. */
const AGNES_IMAGE_SIZES = ['1K', '2K', '3K', '4K']
const AGNES_IMAGE_RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9']
const AGNES_VIDEO_SIZES = ['720P', '1080P', '1K', '2K']
const AGNES_VIDEO_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']
const AGNES_VIDEO_MODES = ['text', 'keyframe', 'reference']

/** International-site host; the settings page may switch to the China site. */
const DEFAULT_AGNES_BASE = 'https://apihub.agnes-ai.com'
/**
 * `DSH_MEDIA_AGNES_BASE_URL` exists only so an offline harness can point the pipeline at a
 * local mock; production leaves it unset and reads the Base URL from the settings page.
 */
const AGNES_ENV_BASE = (typeof process.env.DSH_MEDIA_AGNES_BASE_URL === 'string' && process.env.DSH_MEDIA_AGNES_BASE_URL.trim() !== '')
  ? process.env.DSH_MEDIA_AGNES_BASE_URL.trim().replace(/\/+$/, '')
  : undefined
/** A mock base URL is the only case where plain HTTP to a private host is allowed. */
const AGNES_MOCK = AGNES_ENV_BASE !== undefined

const DEFAULTS = {
  enableImage: true,
  enableAgnesImage: true,
  enableAgnesVideo: true,
  apiKeyEnv: 'CF_API_TOKEN',
  accountIdEnv: 'CF_ACCOUNT_ID',
  accountId: '',
  model: '@cf/black-forest-labs/flux-2-klein-4b',
  outputDir: 'ai-images',
  agnesBaseUrl: DEFAULT_AGNES_BASE,
  agnesImageModel: 'agnes-image-2.5-flash',
  agnesImageSize: '1K',
  agnesImageRatio: '1:1',
  agnesOutputDir: 'agnes-images',
  agnesVideoModel: 'agnes-video-2.5',
  agnesVideoSize: '720P',
  agnesVideoAspect: '16:9',
  agnesVideoDuration: 5,
  agnesVideoOutputDir: 'agnes-videos',
}

/** Text fields the settings page may patch; every one is non-secret. */
const TEXT_FIELDS = [
  'apiKeyEnv', 'accountIdEnv', 'accountId', 'model', 'outputDir',
  'agnesBaseUrl', 'agnesImageModel', 'agnesImageSize', 'agnesImageRatio', 'agnesOutputDir',
  'agnesVideoModel', 'agnesVideoSize', 'agnesVideoAspect', 'agnesVideoOutputDir',
]

/** Boolean switches the settings page may patch. */
const BOOLEAN_FIELDS = ['enableImage', 'enableAgnesImage', 'enableAgnesVideo']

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
  for (const field of BOOLEAN_FIELDS) {
    if (typeof raw[field] === 'boolean') out[field] = raw[field]
  }
  if (Number.isInteger(raw.agnesVideoDuration) && raw.agnesVideoDuration >= 4 && raw.agnesVideoDuration <= 12) {
    out.agnesVideoDuration = raw.agnesVideoDuration
  }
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
  // Non-secret, but it names provider models and output layout: keep it owner-only.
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
 * Resolve the Agnes host: the harness override wins, otherwise the configured Base URL.
 * @param settings - resolved settings.
 * @returns the base URL without a trailing slash.
 */
function agnesBaseOf(settings) {
  return AGNES_ENV_BASE ?? normalizeBaseUrl(settings.agnesBaseUrl)
}

/**
 * Validate and normalize a configured Base URL.
 * @param raw - settings value.
 * @returns the base URL without a trailing slash.
 */
function normalizeBaseUrl(raw) {
  const value = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : ''
  if (value === '') return DEFAULT_AGNES_BASE
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`Agnes Base URL 不合法：${JSON.stringify(raw)}`)
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && AGNES_MOCK)) {
    throw new Error('Agnes Base URL 必须使用 HTTPS')
  }
  return value
}

/**
 * Build a filesystem-safe, chronologically sorting file name.
 * @param prefix - leading token, e.g. `ai` or `agnes-video`.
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

/* --------------------------------------------------------- Cloudflare image ---- */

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

/* --------------------------------------------------------------- shared ---- */

/**
 * The cancellation error every long stage raises.
 * @returns a fresh error.
 */
function cancelledError() {
  return new Error('生成已取消（远端任务无法撤销，会按其自身超时结束）')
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
    const onAbort = () => {
      clearTimeout(timer)
      reject(cancelledError())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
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
 * Whether a hostname is loopback, link-local, or a private address.
 * @param hostname - URL hostname.
 * @returns true for addresses a remote media URL must never target.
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
 * Restrict a provider-supplied download target: only HTTPS, and never a private/loopback
 * address. The URL comes from the provider response, so it is treated as untrusted input.
 * @param raw - provider-supplied file URL.
 * @returns the parsed URL.
 */
function assertDownloadUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error('Agnes 返回的文件链接不是合法 URL')
  }
  if (url.protocol === 'http:') {
    // Plain HTTP is acceptable only for the loopback mock used by the offline harness.
    if (!(AGNES_MOCK && isPrivateHostname(url.hostname))) {
      throw new Error(`文件链接必须使用 HTTPS，拒绝 ${url.protocol}`)
    }
    return url
  }
  if (url.protocol !== 'https:') throw new Error(`文件链接必须使用 HTTPS，拒绝 ${url.protocol}`)
  if (isPrivateHostname(url.hostname)) {
    throw new Error(`文件链接指向内网地址，拒绝下载：${url.hostname}`)
  }
  return url
}

/**
 * Validate one caller-provided media URL. Agnes fetches these itself, so they must be
 * publicly reachable; private hosts fail early with a clearer message than a remote 400.
 * @param raw - caller value.
 * @param label - parameter name used in the failure message.
 * @returns the normalized URL string, or undefined for a blank value.
 */
function normalizeMediaUrl(raw, label) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const value = raw.trim()
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${label} 必须是公网 http(s) URL，收到 ${JSON.stringify(value)}；本地文件请先托管到公网`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label} 只支持 http(s) URL，收到 ${url.protocol}`)
  }
  if (!AGNES_MOCK && isPrivateHostname(url.hostname)) {
    throw new Error(`${label} 指向内网地址，Agnes 服务无法访问：${url.hostname}`)
  }
  return value
}

/**
 * Download a small response body into memory, enforcing an upper bound.
 * @param url - untrusted provider URL.
 * @param signal - cancellation signal.
 * @param maxBytes - hard size cap.
 * @returns the bytes.
 */
async function downloadBytes(url, signal, maxBytes) {
  const target = assertDownloadUrl(url)
  let response
  try {
    response = await fetch(target, { signal })
  } catch (error) {
    if (signal.aborted) throw cancelledError()
    throw new Error(`下载文件失败：${error.message}`)
  }
  if (!response.ok) throw new Error(`下载文件失败：HTTP ${response.status}`)
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限，拒绝下载`)
  }
  if (response.body === null) throw new Error('下载文件失败：响应没有内容')
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    if (signal.aborted) throw cancelledError()
    total += chunk.byteLength
    if (total > maxBytes) throw new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限，已中止下载`)
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks, total)
}

/**
 * Stream a response body straight to disk, enforcing an upper bound.
 * Writes `<path>.part` first so a failed download never leaves a half file at the target.
 * @param url - untrusted provider URL.
 * @param path - destination path.
 * @param signal - cancellation signal.
 * @param maxBytes - hard size cap.
 * @returns the byte length.
 */
async function downloadToFile(url, path, signal, maxBytes) {
  const target = assertDownloadUrl(url)
  let response
  try {
    response = await fetch(target, { signal })
  } catch (error) {
    if (signal.aborted) throw cancelledError()
    throw new Error(`下载视频失败：${error.message}`)
  }
  if (!response.ok) throw new Error(`下载视频失败：HTTP ${response.status}`)
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`视频文件超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限，拒绝下载`)
  }
  if (response.body === null) throw new Error('下载视频失败：响应没有内容')

  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const partial = `${path}.part`
  let total = 0
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      total += chunk.length
      if (total > maxBytes) {
        callback(new Error(`视频文件超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限，已中止下载`))
        return
      }
      callback(null, chunk)
    },
  })

  try {
    await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(partial))
    await rename(partial, path)
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {})
    if (signal.aborted) throw cancelledError()
    throw error
  }
  return total
}

/* ------------------------------------------------------------------ Agnes ---- */

/**
 * One Agnes API call with the shared auth/JSON handling.
 * @param path - path below the API host (e.g. `/v1/videos`).
 * @param key - API key (never logged).
 * @param init - request overrides.
 * @param signal - cancellation signal.
 * @returns the parsed JSON body.
 */
async function agnesRequest(base, path, key, init, signal) {
  let response
  try {
    response = await fetch(`${base}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
      signal,
    })
  } catch (error) {
    if (signal.aborted) throw cancelledError()
    const cause = error?.cause?.code ?? error?.cause?.message
    throw new Error(`无法连接 Agnes API（${base}）：${cause ?? error.message}`)
  }

  const text = await response.text()
  let payload
  try {
    payload = text === '' ? {} : JSON.parse(text)
  } catch {
    throw new Error(`Agnes 接口返回的不是 JSON（HTTP ${response.status}）`)
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(`Agnes 拒绝了 API Key（HTTP ${response.status}）：请确认 Key 有效且已开通对应模型权限`)
  }
  if (!response.ok) {
    const message = payload?.error?.message ?? payload?.message ?? `HTTP ${response.status}`
    const error = new Error(`Agnes 接口失败（HTTP ${response.status}）：${message}`)
    error.status = response.status
    throw error
  }
  return payload
}

/**
 * Encode a local image as a data URI for the image-editing reference array.
 * @param path - absolute image path.
 * @returns the data URI.
 */
async function imageDataUri(path) {
  const info = await stat(path)
  if (info.size > AGNES_IMAGE_REF_MAX_BYTES) {
    throw new Error(`参考图 ${path} 为 ${(info.size / 1024 / 1024).toFixed(1)} MB，超过 Agnes 15 MB 上限`)
  }
  const bytes = await readFile(path)
  const extension = imageExtension(bytes)
  if (extension === undefined) throw new Error(`参考图 ${path} 不是可识别的 JPEG/PNG/WebP`)
  const mime = extension === 'jpg' ? 'image/jpeg' : `image/${extension}`
  return `data:${mime};base64,${bytes.toString('base64')}`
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

/**
 * Normalize one image reference: a public URL stays as-is, a workspace path becomes a data URI.
 * @param base - session workspace.
 * @param raw - caller value.
 * @param label - parameter name for failure messages.
 * @returns the normalized reference.
 */
async function imageReference(base, raw, label) {
  const value = raw.trim()
  if (/^https?:\/\//i.test(value)) return normalizeMediaUrl(value, label)
  return imageDataUri(await resolveLocalImage(base, value, label))
}

/**
 * Run one Agnes image request (generation, editing, or multi-image composition).
 * @param key - Agnes API key.
 * @param body - request body.
 * @param signal - cancellation signal.
 * @returns the image bytes.
 */
async function agnesGenerateImage(base, key, body, signal) {
  const payload = await agnesRequest(base, '/v1/images/generations', key, {
    method: 'POST',
    body: JSON.stringify(body),
  }, signal)
  const first = Array.isArray(payload?.data) ? payload.data[0] : undefined
  if (first === undefined) throw new Error('Agnes 没有返回图片结果')
  if (typeof first.b64_json === 'string' && first.b64_json !== '') {
    return Buffer.from(first.b64_json.replace(/^data:[^;,]+;base64,/, ''), 'base64')
  }
  if (typeof first.url === 'string' && first.url !== '') {
    return downloadBytes(first.url, signal, AGNES_IMAGE_DOWNLOAD_MAX_BYTES)
  }
  throw new Error('Agnes 返回的结果既没有 url 也没有 b64_json')
}

/**
 * Submit one Agnes video task.
 * @param key - Agnes API key.
 * @param body - creation body.
 * @param signal - cancellation signal.
 * @returns the video id.
 */
async function submitAgnesVideo(base, key, body, signal) {
  const payload = await agnesRequest(base, '/v1/videos', key, {
    method: 'POST',
    body: JSON.stringify(body),
  }, signal)
  const videoId = payload?.video_id ?? payload?.id
  if (typeof videoId !== 'string' || videoId === '') throw new Error('Agnes 没有返回 video_id')
  return videoId
}

/**
 * Poll one Agnes video task until it completes, honoring cancellation and the deadline.
 * @param key - Agnes API key.
 * @param videoId - video id from the creation response.
 * @param model - model name used for creation (required for keyframe/reference polling).
 * @param signal - cancellation signal (already fused with the deadline).
 * @returns the completed task payload.
 */
async function pollAgnesVideo(base, key, videoId, model, signal) {
  const startedAt = Date.now()
  let interval = AGNES_POLL_INTERVAL_MS
  for (;;) {
    if (signal.aborted) throw cancelledError()
    await sleep(interval, signal)
    if (Date.now() - startedAt > AGNES_POLL_TIMEOUT_MS) {
      throw new Error(`视频任务 ${videoId} 轮询超过 ${Math.round(AGNES_POLL_TIMEOUT_MS / 60000)} 分钟仍未完成`)
    }

    let payload
    try {
      const query = `video_id=${encodeURIComponent(videoId)}&model_name=${encodeURIComponent(model)}`
      payload = await agnesRequest(base, `/agnesapi?${query}`, key, { method: 'GET' }, signal)
    } catch (error) {
      // Rate limits and transient server errors are retried with a wider interval.
      const status = error?.status
      if (status === 429 || (typeof status === 'number' && status >= 500 && status < 600)) {
        interval = Math.min(Math.round(interval * 1.5), 15000)
        continue
      }
      throw error
    }

    const status = payload?.status
    if (status === 'completed') {
      if (typeof payload?.url !== 'string' || payload.url === '') {
        throw new Error(`视频任务 ${videoId} 已完成但没有返回 url`)
      }
      return payload
    }
    if (status === 'failed') {
      const reason = payload?.error?.message ?? '未知原因'
      throw new Error(`视频任务 ${videoId} 失败：${reason}`)
    }
    interval = AGNES_POLL_INTERVAL_MS
  }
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

  /* ---- ai_image (Cloudflare Workers AI) ---- */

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

  /* ---- agnes_image ---- */

  ctx.tools.register(defineTool({
    name: 'agnes_image',
    description: '按文字描述生成或编辑图片（Agnes Image 2.5 Flash）：支持文生图、图生图和多图合成，按尺寸档位与画幅输出到工作区，只返回路径。',
    timeoutMs: AGNES_IMAGE_TIMEOUT_MS,
    parameters: {
      prompt: { type: 'string', required: true, description: `画面描述或编辑指令，1-${PROMPT_MAX} 字符。` },
      size: {
        type: 'string',
        enum: AGNES_IMAGE_SIZES,
        description: `输出尺寸档位，默认取设置页的 ${DEFAULTS.agnesImageSize}；也兼容 1024x768 这类像素写法。`,
      },
      ratio: {
        type: 'string',
        enum: AGNES_IMAGE_RATIOS,
        description: `画幅比例，默认取设置页的 ${DEFAULTS.agnesImageRatio}；仅与档位式 size 配合使用。`,
      },
      image: {
        type: 'array',
        items: { type: 'string' },
        description: '参考图：公网 URL 或工作区内图片路径（本地会转 data URI）。图生图传 1 张，多图合成传多张。',
      },
      model: { type: 'string', description: '覆盖默认生图模型 id，默认 agnes-image-2.5-flash。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true, description: '写入的图片绝对路径。' },
          model: { type: 'string', required: true, description: '实际使用的模型 id。' },
          size: { type: 'string', required: true, description: '实际使用的尺寸档位或像素尺寸。' },
          ratio: { type: 'string', description: '实际使用的画幅比例（仅档位式 size）。' },
          bytes: { type: 'integer', required: true, description: '文件字节数。' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已生成图片（Agnes · ${value.model} · ${value.size}${value.ratio === undefined ? '' : ` · ${value.ratio}`}），${Math.round(value.bytes / 1024)} KB：${value.path}`,
      }],
    },
    presentCall: args => ({ card: 'generic', title: `Agnes 生成图片：${args.prompt.slice(0, 36)}`, kind: 'other', rawInput: {} }),
    async execute(args, exec) {
      const settingsNow = settings()
      const prompt = args.prompt.trim()
      if (prompt === '') throw new Error('prompt 不能为空')
      if (prompt.length > PROMPT_MAX) throw new Error(`prompt 超过 ${PROMPT_MAX} 字符（收到 ${prompt.length}）`)

      const model = typeof args.model === 'string' && args.model.trim() !== '' ? args.model.trim() : settingsNow.agnesImageModel
      if (!AGNES_MODEL_PATTERN.test(model)) throw new Error(`model 不合法：${JSON.stringify(model)}`)
      const size = typeof args.size === 'string' && args.size.trim() !== '' ? args.size.trim() : settingsNow.agnesImageSize
      const pixelSize = SIZE_PATTERN.test(size)
      if (!pixelSize && !AGNES_IMAGE_SIZES.includes(size)) {
        throw new Error(`size 只能是 ${AGNES_IMAGE_SIZES.join(' / ')} 或 WIDTHxHEIGHT，收到 ${JSON.stringify(size)}`)
      }
      const ratio = typeof args.ratio === 'string' && args.ratio.trim() !== '' ? args.ratio.trim() : settingsNow.agnesImageRatio
      if (!pixelSize && !AGNES_IMAGE_RATIOS.includes(ratio)) {
        throw new Error(`ratio 只能是 ${AGNES_IMAGE_RATIOS.join(' / ')}，收到 ${JSON.stringify(ratio)}`)
      }

      const workspace = workingDirOf(ctx, exec)
      const refs = Array.isArray(args.image) ? args.image : []
      const images = []
      for (let index = 0; index < refs.length; index += 1) {
        if (typeof refs[index] !== 'string' || refs[index].trim() === '') continue
        images.push(await imageReference(workspace, refs[index], `image[${index}]`))
      }

      const key = await resolveSecret(ctx, 'AGNES_API_KEY')
      if (key === undefined) {
        throw new Error('未找到凭证「AGNES_API_KEY」：请在设置页或 ~/.dsh/.credentials.yaml 的 refs 下保存 Agnes API Key')
      }

      const body = {
        model,
        prompt,
        size,
        ...(pixelSize ? {} : { ratio }),
        extra_body: {
          response_format: 'url',
          ...(images.length > 0 ? { image: images } : {}),
        },
      }

      const base = agnesBaseOf(settingsNow)
      const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(AGNES_IMAGE_TIMEOUT_MS)])
      const bytes = await agnesGenerateImage(base, key, body, signal)
      const extension = imageExtension(bytes)
      if (extension === undefined) throw new Error('Agnes 返回的数据不是可识别的图片（JPEG/PNG/WebP）')

      let directory = outputDirOf(workspace, settingsNow.agnesOutputDir)
      if (!isAbsolute(settingsNow.agnesOutputDir)) {
        directory = await assertInsideWorkspace(workspace, directory, 'Agnes 图片输出目录')
      }
      const path = join(directory, fileName('agnes', extension))
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        await writeFile(path, bytes)
      } catch (error) {
        throw new Error(`无法写入图片 ${path}：${error.message}`)
      }

      return {
        path,
        model,
        size,
        ...(pixelSize ? {} : { ratio }),
        bytes: bytes.byteLength,
      }
    },
  }), { when: () => settings().enableAgnesImage === true })

  /* ---- agnes_video ---- */

  ctx.tools.register(defineTool({
    name: 'agnes_video',
    description: '用 Agnes Video 2.5 生成视频（文生视频 / 首尾帧控制 / 多模态参考）：异步提交后轮询下载，只返回工作区内的视频路径。素材必须是公网可访问 URL。',
    timeoutMs: AGNES_VIDEO_TOOL_TIMEOUT_MS,
    parameters: {
      prompt: { type: 'string', required: true, description: `视频内容描述，1-${AGNES_PROMPT_MAX} 字符。参考模式用 <Picture N> / <Audio N> / <Video N> 指代素材。` },
      mode: {
        type: 'string',
        enum: AGNES_VIDEO_MODES,
        description: 'text=纯文字；keyframe=首帧/尾帧控制；reference=图片/音频/视频参考。默认 text。',
      },
      seconds: { type: 'integer', description: '视频时长（秒），4-12，默认取设置页的值。' },
      size: {
        type: 'string',
        enum: AGNES_VIDEO_SIZES,
        description: `分辨率档位，默认取设置页的 ${DEFAULTS.agnesVideoSize}；flash 模型只支持 720P。`,
      },
      aspect_ratio: {
        type: 'string',
        enum: AGNES_VIDEO_RATIOS,
        description: `画幅比例，默认取设置页的 ${DEFAULTS.agnesVideoAspect}。`,
      },
      seed: { type: 'integer', description: '随机种子（非负整数），相同种子提高可复现性。' },
      first_frame: { type: 'string', description: 'keyframe 模式的首帧图片 URL（公网可访问）。' },
      last_frame: { type: 'string', description: 'keyframe 模式的尾帧图片 URL（公网可访问）。' },
      images: {
        type: 'array',
        items: { type: 'string' },
        description: 'reference 模式的参考图片 URL 列表（最多 8 张，flash 最多 5 张）。',
      },
      audios: {
        type: 'array',
        items: { type: 'string' },
        description: 'reference 模式的参考音频 URL 列表（最多 3 段）。',
      },
      videos: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            url: { type: 'string', required: true, description: '参考视频的公网 URL。' },
            start_seconds: { type: 'number', description: '从参考视频的第几秒开始读取，默认 0。' },
            require_audio: { type: 'boolean', description: '是否要求参考视频必须带音轨，默认 false。' },
          },
        },
        description: 'reference 模式的参考视频列表（最多 1 个，flash 不支持）。',
      },
      out: { type: 'string', description: '输出文件名或工作区相对路径；省略则写到视频输出目录。' },
      model: { type: 'string', description: '覆盖默认视频模型：agnes-video-2.5（默认）或 agnes-video-2.5-flash。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true, description: '成片绝对路径。' },
          videoId: { type: 'string', required: true, description: 'Agnes 视频任务 id。' },
          mode: { type: 'string', required: true, description: '实际使用的生成模式。' },
          model: { type: 'string', required: true, description: '实际使用的视频模型。' },
          size: { type: 'string', required: true, description: '实际使用的分辨率档位。' },
          aspectRatio: { type: 'string', required: true, description: '实际使用的画幅比例。' },
          seconds: { type: 'integer', required: true, description: '成片时长（秒）。' },
          bytes: { type: 'integer', required: true, description: '文件字节数。' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已生成视频（Agnes · ${value.mode} · ${value.model} · ${value.size} · ${value.aspectRatio} · ${value.seconds}s），${Math.round(value.bytes / 1024)} KB：${value.path}`,
      }],
    },
    presentCall: args => ({ card: 'generic', title: `Agnes 生成视频：${String(args.prompt ?? 'video').slice(0, 32)}`, kind: 'other', rawInput: {} }),
    async execute(args, exec) {
      const settingsNow = settings()
      const prompt = args.prompt.trim()
      if (prompt === '') throw new Error('prompt 不能为空')
      if (prompt.length > AGNES_PROMPT_MAX) throw new Error(`prompt 超过 ${AGNES_PROMPT_MAX} 字符（收到 ${prompt.length}）`)

      const mode = normalizeVideoMode(args.mode)
      const model = typeof args.model === 'string' && args.model.trim() !== '' ? args.model.trim() : settingsNow.agnesVideoModel
      if (!AGNES_MODEL_PATTERN.test(model)) throw new Error(`model 不合法：${JSON.stringify(model)}`)

      const size = typeof args.size === 'string' && args.size.trim() !== '' ? args.size.trim() : settingsNow.agnesVideoSize
      if (!AGNES_VIDEO_SIZES.includes(size)) {
        throw new Error(`size 只能是 ${AGNES_VIDEO_SIZES.join(' / ')}，收到 ${JSON.stringify(size)}`)
      }
      if (model === 'agnes-video-2.5-flash' && size !== '720P') {
        throw new Error('agnes-video-2.5-flash 只支持 size="720P"')
      }

      const aspectRatio = typeof args.aspect_ratio === 'string' && args.aspect_ratio.trim() !== ''
        ? args.aspect_ratio.trim()
        : settingsNow.agnesVideoAspect
      if (!AGNES_VIDEO_RATIOS.includes(aspectRatio)) {
        throw new Error(`aspect_ratio 只能是 ${AGNES_VIDEO_RATIOS.join(' / ')}，收到 ${JSON.stringify(aspectRatio)}`)
      }

      const seconds = args.seconds ?? settingsNow.agnesVideoDuration
      if (!Number.isInteger(seconds) || seconds < 4 || seconds > 12) {
        throw new Error(`seconds 必须是 4-12 之间的整数，收到 ${String(seconds)}`)
      }
      if (args.seed !== undefined && (!Number.isInteger(args.seed) || args.seed < 0)) {
        throw new Error(`seed 必须是非负整数，收到 ${String(args.seed)}`)
      }

      // Mode-specific media, validated locally so the remote never answers with a bare 400.
      const firstFrame = normalizeMediaUrl(args.first_frame, 'first_frame')
      const lastFrame = normalizeMediaUrl(args.last_frame, 'last_frame')
      const images = normalizeMediaList(args.images, 'images')
      const audios = normalizeMediaList(args.audios, 'audios')
      const videos = normalizeVideoRefs(args.videos)
      if (mode === 'text') {
        if (firstFrame !== undefined || lastFrame !== undefined || images.length > 0 || audios.length > 0 || videos.length > 0) {
          throw new Error('text 模式不接受任何素材：首帧/尾帧需用 keyframe 模式，图片/音频/视频参考需用 reference 模式')
        }
      } else if (mode === 'keyframe') {
        if (firstFrame === undefined && lastFrame === undefined) {
          throw new Error('keyframe 模式需要 first_frame 与 last_frame 至少一个')
        }
        if (images.length > 0 || audios.length > 0 || videos.length > 0) {
          throw new Error('keyframe 模式只接受 first_frame / last_frame，不接受 images / audios / videos')
        }
      } else {
        if (firstFrame !== undefined || lastFrame !== undefined) {
          throw new Error('reference 模式不接受 first_frame / last_frame，请改用 keyframe 模式')
        }
        if (images.length === 0 && audios.length === 0 && videos.length === 0) {
          throw new Error('reference 模式至少需要 images / audios / videos 中的一类')
        }
        if (images.length > 8) throw new Error('reference 模式最多 8 张参考图片')
        if (model === 'agnes-video-2.5-flash' && images.length > 5) {
          throw new Error('agnes-video-2.5-flash 的 reference 模式最多 5 张参考图片')
        }
        if (audios.length > 3) throw new Error('reference 模式最多 3 段参考音频')
        if (model === 'agnes-video-2.5-flash' && videos.length > 0) {
          throw new Error('agnes-video-2.5-flash 不支持参考视频')
        }
        if (videos.length > 1) throw new Error('reference 模式最多 1 个参考视频')
      }

      const key = await resolveSecret(ctx, 'AGNES_API_KEY')
      if (key === undefined) {
        throw new Error('未找到凭证「AGNES_API_KEY」：请在设置页或 ~/.dsh/.credentials.yaml 的 refs 下保存 Agnes API Key')
      }

      const body = {
        model,
        prompt,
        mode,
        seconds: String(seconds),
        size,
        aspect_ratio: aspectRatio,
        ...(args.seed === undefined ? {} : { seed: args.seed }),
        ...(firstFrame === undefined ? {} : { first_frame: firstFrame }),
        ...(lastFrame === undefined ? {} : { last_frame: lastFrame }),
        ...(images.length === 0 ? {} : { images }),
        ...(audios.length === 0 ? {} : { audios }),
        ...(videos.length === 0 ? {} : { videos }),
      }

      const workspace = workingDirOf(ctx, exec)
      const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(AGNES_VIDEO_TOOL_TIMEOUT_MS)])

      const base = agnesBaseOf(settingsNow)
      let videoId
      try {
        videoId = await submitAgnesVideo(base, key, body, signal)
        const result = await pollAgnesVideo(base, key, videoId, model, signal)

        const directory = outputDirOf(workspace, settingsNow.agnesVideoOutputDir)
        const target = await resolveOutputPath(workspace, directory, args.out, 'agnes-video')
        const bytes = await downloadToFile(result.url, target, signal, AGNES_VIDEO_DOWNLOAD_MAX_BYTES)
        const finishedSeconds = Number.parseInt(String(result.seconds ?? seconds), 10)
        return {
          path: target,
          videoId,
          mode,
          model,
          size,
          aspectRatio,
          seconds: Number.isInteger(finishedSeconds) ? finishedSeconds : seconds,
          bytes,
        }
      } catch (error) {
        // A deadline abort is not a user cancellation: name it precisely and keep the task id.
        if (signal.aborted && !exec.signal.aborted) {
          const id = videoId === undefined ? '' : `（已提交任务 ${videoId}）`
          throw new Error(`视频生成轮询超时：远端任务未在 ${Math.round(AGNES_VIDEO_TOOL_TIMEOUT_MS / 60000)} 分钟内完成${id}`)
        }
        throw error
      }
    },
  }), { when: () => settings().enableAgnesVideo === true })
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
  const refs = ['CF_API_TOKEN', 'CF_ACCOUNT_ID', 'AGNES_API_KEY']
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
    for (const field of BOOLEAN_FIELDS) {
      if (typeof patch[field] === 'boolean') nextPatch[field] = patch[field]
    }
    if (patch.agnesVideoDuration !== undefined) {
      if (!Number.isInteger(patch.agnesVideoDuration) || patch.agnesVideoDuration < 4 || patch.agnesVideoDuration > 12) {
        return { ok: false, error: { code: 'dsh-media/bad-request', message: 'agnesVideoDuration 必须是 4-12 之间的整数秒' } }
      }
      nextPatch.agnesVideoDuration = patch.agnesVideoDuration
    }
    if (nextPatch.agnesImageSize !== undefined && !AGNES_IMAGE_SIZES.includes(nextPatch.agnesImageSize) && !SIZE_PATTERN.test(nextPatch.agnesImageSize)) {
      return { ok: false, error: { code: 'dsh-media/bad-request', message: `agnesImageSize 只能是 ${AGNES_IMAGE_SIZES.join(' / ')}` } }
    }
    if (nextPatch.agnesImageRatio !== undefined && !AGNES_IMAGE_RATIOS.includes(nextPatch.agnesImageRatio)) {
      return { ok: false, error: { code: 'dsh-media/bad-request', message: `agnesImageRatio 只能是 ${AGNES_IMAGE_RATIOS.join(' / ')}` } }
    }
    if (nextPatch.agnesVideoSize !== undefined && !AGNES_VIDEO_SIZES.includes(nextPatch.agnesVideoSize)) {
      return { ok: false, error: { code: 'dsh-media/bad-request', message: `agnesVideoSize 只能是 ${AGNES_VIDEO_SIZES.join(' / ')}` } }
    }
    if (nextPatch.agnesVideoAspect !== undefined && !AGNES_VIDEO_RATIOS.includes(nextPatch.agnesVideoAspect)) {
      return { ok: false, error: { code: 'dsh-media/bad-request', message: `agnesVideoAspect 只能是 ${AGNES_VIDEO_RATIOS.join(' / ')}` } }
    }
    if (nextPatch.agnesBaseUrl !== undefined) {
      try {
        nextPatch.agnesBaseUrl = normalizeBaseUrl(nextPatch.agnesBaseUrl)
      } catch (error) {
        return { ok: false, error: { code: 'dsh-media/bad-request', message: error instanceof Error ? error.message : String(error) } }
      }
    }

    await saveSettings(nextPatch)

    const secretPatch = { cfToken: 'CF_API_TOKEN', cfAccountId: 'CF_ACCOUNT_ID', agnesKey: 'AGNES_API_KEY' }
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
    enableAgnesImage: settings.enableAgnesImage,
    enableAgnesVideo: settings.enableAgnesVideo,
    apiKeyEnv: settings.apiKeyEnv,
    accountIdEnv: settings.accountIdEnv,
    accountId: settings.accountId,
    model: settings.model,
    outputDir: settings.outputDir,
    agnesBaseUrl: settings.agnesBaseUrl,
    agnesImageModel: settings.agnesImageModel,
    agnesImageSize: settings.agnesImageSize,
    agnesImageRatio: settings.agnesImageRatio,
    agnesOutputDir: settings.agnesOutputDir,
    agnesVideoModel: settings.agnesVideoModel,
    agnesVideoSize: settings.agnesVideoSize,
    agnesVideoAspect: settings.agnesVideoAspect,
    agnesVideoDuration: settings.agnesVideoDuration,
    agnesVideoOutputDir: settings.agnesVideoOutputDir,
  }
}

/**
 * Normalize the `mode` argument.
 * @param raw - caller value.
 * @returns one of the three Agnes modes.
 */
function normalizeVideoMode(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (value === '') return 'text'
  if (AGNES_VIDEO_MODES.includes(value)) return value
  throw new Error(`mode 只能是 ${AGNES_VIDEO_MODES.join(' / ')}，收到 ${JSON.stringify(raw)}`)
}

/**
 * Normalize an array of media URLs.
 * @param raw - caller value.
 * @param label - parameter name for failure messages.
 * @returns the normalized URL list.
 */
function normalizeMediaList(raw, label) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (let index = 0; index < raw.length; index += 1) {
    const url = normalizeMediaUrl(raw[index], `${label}[${index}]`)
    if (url !== undefined) out.push(url)
  }
  return out
}

/**
 * Normalize reference video objects.
 * @param raw - caller value.
 * @returns the normalized reference list.
 */
function normalizeVideoRefs(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index]
    if (item === null || typeof item !== 'object') throw new Error(`videos[${index}] 必须是对象`)
    const url = normalizeMediaUrl(item.url, `videos[${index}].url`)
    if (url === undefined) throw new Error(`videos[${index}].url 不能为空`)
    const entry = { url }
    if (item.start_seconds !== undefined) {
      if (!Number.isFinite(item.start_seconds) || item.start_seconds < 0) {
        throw new Error(`videos[${index}].start_seconds 必须是非负数`)
      }
      entry.start_seconds = item.start_seconds
    }
    if (item.require_audio !== undefined) entry.require_audio = item.require_audio === true
    out.push(entry)
  }
  return out
}

/**
 * Resolve the final video path from the optional `out` argument.
 * @param workspace - session workspace root.
 * @param directory - configured output directory.
 * @param out - caller path or file name.
 * @param prefix - file-name prefix used when `out` is omitted.
 * @returns an absolute path inside the workspace.
 */
async function resolveOutputPath(workspace, directory, out, prefix) {
  let target
  if (typeof out !== 'string' || out.trim() === '') {
    target = join(directory, fileName(prefix, 'mp4'))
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
 * Production code only reaches it through the download helpers.
 */
const __internals = { assertDownloadUrl, assertInsideWorkspace }

export { apply, inject, name, __internals }
