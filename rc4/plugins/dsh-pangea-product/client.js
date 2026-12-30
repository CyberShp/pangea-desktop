// Project the existing Connectors components into the workbench. Configuration,
// credentials, command consent, probes and storage remain owned by the Host.
window.__ModuleLoader__.load({
  id: 'dsh-pangea-product',
  factory: require => {
    const { createElement: h, useState, useEffect, useRef, useCallback } = require('react')
    const { createPortal } = require('react-dom')
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const path = '/api/pangea-product/native-extensions'
    const wait = (mode='working',kind='inline') => h('pangea-wait',{mode,kind,'aria-hidden':'true'})
    const states = { on: '已开启', off: '已关闭', disabled: '已关闭', connected: '已连接', connecting: '连接中', failed: '连接失败' }
    // Localized display descriptions only. Skill invocation still reads its original source.
    const builtins = new Map([
      ['diagnose-windows-sandbox-acl', '诊断 Windows 沙箱中的文件访问问题，检查目录权限并修复已确认的异常。'],
      ['computer-use', '为桌面应用、窗口与设备输入操作提供使用规则。'],
      ['office', '创建、编辑和检查文档、演示文稿及电子表格，支持格式转换与重新计算。'],
      ['official-plugins', '查询已安装的插件及其能力，帮助查找可用功能和设置。'],
      ['personalized-pages', '根据对话中的需求规划可重复打开和更新的页面或小工具。'],
    ])
    const brandKeys = new Set(['stdio.body', 'stdio.enableBody', 'import.blocked.template', 'import.blocked.draft', 'import.risk'])

    // The stock Connectors tab owns both child slots. Render the same winning
    // entries as root factories so the native renderer binds their live stores,
    // locale and account UI without redeclaring slots or starting another stream.
    function projectConnector(ctx, key, id, name) {
      let current
      let dispose
      const sync = () => {
        const entry = ctx.slots.entriesOfSlot(key).find(row => !id || row.options.id === id)
        if (current === entry) return
        dispose?.()
        dispose = null
        current = entry
        if (!entry) return
        dispose = ctx.slots.registerFactory({ name, scope: 'root', locale: entry.locale, inject: entry.inject }, props => {
          const { t, onChanged, onRemove, ...rest } = props
          const revision = props.useCustomServers(s => s.revision)
          const rows = props.useCustomServers(s => s.servers)
          useEffect(() => { if (revision) onChanged?.() }, [revision, onChanged])
          if (onRemove) rest.remove = id => onRemove(rows.find(s => s.id === id && !s.inherited)?.name, revision)
          const translate = (key, ...args) => {
            const text = t(key, ...args)
            return brandKeys.has(key) ? text.replace('DSH', 'PANGEA') : text
          }
          return h(entry.component, { ...rest, t: translate })
        })
      }
      const unsub = ctx.slots.subscribe(key, sync)
      sync()
      return () => { unsub(); dispose?.() }
    }

    const style = `
      [data-native-extensions] { width:100%; max-width:1180px; box-sizing:border-box; margin:0 auto; padding:clamp(20px,3.3vh,34px) var(--pangea-gutter,32px) 36px; font:14px/1.55 var(--pangea-font); color:var(--pangea-ink); }
      [data-native-extensions] .ext-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px 16px }
      [data-native-extensions] .ext-stack { display:flex; align-items:center; gap:9px; flex-wrap:wrap }
      [data-native-extensions] h1 { font-size:27px; line-height:1.35; font-weight:650; letter-spacing:-.45px; margin:0 }
      [data-native-extensions] h2 { font-size:18px; font-weight:625; margin:0 }
      [data-native-extensions] .ext-info { margin:5px 0 0; font-size:14px; color:var(--pangea-muted); line-height:1.62; overflow-wrap:anywhere }
      [data-native-extensions] .ext-box { padding:clamp(18px,2.5vw,28px); margin:20px 0 0; background:#fff; border:1px solid var(--pangea-hairline); box-shadow:var(--pangea-card-shadow); border-radius:var(--pangea-radius,16px); }
      [data-native-extensions] .ext-item { padding:16px 0; border-top:1px solid var(--pangea-hairline) }
      [data-native-extensions] .ext-item:last-child { padding-bottom:0 }
      [data-native-extensions] .ext-item strong { font-weight:600; overflow-wrap:anywhere }
      [data-native-extensions] .ext-copy { flex:1 1 320px; min-width:0 }
      [data-native-extensions] .ext-tile { padding:4px 8px; font-size:12px; border-radius:6px; background:var(--pangea-subtle); color:var(--pangea-muted) }
      [data-native-extensions] .ext-tile[data-enabled=true] { background:#e7f6f0; color:var(--pangea-success) }
      [data-native-extensions] .ext-error { color:var(--pangea-red); margin:12px 0 0; overflow-wrap:anywhere }
      [data-native-extensions] .ext-action, [data-native-extensions] input[type=file]::file-selector-button {
        border:1px solid var(--pangea-line); background:#fff; color:var(--pangea-ink); font:520 14px/1.5 var(--pangea-font); border-radius:9px; min-height:37px; cursor:pointer; padding:6px 13px;
      }
      [data-native-extensions] .ext-action:enabled:hover, [data-native-extensions] input[type=file]::file-selector-button:hover { background:var(--pangea-blue-soft); color:var(--pangea-link) }
      [data-native-extensions] .ext-action[data-ext-action=install], [data-native-extensions] .ext-action[data-ext-action=update] { background:var(--pangea-blue); color:white; border-color:var(--pangea-blue) }
      [data-native-extensions] .ext-action:disabled { opacity:.55; cursor:default }
      [data-native-extensions] input[type=file] { min-width:0; max-width:100%; font-size:13px; color:var(--pangea-muted) }
      [data-native-extensions] input[type=file]::file-selector-button { margin-right:10px }
      [data-native-extensions] [data-custom-servers] { margin-top:12px }
      [data-native-extensions] [data-custom-servers] h3 { margin-bottom:0; font-weight:550 }
      [data-native-extensions] { --dsw-alias-border-l3:var(--pangea-line); --dsw-alias-border-l4:#dce1ea;
        --dsw-alias-button-primary-fill:var(--pangea-blue); --dsw-alias-button-primary-hover:var(--pangea-blue-hover);
        --dsw-alias-label-primary-foreground:white; --dsw-alias-interactive-bg-active:var(--pangea-blue-soft) }
      [data-native-extensions] .ext-action:disabled { color:#74839a; background:#eff2f7; border-color:#e5ebf4; opacity:1 }
      [data-native-extensions] .ext-box:has([data-ext-action=install]) {
        background:linear-gradient(115deg,#e2efff,#ebf4ff); border-color:#d3e5ff; padding-block:22px;
      }
      [data-native-extensions] .ext-box:has([data-ext-action=install]) input { font-size:14px }
      [data-native-extensions] .ext-box:has([data-ext-action=install]) button:disabled { background:white; color:#74839a }
      [data-native-extensions] .ext-pending { color:var(--pangea-muted); display:grid; gap:16px; font-size:14px }
      [data-native-extensions] .ext-pending i { display:block; height:12px; width:min(680px,82%); background:#e9eff8; border-radius:5px }
      [data-native-extensions] .ext-pending i:last-child { width:min(460px,61%) }
      [data-native-extensions] .ext-register { margin-top:16px; border:1px solid var(--pangea-hairline); padding:16px 22px; background:white; border-radius:14px }
      [data-native-extensions] .ext-register summary { color:var(--pangea-link); font-weight:550; cursor:pointer }
      [data-native-extensions] .ext-register p { margin-top:12px; font-size:13px }
      [data-native-extensions] .ext-search { font:14px/1.5 var(--pangea-font); border-radius:10px; border:1px solid var(--pangea-control-border); padding:8px 12px; flex:0 1 245px; max-width:100%; color:var(--pangea-ink); min-width:0; background:#fff }
      [data-native-extensions] .ext-item .ext-info { font-size:13px; line-height:1.7 }
      [data-native-extensions] .ext-item strong { font-size:15px }
      [data-native-extensions] .ext-error { padding:13px 16px; background:#fff2f3; border-radius:11px }
      [data-native-extensions] .ext-stack:has([data-slot-factory]) button { min-height:38px; padding-inline:14px; font-size:14px; border-radius:9px }
      [data-native-extensions] [data-custom-servers] { margin-top:18px; border-top:1px solid var(--pangea-hairline); padding-top:16px }
      [data-native-extensions] [data-custom-servers]:has([data-custom-server-page]) { border:0; margin:16px auto 0; padding:0 }
      [data-native-extensions] [data-custom-servers] h3 { color:var(--pangea-ink); font-size:16px; font-weight:600 }
      [data-native-extensions] [data-custom-servers]>p { color:var(--pangea-muted); padding:20px; text-align:center; border-radius:12px; background:#f5f8fd }
      [data-native-extensions] [data-custom-server-page] { width:100%; max-width:860px; margin-inline:auto }
      [data-native-extensions] [data-custom-server-page] h3 { font-size:21px; margin:0 0 12px }
      [data-native-extensions] [data-custom-server-page] [class$="_form"] { gap:20px }
      [data-native-extensions] [data-custom-server-page] [class$="_label"] { font-size:14px; color:var(--pangea-ink); font-weight:550 }
      [data-native-extensions] [data-custom-server-page] [class$="_wrap"]:has(>input) { border-color:var(--pangea-control-border); border-radius:10px; min-height:41px }
      [data-native-extensions] [data-custom-server-page] :is(button,input,textarea) { font-family:inherit }
      [data-native-extensions] [data-custom-server-page] button:not([role=tab]) { border-radius:9px }
      [data-native-extensions] [data-custom-server-page] [role=tablist] { border-radius:10px; background:#eaf0f7 }
      [data-native-extensions] [data-custom-server-page] [class*="_primary"] { padding-inline:18px }
      [data-native-extensions] .ext-action:is(select) { background:#f7faff; padding:8px 12px; min-height:42px }
      [data-native-extensions] .ext-action[data-ext-action=back] { color:var(--pangea-link); border-color:transparent; padding-left:0 }
      [data-native-extensions] [data-custom-server-page] input { font-size:14px }
      [data-native-extensions] .ext-action:focus-visible { outline:2px solid var(--pangea-blue); outline-offset:2px }
      [data-native-extensions] .ext-action[data-ext-action=delete] { color:var(--pangea-red,#b33240); border-color:#efccd1 }
      [data-native-extensions] .ext-action[data-ext-action=delete]:hover { color:#a82836; background:#fff2f3 }
      [data-native-extensions] .ext-action[data-ext-action=confirm-delete] { background:#b93143; border-color:#b93143; color:white }
      [data-native-extensions] .ext-action[data-ext-action=confirm-delete]:hover { background:#9f2536; color:white }
      [data-native-extensions] .ext-confirm { display:flex; align-items:center; gap:8px; flex-wrap:wrap; background:#fff5f5; padding:8px 12px; border-radius:10px; max-width:100%; overflow-wrap:anywhere; font-size:13px }
      [data-native-extensions] .ext-confirm span { max-width:42ch }
      [data-native-extensions] .ext-extra { margin-top:7px; font-size:13px; color:var(--pangea-muted) }
      [data-native-extensions] .ext-extra summary { cursor:pointer; color:var(--pangea-link); width:fit-content; max-width:100% }
      [data-native-extensions] .ext-extra ul { margin:6px 0; padding:0 0 0 20px; max-height:150px; overflow:auto; overflow-wrap:anywhere }
      [data-native-extensions] .ext-warn { margin-top:7px; color:#855208; overflow-wrap:anywhere; font-size:13px }
      [data-native-extensions] .ext-choose { display:flex; gap:10px; flex-wrap:wrap; margin-top:16px; align-items:center }
      [data-native-extensions] .ext-choose strong { overflow-wrap:anywhere; font-weight:550; flex:1 1 210px }
      [data-native-extensions] .ext-choose [data-ext-action=folder] { border-color:#8ab7ef; color:#135bb6 }
      [data-native-extensions] .ext-choose > [data-ext-action=install] { margin-left:auto }
      [data-native-extensions] .ext-status { color:var(--pangea-success,#12754f); margin:12px 0 0; overflow-wrap:anywhere }
      [data-native-extensions] .ext-item .ext-stack { min-width:0; max-width:100% }
      [data-native-extensions] .ext-chooser { position:relative; display:inline-flex; align-items:center; box-sizing:border-box }
      [data-native-extensions] .ext-chooser:focus-within { outline:2px solid var(--pangea-blue); outline-offset:2px }
      [data-native-extensions] .ext-chooser:hover { background:var(--pangea-blue-soft); color:var(--pangea-link) }
      [data-native-extensions] .ext-chooser input { position:absolute; inset:0; opacity:0; width:100%; height:100%; cursor:pointer }
      [data-native-extensions] .ext-chooser:has(:disabled) { opacity:.55; cursor:default }
      [data-native-extensions]:is([data-native-extensions=skill],[data-native-extensions=mcp]) {
        container:extensions / inline-size;
        & .ext-box { margin-top:16px; padding:clamp(18px,2.1cqw,26px); border-radius:16px }
        & .ext-bar > h1 { font-size:25px }
        & .ext-box h2 { font-size:17px }
        & .ext-info { font-size:13px; line-height:1.65 }
        & .ext-rows { margin-top:14px }
        & .ext-item { padding:15px 10px; margin:0; border-color:#e8eff8; background:transparent }
        & .ext-item:is(:hover,:focus-within) { border-radius:11px; background:#f5faff; border-color:transparent }
        & .ext-item:hover + .ext-item { border-color:transparent }
        & .ext-item .ext-stack:empty { display:none }
        & .ext-skill-filter { display:flex; flex-wrap:wrap; gap:9px; align-items:center; min-width:0; color:var(--pangea-muted); font-size:13px; font-variant-numeric:tabular-nums }
        & .ext-search { flex:1 1 195px; min-width:0; width:220px; max-width:100%; color:var(--pangea-ink); background:#f9fbff }
        & .ext-no-results { padding:30px 12px; text-align:center; background:#f6faff; border-radius:12px; display:grid; justify-items:center; gap:12px }
        & .ext-box:has(.ext-art) { border-color:#cee3fb; background:var(--ext-cover,linear-gradient(117deg,#f4faff,#e0f0ff 84%,#d6eaff)) }
        & .ext-art { display:block; flex:none; pointer-events:none; margin:-10px 2px -8px -8px; filter:drop-shadow(0 6px 8px #2767b312) }
        & .ext-chooser { gap:7px; cursor:pointer; font-size:13px }
        & .ext-chooser svg { color:#1b70dd }
        & .ext-tile { padding:3px 8px }
        & [data-custom-servers] > p {
          padding:30px 16px; background:#f8fbff; border:1px dashed #ccdef8; color:var(--pangea-muted);
          line-height:1.65; font-size:14px; border-radius:12px; margin-block:12px 0;
        }
        & [data-custom-servers] h3 { margin-block:0 }
        & [data-custom-servers] { margin-top:24px; padding-top:22px }
        & [data-custom-servers]:has([data-custom-server-page]) { margin-top:12px; padding:0 }
        & [data-custom-server-page] { max-width:790px; margin-block:0 6px }
        & [data-custom-server-page] h3 { margin-bottom:10px; font-size:19px }
        & [data-custom-server-page] [class$="_form"] { gap:15px }
        & [data-custom-server-page] [class$="_wrap"]:focus-within { border-color:#3389fa; box-shadow:0 0 0 3px #1480fb12 }
        & .ext-register { background:#fff; border:1px solid var(--pangea-line); padding:14px 21px; margin-top:13px }
        & [data-ext-action]:is(button,label) { box-sizing:border-box; gap:7px; display:inline-flex; align-items:center; justify-content:center; min-height:36px; font-size:13px }
        & [data-ext-action=install]:enabled { background:var(--pg-glow),linear-gradient(#2080ff,#0868ed); border-color:#126fee; box-shadow:0 3px 8px #0e5adc20; color:white }
      }
      [data-native-extensions=skill] {
        & .ext-box:has(.ext-art) { display:flow-root }
        & .ext-box > .ext-art { float:right; margin:-2px 4px 6px 14px }
        & .ext-box:has(.ext-art) .ext-info:last-child { margin-top:10px; color:#4a6585; font-size:12px }
      }
      [data-native-extensions=mcp] .ext-box:has(.ext-art) {
        --ext-cover:linear-gradient(107deg,#e8f5ff,#f5faff) 0 0 / 100% 114px no-repeat,white;
        & .ext-bar:has(.ext-art) { min-height:70px; gap:12px }
        & .ext-copy { flex:1 1 185px }
        & [data-custom-servers] { border-color:#d2e5f9 }
      }
      [data-native-extensions] :is(.ext-search,select.ext-action):focus {
        background:white; outline:none; border-color:#438bfa; box-shadow:0 0 0 3px #157bff14;
      }
      [data-native-extensions=bindings] [data-flow] .flow-summary { border-radius:10px; padding-inline:10px; margin-inline:0 }
      [data-native-extensions=bindings] [data-flow] .flow-summary:is(:hover,:focus-within,:has([aria-expanded=true])) { background:#f4f9ff }
      [data-native-extensions=bindings] [data-flow] .flow-form { background:#f0f6ff; border:1px solid #deebff }
      @container extensions (max-width:800px) {
        [data-native-extensions=mcp] .ext-box .ext-art { width:102px; margin-right:0 }
        [data-native-extensions=skill] .ext-box > .ext-art { width:114px; margin-top:-10px }
      }
      @container extensions (max-width:685px) {
        [data-native-extensions]:is([data-native-extensions=mcp],[data-native-extensions=skill]) .ext-box .ext-art { display:none }
        [data-native-extensions=mcp] .ext-box:has(.ext-art) { --ext-cover:linear-gradient(#edf7ff,white 72%) }
      }
      @media (prefers-reduced-motion:no-preference) {
        :root:not([data-pangea-motion=quiet]) [data-native-extensions] {
          & .ext-art g { transition:translate .48s var(--pg-settle,ease-out) }
          & .ext-box:is(:hover,:focus-within) .ext-art-front { translate:0 -8px }
          & .ext-box:is(:hover,:focus-within) .ext-art-middle { translate:0 -3px }
          & .ext-box:is(:hover,:focus-within) .ext-art-left { translate:8px 0 }
          & .ext-box:is(:hover,:focus-within) .ext-art-right { translate:-8px 0 }
          & .ext-box, & .flow-form, & .ext-no-results, & [data-custom-server-page] { animation:pg-settle .29s var(--pg-settle,ease-out) backwards }
          & :is(.ext-action,.ext-search,.ext-item,.flow-summary,.ext-stack button) {
            transition:color .16s,background-color .16s,border-color .2s,box-shadow .22s,scale .22s,translate .26s var(--pg-settle,ease-out);
          }
          & :is(.ext-action,.ext-stack button,.ext-chooser):active:not(:disabled) { scale:.976 }
          & .ext-action svg { transition:translate .28s ease-out,rotate .5s var(--pg-spring,ease-out); transform-origin:center }
          & [data-ext-action=refresh]:hover:enabled svg { rotate:200deg }
          & [data-ext-action=back]:hover:enabled svg { translate:-3px 0 }
          & .ext-chooser:hover svg { translate:0 -1px; rotate:-8deg }
        }
      }
    `
    const bar = (...children) => h('div', { className: 'ext-bar' }, ...children)
    const stack = (...children) => h('div', { className: 'ext-stack' }, ...children)
    const info = text => h('p', { className: 'ext-info' }, text)
    const card = (...children) => h('section', { className: 'ext-box' }, ...children)
    const title = (label, note) => h('div', { className: 'ext-copy' }, h('h2', null, label), note && info(note))

    // The list is rendered by the native connector slot. Keep one remove
    // control per record, falling back to the product row if the slot is absent.
    function useConnectorTargets(container, active) {
      const [targets, setTargets] = useState(new Map())
      useEffect(() => {
        const node = container.current
        if (!active || !node) return
        function sync() {
          const next = new Map()
          for (const el of node.querySelectorAll('[data-custom-server]')) {
            const name = el.dataset.customServer
            next.set(name,next.has(name) ? null : el)
          }
          setTargets(old => old.size === next.size && [...next].every(([key,value]) => old.get(key) === value) ? old : next)
        }
        const observer = new window.MutationObserver(sync)
        observer.observe(node, { childList:true, subtree:true, attributes:true, attributeFilter:['data-custom-server'] })
        sync()
        return () => observer.disconnect()
      }, [active, container])
      return targets
    }

    function chooseSkills(mode, files) {
      if (mode === 'md' && files[0].size > 256 * 1024) throw Error('单文件技能上限为 256 KB。')
      let label = files[0].name
      if (mode === 'folder') {
        const roots = new Set(files.filter(f => /(^|\/)skill\.md$/i.test(f.webkitRelativePath))
          .map(f => f.webkitRelativePath.slice(0, -f.name.length)))
        if (!roots.size) throw Error('所选文件夹中没有找到 SKILL.md。')
        // When a parent is selected, only transfer files belonging to a skill.
        files = files.filter(f => {
          const path = f.webkitRelativePath
          for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i+1)) {
            if (roots.has(path.slice(0,i+1))) return true
          }
          return false
        })
        label = files[0].webkitRelativePath.split('/')[0] + ' · ' + roots.size + ' 个技能 · ' + files.length + ' 个文件'
      }
      if (files.length > 4096 || files.reduce((n, f) => n + f.size, 0) > 32 * 1024 * 1024) {
        throw Error('每次最多导入 4096 个文件、32 MiB，可拆分后分批安装。')
      }
      return {mode, files, label}
    }
    async function encodeFile(file) {
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (bytes.toBase64) return bytes.toBase64()
      let raw = ''
      for (let i=0; i<bytes.length; i+=16384) raw += String.fromCharCode(...bytes.subarray(i,i+16384))
      return window.btoa(raw)
    }
    async function installInput({mode, files}, id, conflicts) {
      if (mode === 'md') return { action:id ? 'update':'install', id, text:await files[0].text() }
      const input = { action:'install-package', id, replacements:conflicts?.map(item=>item.id) }
      if (mode === 'zip') input.zip = await encodeFile(files[0])
      else {
        input.files = []
        for (const file of files) input.files.push({path:file.webkitRelativePath, data:await encodeFile(file)})
      }
      return input
    }

    const envApi = '/api/pangea-companion/environments'
    const roles = { host:'测试主机', array:'存储阵列' }
    function SshPanel({selection, pending, refresh, revision}) {
      const [choices,setChoices] = useState(null)
      const [result,setResult] = useState('')
      const [testing,setTesting] = useState(false)
      const probe = useRef(null)
      useEffect(() => {
        const request = new AbortController()
        setChoices(null)
        setResult('')
        setTesting(false)
        // Only the saved selector list. Opening the panel never initiates SSH.
        fetch(envApi+'?ssh_targets=1',{cache:'no-store',redirect:'error',signal:AbortSignal.any([request.signal,AbortSignal.timeout(8000)])})
          .then(async response => {
            const rows = response.ok && (await response.json()).ssh_targets
            if (!Array.isArray(rows)) throw Error()
            const safe = rows.filter(row=>row && typeof row.id === 'string' && row.id && typeof row.name === 'string' &&
              typeof row.updatedAt === 'string' && Array.isArray(row.targets) && row.targets.length &&
              row.targets.every(kind=>Object.hasOwn(roles,kind)))
              .map(({id,name,updatedAt,targets})=>({id,name,updatedAt,targets}))
            if (!request.signal.aborted) setChoices(safe)
          }).catch(()=>{if (!request.signal.aborted) setChoices(false)})
        return () => { request.abort(); probe.current?.abort() }
      },[revision])
      const list = choices || []
      const selected = list.find(row=>row.id === selection.environmentId && row.updatedAt === selection.environmentUpdatedAt)
      const stale = !!selection.environmentId && !selected
      const target = {environmentId:selection.environmentId,environmentUpdatedAt:selection.environmentUpdatedAt}
      async function test() {
        if (!selected || probe.current) return
        const request = new AbortController()
        probe.current = request
        setTesting(true)
        setResult('')
        const results = []
        for (const kind of selected.targets) {
          if (request.signal.aborted) break
          let connected = false
          try {
            const response = await fetch(envApi,{
              method:'POST',headers:{'Content-Type':'application/json'},redirect:'error',
              signal:AbortSignal.any([request.signal,AbortSignal.timeout(30000)]),
              body:JSON.stringify({action:'test_ssh_target',...target,kind}),
            })
            connected = response.ok && (await response.json()).result?.connected === true
          } catch { /* Never display raw device errors. */ }
          results.push(roles[kind]+(connected ? '已连接' : '连接失败，请到「环境管理 → 设备管理」检查连接'))
        }
        if (!request.signal.aborted) { setResult(results.join(' · '));setTesting(false) }
        if (probe.current === request) probe.current = null
      }
      const disabled = pending || testing
      const note = choices === null ? '正在读取已保存的连接…' : choices === false ? '无法读取设备列表，请刷新重试。' :
        selection.environmentId && !selected ? '原连接已变化，请重新选择。' :
        !list.length ? '请先在「环境管理 → 设备管理」中保存连接。' : '选择后，分析和讨论助手可按需查询该环境。选择“不使用 SSH”即可停用。'
      return h('article',{'aria-label':'SSH MCP',className:'ext-box'},
        title('SSH MCP',choices === null ? h('span', {role:'status'}, wait(), note) : note),
        h('div',{className:'ext-bar',style:{marginTop:14}},
          h('select',{'aria-label':'SSH 环境',className:'ext-action',style:{flex:'1 1 240px',minWidth:0,maxWidth:'100%'},
            value:stale ? '__stale__' : selected?.id || '',disabled:disabled || (!list.length && !stale),
            onChange:event=>{
              const row = list.find(item=>item.id===event.target.value)
              refresh({action:'select-ssh',environmentId:row?.id || '',environmentUpdatedAt:row?.updatedAt || ''})
            }},h('option',{value:''},'不使用 SSH'),
            stale && h('option',{value:'__stale__',disabled:true},choices === null ? '正在读取…' : '原连接不可用'),
            ...list.map(row=>h('option',{key:row.id,value:row.id},
              row.name+' · '+row.targets.map(kind=>roles[kind]).join('、')))),
          h('button',{type:'button',className:'ext-action',disabled:disabled || !selected,onClick:test},testing && wait(), testing?'测试中…':'测试 SSH 连接')),
        result && h('p',{role:'status',className:'ext-info'},result))
    }

    const flows = [
      ['coverage-query', '平台查询覆盖率'],
      ['module-analysis', '模块分析'],
      ['branch-analysis', '分支分析'],
      ['risk-analysis', '风险分析'],
      ['coverage-analysis', '覆盖率分析'],
      ['live-verification', '真机核验'],
      ['assistant', '讨论助手'],
    ]
    const mcpOnlyFlows = new Set(['module-analysis','branch-analysis','coverage-analysis'])
    const bindingStyle = `
      [data-native-extensions=bindings] { padding:20px 24px; margin:0; min-width:0; max-width:none; background:white; border:1px solid var(--pangea-hairline); border-radius:16px; container:bindings / inline-size }
      [data-flow] { border-top:1px solid var(--pangea-hairline) }
      [data-flow] .flow-summary { display:grid; grid-template-columns:128px 86px minmax(0,1fr) auto; gap:8px 14px; align-items:center; min-height:62px; padding:11px 0 }
      [data-flow] .flow-summary strong { font-weight:600; font-size:15px }
      [data-flow] .flow-summary p { margin:0; font-size:13px }
      [data-flow] .ext-tile { justify-self:start; white-space:nowrap; padding:4px 9px }
      [data-flow] .ext-tile[data-warn=true] { color:#885110; background:#fff1d9 }
      [data-flow] .flow-form { background:#f5f8fd; border-radius:12px; padding:16px; margin-bottom:16px; display:grid; gap:14px; grid-template-columns:minmax(0,1fr) }
      [data-flow] .flow-form .ext-info { margin:0; font-size:13px }
      [data-flow] .flow-fields { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr)); gap:12px 24px }
      [data-flow] .flow-list { border:1px solid var(--pangea-line); border-radius:10px; margin-top:8px; background:white; overflow:auto; max-height:236px; scrollbar-width:thin }
      [data-flow] .flow-list .ext-bar { padding:8px 12px; gap:6px; min-height:48px; flex-wrap:nowrap }
      [data-flow] .flow-list .ext-bar + .ext-bar { border-top:1px solid var(--pangea-hairline) }
      [data-flow] .flow-list label { flex:1; min-width:0; display:flex; align-items:center; gap:10px; cursor:pointer; overflow-wrap:anywhere }
      [data-flow] .flow-list input { width:16px; height:16px; margin:0; accent-color:var(--pangea-blue); flex:none }
      [data-flow] .flow-list small { display:block; font-size:12px; color:var(--pangea-muted) }
      [data-flow] .flow-list .ext-action { padding:3px 9px; font-size:12px; min-height:30px; white-space:nowrap }
      [data-flow] .flow-list .ext-info { padding:14px }
      [data-flow] .flow-list [data-ext-action=optional] { color:#0c55b5; background:#eaf2ff; border-color:#b7d5ff }
      [data-flow] .flow-form select { display:block; width:100%; margin-top:6px; background:white }
      [data-flow] .flow-form .ext-search { flex:1 1 235px; max-width:360px; font-size:13px }
      [data-flow] .ext-action[data-ext-action=save] { color:white; border-color:var(--pangea-blue); background:var(--pangea-blue) }
      [data-flow] .ext-action[data-ext-action=save]:enabled:hover { color:white; background:var(--pangea-blue-hover) }
      [data-flow] .ext-action[data-ext-action=save]:disabled { opacity:.6 }
      [data-flow] .ext-action[data-ext-action=edit] { color:var(--pangea-link); border-color:#c7ddf8; min-width:72px }
      [data-flow] .flow-link { padding:2px 0; font-size:13px; border:0; background:none; color:var(--pangea-link) }
      [data-flow] .flow-link:hover { text-decoration:underline }
      [data-native-extensions=bindings] .ext-box { box-shadow:none; margin:0; border:0; border-radius:0; border-top:1px solid var(--pangea-hairline); padding:14px 0 0 }
      [data-native-extensions=bindings] .ext-box h2 { font-size:15px }
      [data-native-extensions=bindings] .ext-box .ext-info { font-size:13px }
      @container bindings (max-width:700px) {
        [data-flow] .flow-summary { grid-template-columns:auto minmax(0,1fr) auto }
        [data-flow] .flow-summary p { grid-column:1/-1; grid-row:2 }
      }
      @container bindings (max-width:320px) {
        [data-flow] .flow-summary { grid-template-columns:minmax(0,1fr) auto }
        [data-flow] .flow-summary button { grid-column:2; grid-row:1/3 }
        [data-flow] .flow-summary p { grid-row:3 }
        [data-flow] .flow-form { padding:10px }
      }
    `
    const flowButton = (action, label, props) => h('button', {
      type:'button', className:'ext-action', 'data-ext-action':action, ...props
    }, props['aria-busy'] && wait(), label)
    const flowKeys = value => value.skill !== undefined ? (value.skill ? [value.skill] : []) : [...value.skills, ...(value.mcp || [])]
    const canUse = (entry, flow) => entry.key && (!mcpOnlyFlows.has(flow) || entry.kind === 'mcp') &&
      (flow === 'coverage-query' ? entry.coverage :
      flow === 'live-verification' ? entry.live : flow === 'assistant' ? entry.assistant : entry.eligible)
    function flowChoice(flow, view) {
      const saved = view.bindings[flow]
      // Previous versions could save Skills here. Keep those keys out of validation and MCP updates.
      if (saved) return mcpOnlyFlows.has(flow) ? {skills:[],mcp:saved.mcp,required:saved.required} : saved
      if (flow === 'coverage-query') return { skill:view.coverageDefault || '' }
      const keys = kind => view.entries.filter(e=>e.kind === kind && canUse(e, flow)).map(e=>e.key)
      const skills = keys('skill')
      if (flow === 'live-verification') return { skills }
      if (flow === 'assistant') return { skills, mcp:keys('mcp') }
      const required = view.entries.filter(e=>e.kind === 'mcp' && e.required && e.key).map(e=>e.key)
      return { skills, mcp:[...new Set([...keys('mcp'), ...required])], required }
    }
    function choiceSummary(flow, choice, label) {
      if (flow === 'coverage-query') return choice.skill ? label(choice.skill) : '未选择查询技能'
      const parts = mcpOnlyFlows.has(flow) ? [] : [choice.skills.length + ' 个 Skill']
      if (choice.mcp) {
        parts.push(choice.mcp.length + ' 个 MCP' + (choice.required?.length ? '（' + choice.required.length + ' 个必需）' : ''))
        if (choice.dts) parts.push('DTS · ' + label(choice.dts))
        if (choice.codehub) parts.push('CodeHub · ' + label(choice.codehub))
      } else parts.push('内置 liveverify 通道')
      return parts.join('　')
    }

    function FlowEditor({ flow, choice, custom, view, catalog, label, unavailable, pending, error, save, close }) {
      const [draft, setDraft] = useState(choice)
      const [search, setSearch] = useState('')
      const eligible = key => canUse(catalog.get(key) || {}, flow)
      const invalid = flowKeys(draft).some(key=>!eligible(key))
      const update = patch => setDraft({...draft, ...patch})
      const candidates = view.entries.filter(e=>canUse(e, flow))
      const servers = candidates.filter(e=>e.kind === 'mcp')
      const term = search.trim().toLowerCase()
      const matching = key => !term || [label(key), catalog.get(key)?.description].some(s=>s?.toLowerCase().includes(term))
      const toggle = (values, key) => values.includes(key) ? values.filter(k=>k!==key) : [...values, key]
      function select(group, keys) {
        const patch = { [group]:keys }
        if (group === 'mcp') {
          if (draft.required) patch.required = draft.required.filter(k=>keys.includes(k))
          for (const role of ['dts','codehub']) if (draft[role] && !keys.includes(draft[role])) patch[role] = ''
        }
        update(patch)
      }
      function list(group, kind, name) {
        const selected = draft[group]
        // Keep rows stationary while checking a long list. Missing saved entries
        // remain removable even when the provider no longer advertises them.
        const options = [...selected.filter(key=>!eligible(key)), ...candidates.filter(e=>e.kind === kind).map(e=>e.key)].filter(matching)
        return h('div', null,
          bar(h('span',null, name + ' · 已选 ' + selected.length),
            h('button',{type:'button',className:'flow-link',disabled:pending || !selected.length,
              'aria-label':'清空' + name,onClick:()=>select(group,[])}, '清空')),
          h('div', {className:'flow-list',role:'group','aria-label':name},
            !options.length && info(term ? '没有匹配项' : '暂无可用的 ' + name),
            options.map(key=>{
              const entry = catalog.get(key)
              const selectedNow = selected.includes(key)
              const mandatory = draft.required?.includes(key)
              const detail = !eligible(key) ? (entry?.reason || (entry?.state && states[entry.state]) || '已停用或移除') :
                kind === 'skill' ? entry.source || (entry.managed ? '工作台单文件' : '由提供方管理') : entry.toolCount != null ? entry.toolCount + ' 个工具' : ''
              return h('div', {key,className:'ext-bar','data-flow-item':entry?.name},
                h('label',{title:entry?.description},
                  h('input',{type:'checkbox',checked:selectedNow,disabled:pending,'aria-label':label(key),
                    onChange:()=>select(group,toggle(selected,key))}),
                  h('span',null, entry?.name || label(key), detail && h('small',{style:eligible(key) ? null : {color:'var(--pangea-warning)'}},detail))),
                kind === 'mcp' && draft.required && selectedNow && flowButton(mandatory?'optional':'require',mandatory?'必需':'可选',{
                  'aria-label':label(key)+(mandatory?'改为可选':'设为必需'),title:mandatory?'改为可选':'设为必需',disabled:pending,
                  onClick:()=>update({required:toggle(draft.required,key)}),
                }))
            })))
      }
      function roleSelect(role, name) {
        return h('label',null,name,h('select',{className:'ext-action','aria-label':name,value:draft[role] || '',disabled:pending,
          onChange:e=>{
            const key = e.target.value
            update({[role]:key,mcp:key && !draft.mcp.includes(key) ? [...draft.mcp,key] : draft.mcp})
          }},
          h('option',{value:''},'不指定'),
          draft[role] && !eligible(draft[role]) && h('option',{value:draft[role],disabled:true},label(draft[role])+' · 不可用'),
          servers.map(e=>h('option',{key:e.key,value:e.key},e.name))))
      }
      const actions = stack(
        flowButton('cancel','取消',{disabled:pending,onClick:close}),
        flowButton('save',pending?'处理中…':'保存绑定',{'aria-busy':pending,disabled:pending || invalid || !!unavailable,onClick:()=>save(draft)}))
      return h('div',{className:'flow-form'},
        flow === 'coverage-query' ? h('div',null,
          h('label',null,'查询 Skill',h('select',{className:'ext-action','aria-label':'查询 Skill',value:draft.skill,disabled:pending,
            onChange:e=>update({skill:e.target.value})},
            h('option',{value:''},'不使用平台查询'),
            draft.skill && invalid && h('option',{value:draft.skill,disabled:true},label(draft.skill)+' · 不可用'),
            candidates.map(e=>h('option',{key:e.key,value:e.key},label(e.key))))),
          info(candidates.length ? '仅列出带有 scripts/coverage_query.py 的已启用技能包。' :
            '暂无兼容技能。请在 Skills 中安装包含 SKILL.md 和 scripts/coverage_query.py 的目录包。'))
        : h('div',null,
          bar(info(flow === 'assistant' ? '控制助手自动调用的会话技能和 MCP。手动 / 命令仍可使用，SSH 在下方配置。' :
            draft.mcp ? '勾选对当前分析开放的工具。必需的 MCP 不可用时，该分析无法启动。' :
            '单条和批量核验将从已选技能中按用例匹配。设备由任务指定。'),
            h('input',{type:'search',className:'ext-search',value:search,'aria-label':'筛选工具',placeholder:'搜索名称、来源或说明',
              onChange:e=>setSearch(e.target.value)}))),
        flow !== 'coverage-query' && h('div',{className:'flow-fields'},
          !mcpOnlyFlows.has(flow) && list('skills','skill','Skills'), draft.mcp && list('mcp','mcp','MCP')),
        flow === 'risk-analysis' && h('div',{className:'flow-fields'},roleSelect('dts','DTS 读单'),roleSelect('codehub','CodeHub 读取 MR 差异')),
        invalid && !unavailable && h('p',{className:'ext-warn'},'原绑定中有不可用的工具，请重新启用或调整选择。'),
        error && h('p',{role:'alert',className:'ext-error'},error),
        bar(custom ? flowButton('reset','恢复默认',{disabled:pending,onClick:()=>save(null)}) :
          info(flow === 'coverage-query' ? '默认沿用原查询技能。' : '保存后只使用勾选的工具。'), actions))
    }

    function FlowBindings({ scope, service, visible = true }) {
      const [view,setView] = useState()
      const [editing,edit] = useState('')
      const [pending,setPending] = useState(false)
      const [error,setError] = useState('')
      const [notice,setNotice] = useState('')
      const requestId = useRef(0)
      const revision = useRef()
      const saving = useRef(false)
      const refresh = useCallback(async input=>{
        if (saving.current) return
        const id = ++requestId.current
        saving.current = !!input
        setPending(true)
        setError('')
        setNotice('')
        try {
          const response = await fetch(path+'?view=bindings', input ? {
            method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...input,revision:revision.current})
          } : {cache:'no-store'})
          const value = await response.json()
          if (id !== requestId.current) return
          if (!response.ok || !Array.isArray(value.entries) || !value.bindings || value.revision === undefined) {
            throw Error(value.error || '无法读取流程绑定，请刷新重试。')
          }
          revision.current = value.revision
          setView(value)
          if (input) {
            edit('')
            setNotice(input.action === 'select-ssh' ? '已更新 SSH 环境' :
              flows.find(([flow])=>flow===input.flow)[1] + (input.binding ? '已保存' : '已恢复默认'))
            window.dispatchEvent(new window.CustomEvent('pangea-bindings-changed',{detail:{source:'extensions'}}))
          }
        } catch (e) {
          if (id === requestId.current) setError(e.message || '保存失败，请刷新重试。')
        } finally {
          if (id === requestId.current) {
            saving.current = false
            setPending(false)
          }
        }
      },[])
      useEffect(()=>{
        if (!visible) return
        void refresh()
        const changed = event => { if (event.detail?.source !== 'extensions') void refresh() }
        window.addEventListener('pangea-bindings-changed',changed)
        return ()=>{
          window.removeEventListener('pangea-bindings-changed',changed)
          requestId.current++
          saving.current = false
        }
      },[visible, scope?.cwd, refresh])
      const catalog = new Map(view?.entries.filter(e=>e.key).map(e=>[e.key,e]))
      const label = key => {
        const item = catalog.get(key)
        return item ? [item.name,item.source].filter(Boolean).join(' · ') : view.labels?.[key] || '原绑定'
      }
      function row([flow, name]) {
        const custom = !!view.bindings[flow]
        const choice = flowChoice(flow,view)
        const unavailable = (!mcpOnlyFlows.has(flow) && view.unavailable?.skill) || (choice.mcp && view.unavailable?.mcp)
        const invalid = flowKeys(choice).some(key=>!canUse(catalog.get(key) || {},flow))
        const warn = unavailable || invalid || (!custom && flow==='coverage-query' && !choice.skill)
        const status = unavailable ? '待刷新' : invalid ? '需调整' : warn ? '未配置' :
          !custom ? '默认' : !flowKeys(choice).length ? '未使用' : '已指定'
        const open = editing === flow
        const change = () => { edit(open ? '' : flow); setError(''); setNotice('') }
        return h('article',{key:flow,'data-flow':flow},
          h('div',{className:'flow-summary'},
            h('strong',null,name), h('span',{className:'ext-tile','data-warn':!!warn,'data-enabled':custom && !warn},status),
            info(unavailable ? '工具列表暂时不可用' : choiceSummary(flow,choice,label)),
            flowButton('edit',open?'收起':'配置',{'aria-label':(open?'收起':'配置')+name,'aria-expanded':open,disabled:pending,onClick:change})),
          open && h(FlowEditor,{key:view.revision,flow,choice,custom,view,catalog,label,unavailable,pending,error,close:change,
            save:binding=>refresh({action:'bind-flow',flow,binding})}))
      }
      const manage = (page, name) => flowButton(page,name,{onClick:()=>service.openPage(scope,page),disabled:pending})
      return h('section',{'data-native-extensions':'bindings','aria-label':'工具与技能'},
        h('style',null,style+bindingStyle),
        bar(title('工具与技能','按流程设置默认工具。已有分析任务保留原选择。'),
          stack(manage('skills','管理 Skills'),manage('mcp','管理 MCP'),
            flowButton('refresh',pending?'更新中…':'刷新',{'aria-busy':pending && !!view && !editing,disabled:pending,onClick:()=>refresh()}))),
        !view && !error && h('p',{role:'status',className:'ext-info'}, wait(), '正在读取流程绑定…'),
        error && !editing && h('p',{role:'alert',className:'ext-error'},error),
        notice && h('p',{role:'status',className:'ext-status'},notice),
        Object.values(view?.unavailable || {}).map(message=>h('p',{role:'alert',className:'ext-error',key:message},message)),
        view && h('div',{style:{marginTop:16}},flows.map(row),
          view.ssh && h(SshPanel,{selection:view.ssh,refresh,pending,revision:view})))
    }

    // Product-owned artwork stays outside the native connector fields.
    function extensionArt(skills) {
      const path = (d, fill, stroke = 'none') => h('path',{d,fill,stroke})
      const trace = (d,stroke) => path(d,'none',stroke)
      const tile = (x,y,ink,light) => h('g',{transform:`translate(${x} ${y})`},
        path('M0 0 25 -14 50 0V6L25 20 0 6Z',ink),
        path('M25 14 50 0V6L25 20Z','#0d5acf'),
        path('M0 0 25 -14 50 0 25 14Z',light,'#fff'))
      const point = (cx,cy,r=2.5) => h('circle',{cx,cy,r,fill:'#fff',stroke:'#74b2ff'})
      return h('svg',{className:'ext-art',viewBox:'0 0 180 94',fill:'none',width:160,height:84,'aria-hidden':true,strokeWidth:1.4,strokeLinejoin:'round',strokeLinecap:'round'},
        h('path',{d:'M7 55H27L42 40H57M175 39H150L134 55H120M24 23H54L70 38M127 65H139L149 76H167',stroke:'#8abaff',opacity:.57}),
        point(7,55),point(175,39),point(24,23),point(167,76),
        h('ellipse',{cx:90,cy:67,rx:54,ry:12,fill:'#2d7ee9',opacity:.09}),
        skills ? h('g',null,
          tile(63,56,'#2688ff','#86c8ff'),
          h('g',{className:'ext-art-middle'},tile(63,46,'#4da9ff','#e2f5ff')),
          h('g',{className:'ext-art-front'},
            tile(63,36,'#7ebfff','#f9fdff'),
            path('M88 26Q89 33 100 35Q89 36 88 43Q86 36 76 35Q86 33 88 26','#207eff'),
            path('M121 10Q122 21 132 22Q122 24 121 34Q119 24 109 22Q119 21 121 10','#ffb451','#fff'),
            trace('M57 21v8m-4-4h8','#449cf7')))
        : h('g',null,
          h('path',{d:'M75 45H106',stroke:'#4ea3fe',strokeDasharray:'3 4'}),
          h('g',{className:'ext-art-left'},
            path('M38 38 56 28 78 40V57L60 67 38 55Z','#237cef'),
            path('M38 38 56 28 78 40 60 50Z','#f5fcff','#fff'),
            path('M60 50 78 40V57L60 67Z','#0a58c8'),
            h('path',{d:'M65 54l14 8m-6-13 14 8',stroke:'#a5d6ff',strokeWidth:4}),
            trace('M65 53l14 8m-6-13 14 8','#fafcff')),
          h('g',{className:'ext-art-right'},
            path('M102 37 120 27 143 40V57L125 67 102 54Z','#1797af'),
            path('M102 37 120 27 143 40 125 50Z','#eaffff','#fff'),
            path('M102 37 125 50V67L102 54Z','#43c9c1'),
            trace('M109 46v7m8-2.5v7','#fff'),
            trace('M127 39l-4 2-6-3 4-2','#22a59e'))))
    }
    function extensionGlyph(kind) {
      const paths = {
        refresh:'M20 10a8 8 0 1 0-2 7M20 4v6h-6',
        back:'M20 12H4m7-7-7 7 7 7',
        folder:'M3 18V6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18',
        zip:'M5 3h14v18H5ZM11 3v2m2 1v2m-2 1v2m2 1v2m-3 3h4',
        md:'M5 3h9l5 5v13H5ZM14 3v6h5M9 13h6m-6 4h4',
        clear:'m6 6 12 12M18 6 6 18',
      }
      return Object.hasOwn(paths,kind) && h('svg',{width:16,height:16,viewBox:'0 0 24 24',stroke:'currentColor',fill:'none',strokeWidth:1.75,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:paths[kind]}))
    }

    function Catalog({ kind, renderFactorySlot, centralized }) {
      const skills = kind === 'skill'
      const [view, setView] = useState({ entries: [] })
      const [pending, setPending] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [selection, setSelection] = useState(null)
      const [conflicts, setConflicts] = useState(null)
      const [removing, setRemoving] = useState(null)
      const [query, setQuery] = useState('')
      const [server, setServer] = useState({ kind: 'list' })
      const generation = useRef(0)
      const revision = useRef()
      const posting = useRef(false)
      const connectorList = useRef(null)
      const targets = useConnectorTargets(connectorList, !skills && server.kind === 'list' && view.revision !== undefined && !view.unavailable?.mcp)
      const refresh = useCallback(async input => {
        // Native connector events can arrive before the mutation response.
        // The response includes an authoritative post-change catalog.
        if (posting.current) return
        posting.current = !!input
        const job = ++generation.current
        setPending(true)
        setError('')
        if (input) setNotice('')
        try {
          if (typeof input === 'function') input = await input()
          if (generation.current !== job) return
          const response = await fetch(path + (skills ? '?view=skills' : '?view=mcp'), input ? {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...input, revision: revision.current })
          } : { cache: 'no-store' })
          const data = await response.json()
          if (generation.current !== job) return
          if (!response.ok && input?.action === 'install-package' && data.conflicts?.length) {
            setConflicts(data.conflicts)
            return
          }
          if (!response.ok || !Array.isArray(data.entries)) throw Error(data.error || '扩展服务暂时不可用。')
          revision.current = data.revision
          setView(data)
          if (input) {
            setRemoving(null)
            if (centralized) window.dispatchEvent(new window.CustomEvent('pangea-bindings-changed',{detail:{source:'catalog'}}))
          }
          if (['install','install-package','install-build','update'].includes(input?.action)) {
            setNotice(input.action === 'install-build' ? '技能已安装，请到「设置 → 流程绑定」配置「打桩自动构建」或「构建包获取」。' :
              input.id || input.replacements?.length ? '更新完成，旧版本已备份。' : '安装完成，可在下方查看技能。普通技能可以在「设置 → 流程绑定」选择 Agent 执行构建或取包。')
            setSelection(null)
            setQuery('')
            setConflicts(null)
          } else if (input?.action === 'delete-mcp') {
            setServer({kind:'list'})
            setNotice('已删除 MCP 服务配置。')
          } else if (input?.action === 'delete') setNotice('已从工作台移除技能。')
          else if (input?.action === 'restore-packages') setNotice('已恢复外部目录注册。')
        } catch (e) {
          if (generation.current === job) { setError(e.message); setConflicts(null); setRemoving(null) }
        } finally {
          if (input) posting.current = false
          if (generation.current === job) setPending(false)
        }
      }, [skills, centralized])
      useEffect(() => { void refresh(); return () => { generation.current++ } }, [refresh])
      const entries = view.entries.filter(e => e.kind === kind).sort((a, b) => Number(!!b.managed) - Number(!!a.managed))
      useEffect(() => {
        if (!skills && !pending && entries.some(row => row.state === 'connecting')) {
          const id = setTimeout(() => refresh(), 1500)
          return () => clearTimeout(id)
        }
      }, [view, skills, pending, refresh])
      const button = (action, label, onClick, disabled = false) => h('button', {
        type: 'button', 'data-ext-action': action, className: 'ext-action', disabled: pending || disabled, onClick
      }, pending && (action === 'refresh' || (action === 'install' && selection)) ? wait() : extensionGlyph(action), label)
      function choose(mode, label) {
        return h('label', {className:'ext-action ext-chooser','data-ext-action':mode}, extensionGlyph(mode), label,
          h('input', {type:'file', disabled:pending, 'aria-label':label,
            ...(mode === 'folder' ? {webkitdirectory:'',multiple:true} : {accept:mode === 'md' ? '.md' : '.zip'}),
            onChange:e=>{
              const files = Array.from(e.target.files || [])
              e.target.value = ''
              if (!files.length) return
              setConflicts(null)
              setNotice('')
              setError('')
              try { setSelection(chooseSkills(mode,files)) }
              catch (err) { setSelection(null); setError(err.message) }
            }}))
      }
      const install = id => selection && refresh(()=>installInput(selection,id,conflicts))
      function removeNative(name,connectorRevision) {
        const matches = entries.filter(row=>row.deletable && row.name===name)
        if (matches.length !== 1) return setError('服务配置已变化，请刷新后重试。')
        return refresh({action:'delete-mcp',id:matches[0].id,connectorRevision})
      }
      function removeAction(item) {
        if (!item.id || !(skills ? item.removable : item.deletable)) return null
        const message = item.unregisterOnly ? '仅取消注册，保留源文件。' :
          skills ? '保留备份。' : centralized ? '相关流程可能需要重新绑定。' : item.required ? '同时取消分析必需。' : ''
        const control = removing !== item.id ? button('delete','删除',()=>setRemoving(item.id)) :
          h('div',{className:'ext-confirm',role:'group','aria-label':'删除 ' + item.name},
            h('span',null,'删除「' + item.name + '」？' + message),
            button('cancel-delete','取消',()=>setRemoving(null)),
            button('confirm-delete','确认删除',()=>refresh({action:skills ? 'delete':'delete-mcp',id:item.id})))
        const target = !skills && targets.get(item.name)
        return target ? createPortal(control,target) : control
      }
      function packageInfo({scripts = [], dependencies = [], warnings = [], fileCount}) {
        return h('div', null,
          fileCount > 0 && h('details',{className:'ext-extra'},
            h('summary',null,fileCount + ' 个文件 · ' + scripts.length + ' 个脚本 · ' + dependencies.length + ' 份依赖清单'),
            scripts.length ? h('ul',null,scripts.map(file=>h('li',{key:file},file))) : info('未发现脚本文件。'),
            dependencies.length > 0 && info('依赖清单　' + dependencies.join('、') + '。安装技能不会自动安装依赖。')),
          warnings.map((warning,i)=>h('div',{key:i,className:'ext-warn'},warning)))
      }
      const row = item => {
        const { name, enabled, eligible, managed, state, description, id, toolCount, source, required, reason } = item
        const summary = managed || source ? description : builtins.get(name) ?? description
        const incomplete = enabled && item.missingScript
        const status = skills ? (incomplete ? '缺少脚本' : enabled ? '已启用' : '已停用') : (states[state] || state)
        const note = skills ? (enabled || source ? summary : '已停用，原文件仍保留。') :
          [toolCount !== undefined && toolCount + ' 个工具', !eligible && state === 'connected' && ('仅限工作台' + (reason ? ' · ' + reason : ''))].filter(Boolean).join(' · ')
        const canUpdate = skills && selection && !conflicts && item.updatable && !!item.package === (selection.mode !== 'md')
        return h('div', { key: id || kind + name, className:'ext-bar ext-item', 'data-ext-item': name },
          h('div', { className:'ext-copy' },
            stack(h('strong', null, name),
              h('span', { className:'ext-tile', 'data-enabled':!!enabled && !incomplete }, !skills && state === 'connecting' && wait('queued'), status),
              skills && h('span', { className:'ext-tile' }, source || (managed ? '工作台单文件' : '由提供方管理')),
              !centralized && required && h('span', { className:'ext-tile' }, '分析必需')),
            note && info(note),
            (item.package || !!item.warnings?.length) && packageInfo(item)),
          stack(canUpdate && button('update', item.package ? '更新整包' : '用所选文件更新', () => install(id)),
            !centralized && !skills && (eligible || required) && button(required ? 'optional' : 'require', required ? '改为可选' : '设为分析必需',
              () => refresh({ action:required ? 'optional' : 'require', id })),
            managed && button(enabled ? 'disable' : 'enable', enabled ? '停用' : '启用', () => refresh({ action: enabled ? 'disable' : 'enable', id })),
            removeAction(item)))
      }
      const needle = skills && query.trim().toLowerCase()
      const matching = needle ? entries.filter(({ name, description, source }) =>
        [name, source, description, builtins.get(name)].some(text => typeof text === 'string' && text.toLowerCase().includes(needle))) : entries
      const catalogRows = h('div', { className:'ext-rows' }, ...matching.map(row),
        needle && !matching.length && h('div',{className:'ext-no-results'},
          info('没有匹配的技能。'), button('clear','清除筛选',()=>setQuery(''))),
        skills && !entries.length && !needle && info('还没有安装技能。可在上方选择文件夹、ZIP 或 Markdown 文件。'))
      const servers = server.kind === 'list'
      const unavailable = h('p', { role:'status' }, wait('queued'), '正在连接 MCP 管理服务…')
      const failure = view.unavailable?.[kind]
      const ready = view.revision !== undefined && !failure
      const connector = !skills && ready && card(
        bar(servers && extensionArt(false),servers && title('服务器', '连接本地命令或远程服务，为会话添加工具。'),
          servers ? stack(
            renderFactorySlot('pangea.mcp.import', {}),
            renderFactorySlot('pangea.mcp.add', { setView:setServer })) : button('back', '返回服务器列表', () => setServer({ kind:'list' }))),
        h('section', { 'data-connectors':true, ref:connectorList }, renderFactorySlot('pangea.mcp.servers', { view:server, setView:setServer, onChanged:refresh, onRemove:removeNative }, { fallback:unavailable })))
      return h('section', { 'data-native-extensions':kind },
        h('style', null, style),
        bar(h('h1', null, skills ? 'Skills' : 'MCP'), button('refresh', pending ? '刷新中…' : '刷新', () => refresh())),
        error && h('p', { role:'alert', className:'ext-error' }, error),
        notice && !error && h('p',{ role:'status', className:'ext-status' },notice),
        failure && bar(h('p', { role:'alert', className:'ext-error' }, failure),
          button('retry', '重试', () => refresh())),
        !ready && !error && !failure && h('section', { className:'ext-box ext-pending', role:'status' },
          skills ? '正在读取已安装的技能…' : '正在读取 MCP 服务器…',
          wait('working','skeleton')),
        skills && ready ? card(
          extensionArt(true),
          title('安装技能', '选择文件夹或 ZIP 安装完整技能。选择上级目录可批量安装，单独选择 Markdown 只导入说明。'),
          h('div', { className:'ext-choose' },
            choose('folder','选择文件夹'), choose('zip','选择 ZIP'), choose('md','单文件技能'),
            !conflicts && button('install', pending && selection ? '处理中…' : '安装技能', () => install(), !selection)),
          selection && h('div', {className:'ext-choose'},
            h('strong',null,selection.label),
            selection.mode !== 'md' && !conflicts && view.locations?.build && button('install-build','安装为构建或取包技能',
              () => refresh(async () => ({...await installInput(selection), action:'install-build'}))),
            button('cancel','取消选择',()=>{setSelection(null);setConflicts(null);setError('')})),
          conflicts && h('div',{className:'ext-choose'},
            h('strong',null,'以下同名技能将备份后替换　' + conflicts.map(item=>item.name).join('、')),
            button('update','备份并更新',()=>install())),
          info('目录和 ZIP 每批最多 32 MiB、4096 个文件。单文件技能上限为 256 KB。')) : connector,
        skills && ready && h('details', { className:'ext-register' }, h('summary', null, '安装位置与外部目录'),
          info('完整技能包默认安装到个人目录。已有目录也可以直接放入下列位置，点击刷新注册。'),
          view.locations?.personal && info('个人目录 · ' + view.locations.personal),
          view.locations?.project && info('项目目录 · ' + view.locations.project + '/skills'),
          view.locations?.build && info('普通技能用「安装技能」，再到「设置 → 流程绑定」选择外部 Agent 执行。含 SKILL.md、pangea.json 和 scripts 的构建协议包请用「安装为构建或取包技能」。'),
          view.locations?.build && info('构建与取包技能目录 · ' + view.locations.build),
          view.canRestorePackages && button('restore-packages','恢复已移除的外部目录注册',()=>refresh({action:'restore-packages'}))),
        !centralized && !skills && servers && view.ssh && h(SshPanel,{selection:view.ssh,pending,refresh,revision:view}),
        skills && ready ? card(bar(
          title('已安装技能', '启用的单文件技能和已注册的目录包可供风险分析和真机核验按需使用。会话中输入 / 可调用单文件技能。'),
          h('div', { className:'ext-skill-filter' },
            h('span', { role:'status' },needle ? matching.length+' / '+entries.length+' 项' : '共 '+entries.length+' 项'),
            h('input', { type:'search', className:'ext-search', 'aria-label':'搜索技能', placeholder:'搜索技能名称或说明',
            value:query, onChange:event=>setQuery(event.target.value) }))), catalogRows) :
          servers && entries.length > 0 && card(title(centralized ? '服务状态' : '分析服务', centralized ? '可在设置中的「流程绑定」为各分析场景选择服务。' : '新分析自动使用已连接且支持转发的服务。默认可选，设为必需后，服务不可用会阻止分析启动。已有任务保留原选择。'), catalogRows))
    }
    exports.inject = ['slots', 'pangea']
    exports.apply = ctx => {
      ctx.effect(() => projectConnector(ctx,'connectors.custom',null,'pangea.mcp.servers'))
      ctx.effect(() => projectConnector(ctx,'connectors.actions','add-server','pangea.mcp.add'))
      ctx.effect(() => projectConnector(ctx,'connectors.actions','import-servers','pangea.mcp.import'))
      const centralized = typeof ctx.pangea.registerBindingPanel === 'function'
      if (centralized) ctx.effect(() => ctx.pangea.registerBindingPanel('extensions',FlowBindings))
      for (const [id, kind, title, order] of [['mcp','mcp','MCP',800], ['skills','skill','Skills',810]]) {
        ctx.effect(() => ctx.pangea.registerPage({ id, title, order, component: props => h(Catalog,{...props,kind,centralized}) }))
      }
    }
    return exports
  }
})
