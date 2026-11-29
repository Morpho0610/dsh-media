/**
 * Browser half of the AI media plugin: the "AI 生图与生视频" settings page.
 *
 * Registers one `settings.section` entry (id `dsh-media`) that renders two independent
 * capability switches, the Cloudflare image configuration, and the Zhipu video configuration.
 * Secrets are write-only: the page shows only "configured / not configured" from the Host's
 * credential metadata and posts a new value only when the user types one.
 *
 * All reads and writes go through the authenticated `/api` RPC carrier, so the Host's browser
 * authentication and Host/Origin fence apply before the handler runs.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-media',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dshMedia'
    const RPC_ENDPOINT = 'dsh-media/settings'
    /** Bumped whenever the page needs a fresh browser bundle; visible in the footer. */
    const BUILD = 3
    try { console.info('[dsh-media] client bundle loaded, build', BUILD) } catch {}

    const CSS = `
      .dsh-media-page{display:flex;flex-direction:column;gap:18px;padding:4px 0;font-size:13px;color:var(--dsw-alias-label-primary)}
      .dsh-media-card{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px;display:flex;flex-direction:column;gap:12px}
      .dsh-media-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
      .dsh-media-card-title{font-size:13px;font-weight:600;margin:0}
      .dsh-media-card-hint{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.5}
      .dsh-media-rows{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}
      .dsh-media-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
      .dsh-media-row-label{flex:0 0 168px;font-size:12px;color:var(--dsw-alias-label-secondary)}
      .dsh-media-row-control{flex:1 1 260px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
      .dsh-media-input,.dsh-media-select{flex:1 1 220px;min-width:0;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 10px;font-size:13px;outline:none;transition:border-color .12s ease}
      .dsh-media-input:focus,.dsh-media-select:focus{border-color:var(--dsw-alias-brand-primary)}
      .dsh-media-input:disabled{opacity:.6}
      .dsh-media-status{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap}
      .dsh-media-status.on{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}
      .dsh-media-status.off{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
      .dsh-media-note{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.6;margin:0}
      .dsh-media-footer{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
      .dsh-media-btn{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 14px;font-size:13px;cursor:pointer}
      .dsh-media-btn.primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff;font-weight:600}
      .dsh-media-btn:disabled{opacity:.5;cursor:default}
      .dsh-media-notice{font-size:12px;line-height:1.5}
      .dsh-media-notice.error{color:var(--dsw-alias-state-error-primary)}
      .dsh-media-notice.ok{color:var(--dsw-alias-state-success-primary)}
      .dsh-media-switch{position:relative;width:40px;height:22px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);cursor:pointer;transition:background .15s ease,border-color .15s ease;flex:none;padding:0}
      .dsh-media-switch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .15s ease,background .15s ease}
      .dsh-media-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
      .dsh-media-switch[aria-checked="true"]::after{transform:translateX(18px);background:#fff}
      .dsh-media-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
      .dsh-media-switch:disabled{opacity:.5;cursor:default}
    `

    const DICT = {
      zh: {
        title: 'AI 生图与生视频',
        imageTitle: '生图',
        imageHint: '使用 Cloudflare Workers AI（默认 FLUX.2 [klein]）按文字生成图片，输出到工作区目录。',
        enableImage: '启用生图',
        cfToken: 'Cloudflare API Token',
        cfAccount: 'Account ID',
        cfAccountHint: '留空则读取凭据引用 CF_ACCOUNT_ID。',
        model: '模型 id',
        imageDir: '图片输出目录',
        videoTitle: '生视频',
        videoHint: '使用智谱 CogVideoX 生成视频；支持单条、首尾帧接力、分镜批量出片三种模式。',
        enableVideo: '启用生视频',
        zhipuKey: '智谱 API Key',
        videoModel: '默认模型',
        videoSize: '默认尺寸',
        videoDuration: '默认时长（秒）',
        videoDir: '视频输出目录',
        configured: '已配置',
        notConfigured: '未配置',
        secretPlaceholderConfigured: '已配置，输入新值以覆盖',
        secretPlaceholderEmpty: '粘贴密钥后保存',
        credentialsNote: '密钥只按引用名存入 DSH 凭据库（CF_API_TOKEN / ZHIPU_API_KEY），本页不会回显明文，也不会写进配置文件。',
        save: '保存',
        saving: '保存中…',
        saved: '已保存，立即生效',
        saveFailed: '保存失败：',
        loading: '正在读取设置…',
        loadFailed: '读取设置失败：',
        invalidDuration: '默认时长必须是正整数秒',
        retry: '重试',
        modelFlash: 'cogvideox-flash（便宜、5 秒、仅首帧）',
        model3: 'cogvideox-3（质量更高、5/10 秒、可首尾帧）',
        sizeHint: 'flash 支持 1280x960 / 1920x1080 / 1080x1920',
      },
      en: {
        title: 'AI image & video',
        imageTitle: 'Image generation',
        imageHint: 'Text-to-image through Cloudflare Workers AI (FLUX.2 [klein] by default); files are written into the workspace.',
        enableImage: 'Enable image generation',
        cfToken: 'Cloudflare API Token',
        cfAccount: 'Account ID',
        cfAccountHint: 'Leave empty to read the CF_ACCOUNT_ID credential reference.',
        model: 'Model id',
        imageDir: 'Image output dir',
        videoTitle: 'Video generation',
        videoHint: 'Video through Zhipu CogVideoX; single clip, first/last-frame relay, or storyboard shots.',
        enableVideo: 'Enable video generation',
        zhipuKey: 'Zhipu API Key',
        videoModel: 'Default model',
        videoSize: 'Default size',
        videoDuration: 'Default duration (s)',
        videoDir: 'Video output dir',
        configured: 'Configured',
        notConfigured: 'Not configured',
        secretPlaceholderConfigured: 'Configured — type a new value to overwrite',
        secretPlaceholderEmpty: 'Paste the key, then save',
        credentialsNote: 'Keys are stored in the DSH credential store under their reference names (CF_API_TOKEN / ZHIPU_API_KEY). This page never echoes them and never writes them to configuration.',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved; effective immediately',
        saveFailed: 'Save failed: ',
        loading: 'Loading settings…',
        loadFailed: 'Unable to read settings: ',
        invalidDuration: 'Default duration must be a positive integer',
        retry: 'Retry',
        modelFlash: 'cogvideox-flash (cheap, 5s, first frame only)',
        model3: 'cogvideox-3 (better quality, 5/10s, first/last frames)',
        sizeHint: 'flash supports 1280x960 / 1920x1080 / 1080x1920',
      },
    }

    /**
     * Call one method on the settings RPC endpoint.
     * @param ctx - client plugin context carrying `connection`.
     * @param method - `describe` or `update`.
     * @param payload - method payload.
     * @returns the Host value.
     */
    async function callSettings(ctx, method, payload) {
      const result = await ctx.connection.rpc.call('/api', RPC_ENDPOINT, { method, payload })
      if (result === null || typeof result !== 'object' || result.ok !== true) {
        const message = result?.error?.message
        throw new Error(typeof message === 'string' && message !== '' ? message : 'Host 拒绝了请求')
      }
      return result.value
    }

        /** One labelled row: label on the left, control on the right. */
    function Row(props) {
      return h('div', { className: 'dsh-media-row' },
        h('div', { className: 'dsh-media-row-label' }, props.label),
        h('div', { className: 'dsh-media-row-control' }, props.children),
      )
    }

    /** An accessible switch: `role="switch"`, `aria-checked`, and keyboard support. */
    function Switch(props) {
      const onKeyDown = event => {
        if (event.key !== ' ' && event.key !== 'Enter') return
        event.preventDefault()
        props.onChange(!props.checked)
      }
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked === true ? 'true' : 'false',
        'aria-label': props.label,
        className: 'dsh-media-switch',
        disabled: props.disabled === true,
        onClick: () => props.onChange(!props.checked),
        onKeyDown,
      })
    }

    /** Configured / not configured pill for a credential reference. */
    function CredentialStatus(props) {
      const on = props.configured === true
      return h('span', { className: `dsh-media-status ${on ? 'on' : 'off'}` },
        props.t(on ? 'configured' : 'notConfigured'))
    }

    /** A write-only secret field: never populated from the Host response. */
    function SecretField(props) {
      return h(React.Fragment, null,
        h('input', {
          className: 'dsh-media-input',
          type: 'password',
          autoComplete: 'new-password',
          spellCheck: false,
          'aria-label': props.label,
          value: props.value,
          placeholder: props.t(props.configured ? 'secretPlaceholderConfigured' : 'secretPlaceholderEmpty'),
          onChange: event => props.onChange(event.target.value),
        }),
        h(CredentialStatus, { configured: props.configured, t: props.t }),
      )
    }

    /** Surface a render failure instead of leaving the settings column blank. */
    class MediaErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error) {
        try { console.error('[dsh-media] settings page crashed:', error) } catch {}
      }

      render() {
        if (this.state.error === null) return this.props.children
        const message = this.state.error instanceof Error ? this.state.error.message : String(this.state.error)
        return h('div', { className: 'dsh-media-page' },
          h('style', null, CSS),
          h('p', { className: 'dsh-media-notice error', role: 'alert' }, `页面渲染失败：${message}`),
          h('pre', { className: 'dsh-media-note', style: { whiteSpace: 'pre-wrap' } }, String(this.state.error?.stack ?? '')),
        )
      }
    }

    /**
     * Pure view of the settings page. Keeping it free of state makes the page render
     * testable outside a browser and keeps the stateful wrapper small.
     * @param props - `t`, `phase`, `error`, `draft`, `credentials`, `busy`, `notice`,
     *   secret drafts, their setters, field updater, save/load callbacks.
     */
    function PageView(props) {
      const t = props.t
      if (props.phase === 'loading') {
        return h('div', { className: 'dsh-media-page' },
          h('style', null, CSS),
          h('p', { className: 'dsh-media-note' }, t('loading')),
        )
      }
      if (props.phase === 'error') {
        return h('div', { className: 'dsh-media-page' },
          h('style', null, CSS),
          h('p', { className: 'dsh-media-notice error', role: 'alert' }, `${t('loadFailed')}${props.error}`),
          h('div', null, h('button', { type: 'button', className: 'dsh-media-btn', onClick: props.onRetry }, t('retry'))),
        )
      }

      const draft = props.draft
      const credentials = props.credentials ?? {}
      const update = props.update
      const busy = props.busy === true

      return h('div', { className: 'dsh-media-page', 'data-dsh-media': 'page' },
        h('style', null, CSS),

        h('section', { className: 'dsh-media-card' },
          h('div', { className: 'dsh-media-card-head' },
            h('div', null,
              h('h4', { className: 'dsh-media-card-title' }, t('imageTitle')),
              h('p', { className: 'dsh-media-card-hint' }, t('imageHint')),
            ),
            h(Switch, {
              checked: draft.enableImage === true,
              label: t('enableImage'),
              disabled: busy,
              onChange: next => update('enableImage', next),
            }),
          ),
          h('div', { className: 'dsh-media-rows' },
            h(Row, { label: t('cfToken') },
              h(SecretField, {
                t,
                label: t('cfToken'),
                value: props.cfToken,
                configured: credentials.CF_API_TOKEN?.configured === true,
                onChange: props.onCfToken,
              }),
            ),
            h(Row, { label: t('cfAccount') },
              h('input', {
                className: 'dsh-media-input',
                type: 'text',
                value: draft.accountId ?? '',
                placeholder: 'CF_ACCOUNT_ID',
                spellCheck: false,
                'aria-label': t('cfAccount'),
                onChange: event => update('accountId', event.target.value),
              }),
            ),
            h(Row, { label: t('model') },
              h('input', {
                className: 'dsh-media-input',
                type: 'text',
                value: draft.model ?? '',
                spellCheck: false,
                'aria-label': t('model'),
                onChange: event => update('model', event.target.value),
              }),
            ),
            h(Row, { label: t('imageDir') },
              h('input', {
                className: 'dsh-media-input',
                type: 'text',
                value: draft.outputDir ?? '',
                spellCheck: false,
                'aria-label': t('imageDir'),
                onChange: event => update('outputDir', event.target.value),
              }),
            ),
          ),
        ),

        h('section', { className: 'dsh-media-card' },
          h('div', { className: 'dsh-media-card-head' },
            h('div', null,
              h('h4', { className: 'dsh-media-card-title' }, t('videoTitle')),
              h('p', { className: 'dsh-media-card-hint' }, t('videoHint')),
            ),
            h(Switch, {
              checked: draft.enableVideo === true,
              label: t('enableVideo'),
              disabled: busy,
              onChange: next => update('enableVideo', next),
            }),
          ),
          h('div', { className: 'dsh-media-rows' },
            h(Row, { label: t('zhipuKey') },
              h(SecretField, {
                t,
                label: t('zhipuKey'),
                value: props.zhipuKey,
                configured: credentials.ZHIPU_API_KEY?.configured === true,
                onChange: props.onZhipuKey,
              }),
            ),
            h(Row, { label: t('videoModel') },
              h('select', {
                className: 'dsh-media-select',
                value: draft.videoModel ?? 'cogvideox-flash',
                'aria-label': t('videoModel'),
                onChange: event => update('videoModel', event.target.value),
              },
              h('option', { value: 'cogvideox-flash' }, t('modelFlash')),
              h('option', { value: 'cogvideox-3' }, t('model3')),
              ),
            ),
            h(Row, { label: t('videoSize') },
              h('input', {
                className: 'dsh-media-input',
                type: 'text',
                value: draft.videoSize ?? '',
                placeholder: '1280x960',
                spellCheck: false,
                'aria-label': t('videoSize'),
                onChange: event => update('videoSize', event.target.value),
              }),
            ),
            h(Row, { label: t('videoDuration') },
              h('input', {
                className: 'dsh-media-input',
                type: 'number',
                min: 1,
                step: 1,
                value: draft.videoDuration ?? 5,
                'aria-label': t('videoDuration'),
                onChange: event => update('videoDuration', Number.parseInt(event.target.value, 10) || 0),
              }),
            ),
            h(Row, { label: t('videoDir') },
              h('input', {
                className: 'dsh-media-input',
                type: 'text',
                value: draft.videoOutputDir ?? '',
                spellCheck: false,
                'aria-label': t('videoDir'),
                onChange: event => update('videoOutputDir', event.target.value),
              }),
            ),
          ),
        ),

        h('p', { className: 'dsh-media-note' }, t('credentialsNote')),
        h('div', { className: 'dsh-media-footer' },
          h('button', {
            type: 'button',
            className: 'dsh-media-btn primary',
            disabled: busy,
            onClick: props.onSave,
          }, busy ? t('saving') : t('save')),
          props.notice === null || props.notice === undefined
            ? null
            : h('span', { className: `dsh-media-notice ${props.notice.tone}`, role: 'status' }, props.notice.text),
        ),
      )
    }

    /** The stateful settings page: load the Host settings, stage edits, then save. */
    function MediaSettings(props) {
      const ctx = props.ctx
      const t = props.t
      const [phase, setPhase] = React.useState('loading')
      const [error, setError] = React.useState('')
      const [value, setValue] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [cfToken, setCfToken] = React.useState('')
      const [zhipuKey, setZhipuKey] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)

      const load = React.useCallback(async () => {
        setPhase('loading')
        setError('')
        try {
          const next = await callSettings(ctx, 'describe', {})
          setValue(next)
          setDraft({ ...next.settings })
          setCfToken('')
          setZhipuKey('')
          setPhase('ready')
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
          setPhase('error')
        }
      }, [ctx])

      React.useEffect(() => {
        void load()
      }, [load])

      const update = (field, nextValue) => setDraft(current => (current === null ? current : { ...current, [field]: nextValue }))

      const save = async () => {
        if (draft === null) return
        if (!Number.isInteger(draft.videoDuration) || draft.videoDuration <= 0) {
          setNotice({ tone: 'error', text: t('invalidDuration') })
          return
        }
        setBusy(true)
        setNotice(null)
        try {
          const payload = { ...draft }
          if (cfToken.trim() !== '') payload.cfToken = cfToken.trim()
          if (zhipuKey.trim() !== '') payload.zhipuKey = zhipuKey.trim()
          const next = await callSettings(ctx, 'update', payload)
          setValue(next)
          setDraft({ ...next.settings })
          setCfToken('')
          setZhipuKey('')
          setNotice({ tone: 'ok', text: t('saved') })
        } catch (cause) {
          setNotice({ tone: 'error', text: `${t('saveFailed')}${cause instanceof Error ? cause.message : String(cause)}` })
        } finally {
          setBusy(false)
        }
      }

      return h(MediaErrorBoundary, null,
        h(PageView, {
          t,
          phase,
          error,
          draft,
          credentials: value?.credentials,
          busy,
          notice,
          cfToken,
          zhipuKey,
          onCfToken: setCfToken,
          onZhipuKey: setZhipuKey,
          update,
          onSave: () => void save(),
          onRetry: () => void load(),
        }),
      )
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        try { console.info('[dsh-media] settings section registering, build', BUILD) } catch {}
        ctx.effect(() => ctx.locale.register(NS, DICT), 'dsh-media: dictionaries')
        const t = key => ctx.locale.bind(NS)(key)
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-media',
          order: 26,
          label: () => t('title'),
        }, () => h(MediaSettings, { ctx, t }))), 'dsh-media: settings page')
      },
      /** Test seam: the pure page view, used by the offline render smoke test. */
      __internals: { PageView, DICT },
    }
  },
})
