/**
 * Browser half of the AI media plugin: the "AI 生图与生视频" settings page.
 *
 * Registers one `settings.section` entry (id `dsh-media`) that renders three capability
 * switches — Cloudflare image, Agnes image, Agnes video — plus the shared Agnes API key.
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
    const BUILD = 9
    try { console.info('[dsh-media] client bundle loaded, build', BUILD) } catch {}

    const CSS = `
      .dsh-media-page{display:flex;flex-direction:column;gap:18px;padding:4px 0;font-size:13px;color:var(--dsw-alias-label-primary)}
      .dsh-media-card{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px;display:flex;flex-direction:column;gap:12px}
      .dsh-media-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
      .dsh-media-card-title{font-size:13px;font-weight:600;margin:0}
      .dsh-media-card-hint{margin:2px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.5}
      .dsh-media-rows{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}
      .dsh-media-block{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}
      .dsh-media-block-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
      .dsh-media-block-title{font-size:12px;font-weight:600;margin:0}
      .dsh-media-block .dsh-media-rows{border-top:none;padding-top:0}
      .dsh-media-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
      .dsh-media-row-label{flex:0 0 128px;font-size:12px;color:var(--dsw-alias-label-secondary)}
      .dsh-media-row-control{flex:1 1 200px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
      .dsh-media-input,.dsh-media-select{box-sizing:border-box;min-width:0;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:6px 10px;font-size:13px;outline:none;transition:border-color .12s ease}
      .dsh-media-input{flex:0 1 220px;max-width:220px}
      .dsh-media-dropdown{position:relative;flex:0 0 220px;max-width:220px}
      .dsh-media-dropdown-trigger{box-sizing:border-box;width:100%;max-width:none;display:flex;align-items:center;justify-content:space-between;gap:6px;text-align:left;cursor:pointer}
      .dsh-media-dropdown-value{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .dsh-media-dropdown-caret{flex:none;color:var(--dsw-alias-label-secondary);font-size:11px}
      .dsh-media-dropdown-menu{position:absolute;z-index:30;top:calc(100% + 4px);left:0;width:100%;max-height:264px;overflow:auto;margin:0;padding:4px;list-style:none;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;box-shadow:0 10px 28px rgba(0,0,0,.18)}
      .dsh-media-dropdown-item{padding:6px 10px;border-radius:6px;font-size:13px;line-height:1.3;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-primary)}
      .dsh-media-dropdown-item:hover{background:var(--dsw-alias-bg-layer-2)}
      .dsh-media-dropdown-item.selected{color:var(--dsw-alias-brand-primary);font-weight:600}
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
        cfAccountTitle: 'Cloudflare 账号',
        cfParamsTitle: '生图参数',
        agnesTitle: 'Agnes',
        cloudTitle: '生图（Cloudflare）',
        cloudHint: 'Workers AI（默认 FLUX.2 [klein]）按文字生成图片，免费且快，输出到工作区目录。',
        enableImage: '启用 Cloudflare 生图',
        cfToken: 'Cloudflare API Token',
        cfAccount: 'Account ID',
        cfAccountHint: '留空则读取凭据引用 CF_ACCOUNT_ID。',
        model: '模型 id',
        imageDir: '图片输出目录',
        accountTitle: 'Agnes 账号',
        accountHint: '生图与生视频共用同一把 API Key（AGNES_API_KEY）；国际站 Base URL 为 https://apihub.agnes-ai.com，国内站为 https://api.agnes-ai.cn。',
        agnesKey: 'Agnes API Key',
        agnesBase: 'Base URL',
        agnesImageTitle: '生图（Agnes）',
        agnesImageHint: 'Agnes Image 2.5 Flash：文生图、图生图、多图合成，按 1K-4K 档位与画幅输出。',
        enableAgnesImage: '启用 Agnes 生图',
        agnesImageModel: '默认生图模型',
        agnesImageSize: '默认尺寸档位',
        agnesImageRatio: '默认画幅',
        agnesDir: '图片输出目录',
        agnesVideoTitle: '生视频（Agnes）',
        agnesVideoHint: 'Agnes Video 2.5：文生视频、首尾帧控制、多模态参考；参考素材只支持公网 URL；flash 仅 720P 且不支持参考视频。',
        enableAgnesVideo: '启用 Agnes 生视频',
        agnesVideoModel: '默认视频模型',
        agnesVideoSize: '默认分辨率',
        agnesVideoAspect: '默认画幅',
        agnesVideoDuration: '默认时长（秒）',
        agnesVideoDir: '视频输出目录',
        configured: '已配置',
        notConfigured: '未配置',
        secretPlaceholderConfigured: '已配置，输入新值以覆盖',
        secretPlaceholderEmpty: '粘贴密钥后保存',
        credentialsNote: '密钥只按引用名存入 DSH 凭据库（CF_API_TOKEN / CF_ACCOUNT_ID / AGNES_API_KEY），本页不会回显明文，也不会写进配置文件。',
        save: '保存',
        saving: '保存中…',
        saved: '已保存，立即生效',
        saveFailed: '保存失败：',
        loading: '正在读取设置…',
        loadFailed: '读取设置失败：',
        invalidDuration: '默认时长必须是 4-12 之间的整数秒',
        retry: '重试',
        modelImage25: 'agnes-image-2.5-flash',
        modelImage21: 'agnes-image-2.1-flash',
        modelImage20: 'agnes-image-2.0-flash',
        modelVideo25: 'agnes-video-2.5',
        modelVideo25Flash: 'agnes-video-2.5-flash',
      },
      en: {
        title: 'AI image & video',
        cfAccountTitle: 'Cloudflare account',
        cfParamsTitle: 'Image parameters',
        agnesTitle: 'Agnes',
        cloudTitle: 'Image (Cloudflare)',
        cloudHint: 'Text-to-image through Workers AI (FLUX.2 [klein] by default); fast and free, written into the workspace.',
        enableImage: 'Enable Cloudflare image generation',
        cfToken: 'Cloudflare API Token',
        cfAccount: 'Account ID',
        cfAccountHint: 'Leave empty to read the CF_ACCOUNT_ID credential reference.',
        model: 'Model id',
        imageDir: 'Image output dir',
        accountTitle: 'Agnes account',
        accountHint: 'Image and video share one API key (AGNES_API_KEY). International Base URL: https://apihub.agnes-ai.com; China site: https://api.agnes-ai.cn.',
        agnesKey: 'Agnes API Key',
        agnesBase: 'Base URL',
        agnesImageTitle: 'Image (Agnes)',
        agnesImageHint: 'Agnes Image 2.5 Flash: text-to-image, image-to-image and multi-image composition at 1K-4K tiers and any supported ratio.',
        enableAgnesImage: 'Enable Agnes image generation',
        agnesImageModel: 'Default image model',
        agnesImageSize: 'Default size tier',
        agnesImageRatio: 'Default ratio',
        agnesDir: 'Image output dir',
        agnesVideoTitle: 'Video (Agnes)',
        agnesVideoHint: 'Agnes Video 2.5: text-to-video, keyframe control and multimodal reference; reference media must be public URLs; flash is 720P-only and rejects reference videos.',
        enableAgnesVideo: 'Enable Agnes video generation',
        agnesVideoModel: 'Default video model',
        agnesVideoSize: 'Default resolution',
        agnesVideoAspect: 'Default aspect ratio',
        agnesVideoDuration: 'Default duration (s)',
        agnesVideoDir: 'Video output dir',
        configured: 'Configured',
        notConfigured: 'Not configured',
        secretPlaceholderConfigured: 'Configured — type a new value to overwrite',
        secretPlaceholderEmpty: 'Paste the key, then save',
        credentialsNote: 'Keys are stored in the DSH credential store under their reference names (CF_API_TOKEN / CF_ACCOUNT_ID / AGNES_API_KEY). This page never echoes them and never writes them to configuration.',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved; effective immediately',
        saveFailed: 'Save failed: ',
        loading: 'Loading settings…',
        loadFailed: 'Unable to read settings: ',
        invalidDuration: 'Default duration must be an integer between 4 and 12',
        retry: 'Retry',
        modelImage25: 'agnes-image-2.5-flash',
        modelImage21: 'agnes-image-2.1-flash',
        modelImage20: 'agnes-image-2.0-flash',
        modelVideo25: 'agnes-video-2.5',
        modelVideo25Flash: 'agnes-video-2.5-flash',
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

    /** One labelled text input bound to a settings draft field. */
    function TextRow(props) {
      return h(Row, { label: props.label },
        h('input', {
          className: 'dsh-media-input',
          type: 'text',
          value: props.value ?? '',
          placeholder: props.placeholder,
          spellCheck: false,
          'aria-label': props.label,
          onChange: event => props.onChange(event.target.value),
        }),
      )
    }

    /**
     * One labelled dropdown bound to a settings draft field. A native `<select>` popup
     * grows to fit its widest option and cannot be styled, so this renders its own
     * fixed-width menu instead.
     */
    function SelectRow(props) {
      const [open, setOpen] = React.useState(false)
      const wrap = React.useRef(null)
      const current = props.options.find(option => option.value === props.value)
        ?? { value: props.value, label: props.value ?? '' }

      React.useEffect(() => {
        if (!open) return undefined
        const onPointer = event => {
          if (wrap.current !== null && !wrap.current.contains(event.target)) setOpen(false)
        }
        const onKey = event => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', onPointer)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onPointer)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      return h(Row, { label: props.label },
        h('div', { className: 'dsh-media-dropdown', ref: wrap },
          h('button', {
            type: 'button',
            className: 'dsh-media-input dsh-media-dropdown-trigger',
            'aria-haspopup': 'listbox',
            'aria-expanded': open ? 'true' : 'false',
            'aria-label': props.label,
            onClick: () => setOpen(value => !value),
          },
            h('span', { className: 'dsh-media-dropdown-value' }, current.label),
            h('span', { className: 'dsh-media-dropdown-caret', 'aria-hidden': 'true' }, '▾'),
          ),
          open
            ? h('ul', { className: 'dsh-media-dropdown-menu', role: 'listbox', 'aria-label': props.label },
                props.options.map(option => h('li', {
                  key: option.value,
                  role: 'option',
                  'aria-selected': option.value === props.value ? 'true' : 'false',
                  className: `dsh-media-dropdown-item${option.value === props.value ? ' selected' : ''}`,
                  onClick: () => {
                    props.onChange(option.value)
                    setOpen(false)
                  },
                }, option.label)),
              )
            : null,
        ),
      )
    }

    /** One section inside the settings card: title, hint, an optional switch, and rows. */
    function BlockHead(props) {
      return h('div', { className: 'dsh-media-block-head' },
        h('div', null,
          h('p', { className: 'dsh-media-block-title' }, props.title),
          props.hint === undefined ? null : h('p', { className: 'dsh-media-card-hint' }, props.hint),
        ),
        props.switch === undefined ? null : props.switch,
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

      const imageSizeOptions = ['1K', '2K', '3K', '4K'].map(value => ({ value, label: value }))
      const imageRatioOptions = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9'].map(value => ({ value, label: value }))
      const videoSizeOptions = ['720P', '1080P', '1K', '2K'].map(value => ({ value, label: value }))
      const videoRatioOptions = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'].map(value => ({ value, label: value }))
      const imageModelOptions = [
        { value: 'agnes-image-2.5-flash', label: t('modelImage25') },
        { value: 'agnes-image-2.1-flash', label: t('modelImage21') },
        { value: 'agnes-image-2.0-flash', label: t('modelImage20') },
      ]
      const videoModelOptions = [
        { value: 'agnes-video-2.5', label: t('modelVideo25') },
        { value: 'agnes-video-2.5-flash', label: t('modelVideo25Flash') },
      ]

      return h('div', { className: 'dsh-media-page', 'data-dsh-media': 'page' },
        h('style', null, CSS),

        h('section', { className: 'dsh-media-card' },
          h('div', { className: 'dsh-media-card-head' },
            h('div', null,
              h('h4', { className: 'dsh-media-card-title' }, t('cloudTitle')),
              h('p', { className: 'dsh-media-card-hint' }, t('cloudHint')),
            ),
            h(Switch, {
              checked: draft.enableImage === true,
              label: t('enableImage'),
              disabled: busy,
              onChange: next => update('enableImage', next),
            }),
          ),

          h('div', { className: 'dsh-media-block' },
            h(BlockHead, { title: t('cfAccountTitle') }),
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
            ),
          ),

          h('div', { className: 'dsh-media-block' },
            h(BlockHead, { title: t('cfParamsTitle') }),
            h('div', { className: 'dsh-media-rows' },
              h(TextRow, {
                label: t('model'),
                value: draft.model,
                placeholder: '@cf/black-forest-labs/flux-2-klein-4b',
                onChange: next => update('model', next),
              }),
              h(TextRow, {
                label: t('imageDir'),
                value: draft.outputDir,
                placeholder: 'ai-images',
                onChange: next => update('outputDir', next),
              }),
            ),
          ),
        ),

        h('section', { className: 'dsh-media-card' },
          h('div', { className: 'dsh-media-card-head' },
            h('div', null,
              h('h4', { className: 'dsh-media-card-title' }, t('agnesTitle')),
            ),
          ),

          h('div', { className: 'dsh-media-block' },
            h(BlockHead, { title: t('accountTitle'), hint: t('accountHint') }),
            h('div', { className: 'dsh-media-rows' },
              h(Row, { label: t('agnesKey') },
                h(SecretField, {
                  t,
                  label: t('agnesKey'),
                  value: props.agnesKey,
                  configured: credentials.AGNES_API_KEY?.configured === true,
                  onChange: props.onAgnesKey,
                }),
              ),
              h(TextRow, {
                label: t('agnesBase'),
                value: draft.agnesBaseUrl,
                placeholder: 'https://apihub.agnes-ai.com',
                onChange: next => update('agnesBaseUrl', next),
              }),
            ),
          ),

          h('div', { className: 'dsh-media-block' },
            h(BlockHead, {
              title: t('agnesImageTitle'),
              hint: t('agnesImageHint'),
              switch: h(Switch, {
                checked: draft.enableAgnesImage === true,
                label: t('enableAgnesImage'),
                disabled: busy,
                onChange: next => update('enableAgnesImage', next),
              }),
            }),
            h('div', { className: 'dsh-media-rows' },
              h(SelectRow, {
                label: t('agnesImageModel'),
                value: draft.agnesImageModel,
                options: imageModelOptions,
                onChange: next => update('agnesImageModel', next),
              }),
              h(SelectRow, {
                label: t('agnesImageSize'),
                value: draft.agnesImageSize,
                options: imageSizeOptions,
                onChange: next => update('agnesImageSize', next),
              }),
              h(SelectRow, {
                label: t('agnesImageRatio'),
                value: draft.agnesImageRatio,
                options: imageRatioOptions,
                onChange: next => update('agnesImageRatio', next),
              }),
              h(TextRow, {
                label: t('agnesDir'),
                value: draft.agnesOutputDir,
                placeholder: 'agnes-images',
                onChange: next => update('agnesOutputDir', next),
              }),
            ),
          ),

          h('div', { className: 'dsh-media-block' },
            h(BlockHead, {
              title: t('agnesVideoTitle'),
              hint: t('agnesVideoHint'),
              switch: h(Switch, {
                checked: draft.enableAgnesVideo === true,
                label: t('enableAgnesVideo'),
                disabled: busy,
                onChange: next => update('enableAgnesVideo', next),
              }),
            }),
            h('div', { className: 'dsh-media-rows' },
              h(SelectRow, {
                label: t('agnesVideoModel'),
                value: draft.agnesVideoModel,
                options: videoModelOptions,
                onChange: next => update('agnesVideoModel', next),
              }),
              h(SelectRow, {
                label: t('agnesVideoSize'),
                value: draft.agnesVideoSize,
                options: videoSizeOptions,
                onChange: next => update('agnesVideoSize', next),
              }),
              h(SelectRow, {
                label: t('agnesVideoAspect'),
                value: draft.agnesVideoAspect,
                options: videoRatioOptions,
                onChange: next => update('agnesVideoAspect', next),
              }),
              h(Row, { label: t('agnesVideoDuration') },
                h('input', {
                  className: 'dsh-media-input',
                  type: 'number',
                  min: 4,
                  max: 12,
                  step: 1,
                  value: draft.agnesVideoDuration ?? 5,
                  'aria-label': t('agnesVideoDuration'),
                  onChange: event => update('agnesVideoDuration', Number.parseInt(event.target.value, 10) || 0),
                }),
              ),
              h(TextRow, {
                label: t('agnesVideoDir'),
                value: draft.agnesVideoOutputDir,
                placeholder: 'agnes-videos',
                onChange: next => update('agnesVideoOutputDir', next),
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
      const [agnesKey, setAgnesKey] = React.useState('')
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
          setAgnesKey('')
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
        if (!Number.isInteger(draft.agnesVideoDuration) || draft.agnesVideoDuration < 4 || draft.agnesVideoDuration > 12) {
          setNotice({ tone: 'error', text: t('invalidDuration') })
          return
        }
        setBusy(true)
        setNotice(null)
        try {
          const payload = { ...draft }
          if (cfToken.trim() !== '') payload.cfToken = cfToken.trim()
          if (agnesKey.trim() !== '') payload.agnesKey = agnesKey.trim()
          const next = await callSettings(ctx, 'update', payload)
          setValue(next)
          setDraft({ ...next.settings })
          setCfToken('')
          setAgnesKey('')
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
          agnesKey,
          onCfToken: setCfToken,
          onAgnesKey: setAgnesKey,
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
