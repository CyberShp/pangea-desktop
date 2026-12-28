// Project the existing Connectors components into the workbench. Configuration,
// credentials, command consent, probes and storage remain owned by the Host.
window.__ModuleLoader__.load({
  id: 'dsh-pangea-product',
  factory: require => {
    const { createElement: h, useState, useEffect, useRef, useCallback } = require('react')
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const path = '/api/pangea-product/native-extensions'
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
          const { t, onChanged, ...rest } = props
          const revision = props.useCustomServers(s => s.revision)
          useEffect(() => { if (revision) onChanged?.() }, [revision, onChanged])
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
      [data-native-extensions] [data-ssh-scope][aria-pressed=true] { color:var(--pangea-link); background:var(--pangea-blue-soft); border-color:#aaceff }
      [data-native-extensions] .ext-action:is(select) { background:#f7faff; padding:8px 12px; min-height:42px }
      [data-native-extensions] .ext-action[data-ext-action=back] { color:var(--pangea-link); border-color:transparent; padding-left:0 }
      [data-native-extensions] [data-custom-server-page] input { font-size:14px }
      [data-native-extensions] .ext-action:focus-visible { outline:2px solid var(--pangea-blue); outline-offset:2px }
    `
    const bar = (...children) => h('div', { className: 'ext-bar' }, ...children)
    const stack = (...children) => h('div', { className: 'ext-stack' }, ...children)
    const info = text => h('p', { className: 'ext-info' }, text)
    const card = (...children) => h('section', { className: 'ext-box' }, ...children)
    const title = (label, note) => h('div', { className: 'ext-copy' }, h('h2', null, label), note && info(note))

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
          results.push(roles[kind]+(connected ? '已连接' : '连接失败，请检查设备管理中的连接'))
        }
        if (!request.signal.aborted) { setResult(results.join(' · '));setTesting(false) }
        if (probe.current === request) probe.current = null
      }
      const disabled = pending || testing
      const toggle = (scope,label) => h('button',{
        type:'button',className:'ext-action','data-ssh-scope':scope,'aria-pressed':!!selected && selection[scope],
        disabled:disabled || !selected,
        onClick:()=>refresh({action:selection[scope] ? 'revoke-ssh':'grant-ssh',scope,...target}),
      },(selected && selection[scope] ? '撤销' : '授权给')+label)
      const note = choices === null ? '正在读取已保存的连接…' : choices === false ? '无法读取设备列表，请刷新重试。' :
        selection.environmentId && !selected ? '原连接已变化，请重新选择并授权。' :
        !list.length ? '请先在设备管理中保存连接。' : '分析和讨论分别授权。更换设备或角色后需重新授权。'
      return h('article',{'aria-label':'SSH MCP',className:'ext-box'},
        bar(title('SSH MCP',note),stack(toggle('analysis','分析'),toggle('assistant','讨论助手'))),
        h('div',{className:'ext-bar',style:{marginTop:14}},
          h('select',{'aria-label':'SSH 环境',className:'ext-action',style:{flex:'1 1 240px',minWidth:0,maxWidth:'100%'},
            value:selected?.id || '',disabled:disabled || !list.length,
            onChange:event=>{
              const row = list.find(item=>item.id===event.target.value)
              refresh({action:'select-ssh',environmentId:row?.id || '',environmentUpdatedAt:row?.updatedAt || ''})
            }},h('option',{value:''},'不使用 SSH'),...list.map(row=>h('option',{key:row.id,value:row.id},
              row.name+' · '+row.targets.map(kind=>roles[kind]).join('、')))),
          h('button',{type:'button',className:'ext-action',disabled:disabled || !selected,onClick:test},testing?'测试中…':'测试 SSH 连接')),
        result && h('p',{role:'status',className:'ext-info'},result))
    }

    function Catalog({ kind, renderFactorySlot }) {
      const skills = kind === 'skill'
      const [view, setView] = useState({ entries: [] })
      const [pending, setPending] = useState(false)
      const [error, setError] = useState('')
      const [file, setFile] = useState(null)
      const [query, setQuery] = useState('')
      const [server, setServer] = useState({ kind: 'list' })
      const generation = useRef(0)
      const revision = useRef()
      const refresh = useCallback(async input => {
        const job = ++generation.current
        setPending(true)
        setError('')
        try {
          const response = await fetch(path + (skills ? '?view=skills' : '?view=mcp'), input ? {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...input, revision: revision.current })
          } : { cache: 'no-store' })
          const data = await response.json()
          if (!response.ok || !Array.isArray(data.entries)) throw Error(data.error || '扩展服务暂时不可用。')
          if (generation.current !== job) return
          revision.current = data.revision
          setView(data)
          if (input?.action === 'install' || input?.action === 'update') setFile(null)
        } catch (e) { if (generation.current === job) setError(e.message) }
        finally { if (generation.current === job) setPending(false) }
      }, [skills])
      useEffect(() => { void refresh(); return () => { generation.current++ } }, [refresh])
      const entries = view.entries.filter(e => e.kind === kind).sort((a, b) => Number(!!b.managed) - Number(!!a.managed))
      useEffect(() => {
        if (!skills && entries.some(row => row.state === 'connecting')) {
          const id = setTimeout(() => refresh(), 1500)
          return () => clearTimeout(id)
        }
      }, [view, skills, refresh])
      const button = (action, label, onClick, disabled = false) => h('button', {
        type: 'button', 'data-ext-action': action, className: 'ext-action', disabled: pending || disabled, onClick
      }, label)
      const install = async id => {
        if (!file || file.size > 262144) { setError('请选择 256 KB 以内的单文件技能。'); return }
        try { await refresh({ action: id ? 'update' : 'install', id, text: await file.text() }) }
        catch { setError('无法读取技能文件。') }
      }
      const row = ({ name, enabled, authorized, eligible, managed, state, description, id, toolCount, source, verification, required, reason }) => {
        const summary = managed || source ? description : builtins.get(name) ?? description
        const status = skills ? (enabled ? '已启用' : '已停用') : (states[state] || state)
        const note = skills ? (enabled || source ? summary : '已停用，原文件仍保留。') :
          [toolCount !== undefined && toolCount + ' 个工具', !eligible && state === 'connected' && ('仅限工作台' + (reason ? ' · ' + reason : ''))].filter(Boolean).join(' · ')
        const grant = authorized ? 'revoke' : 'grant'
        return h('div', { key: id || kind + name, className:'ext-bar ext-item', 'data-ext-item': name },
          h('div', { className:'ext-copy' },
            stack(h('strong', null, name),
              h('span', { className:'ext-tile', 'data-enabled':!!enabled }, authorized ? '分析已授权' : status),
              skills && h('span', { className:'ext-tile' }, source || (managed ? '工作台单文件' : '由提供方管理')),
              verification && h('span', { className:'ext-tile' }, '核验已授权'),
              required && h('span', { className:'ext-tile' }, '分析必需')),
            note && info(note)),
          stack(managed && enabled && file && button('update', '用所选文件更新', () => install(id)),
            eligible && button(grant, authorized ? '撤销分析授权' : '授权给分析', () => refresh({ action: grant, id })),
            verification !== undefined && button(verification ? 'deny-live' : 'allow-live', verification ? '撤销核验授权' : '授权给核验',
              () => refresh({ action:verification ? 'deny-live' : 'allow-live', id })),
            !skills && (authorized || required) && button(required ? 'optional' : 'require', required ? '改为可选' : '设为分析必需',
              () => refresh({ action:required ? 'optional' : 'require', id })),
            managed && button(enabled ? 'disable' : 'enable', enabled ? '停用' : '启用', () => refresh({ action: enabled ? 'disable' : 'enable', id }))))
      }
      const needle = skills && query.trim().toLowerCase()
      const matching = needle ? entries.filter(({ name, description, source }) =>
        [name, source, description, builtins.get(name)].some(text => typeof text === 'string' && text.toLowerCase().includes(needle))) : entries
      const permissionRows = h('div', { style:{ marginTop:16 } }, ...matching.map(row),
        needle && !matching.length && info('没有匹配的技能，请换个关键词。'))
      const servers = server.kind === 'list'
      const unavailable = h('p', { role:'status' }, '正在连接 MCP 管理服务…')
      const failure = view.unavailable?.[kind]
      const ready = view.revision !== undefined && !failure
      const connector = !skills && ready && card(
        bar(servers && title('服务器', '连接本地命令或远程服务，为会话添加工具。'),
          servers ? stack(
            renderFactorySlot('pangea.mcp.import', {}),
            renderFactorySlot('pangea.mcp.add', { setView:setServer })) : button('back', '返回服务器列表', () => setServer({ kind:'list' }))),
        h('section', { 'data-connectors':true }, renderFactorySlot('pangea.mcp.servers', { view:server, setView:setServer, onChanged:refresh }, { fallback:unavailable })))
      return h('section', { 'data-native-extensions':kind },
        h('style', null, style),
        bar(h('h1', null, skills ? 'Skills' : 'MCP'), button('refresh', pending ? '刷新中…' : '刷新', () => refresh())),
        error && h('p', { role:'alert', className:'ext-error' }, error),
        failure && bar(h('p', { role:'alert', className:'ext-error' }, failure),
          button('retry', '重试', () => refresh())),
        !ready && !error && !failure && h('section', { className:'ext-box ext-pending', role:'status' },
          skills ? '正在读取已安装的技能…' : '正在读取 MCP 服务器…',
          h('i', { 'aria-hidden':true }), h('i', { 'aria-hidden':true })),
        skills && ready ? card(
          title('安装技能', '选择 256 KB 以内的 SKILL.md。更新时请选择同名文件，旧版本会自动备份。'),
          h('div', { className:'ext-bar', style:{ marginTop:14 } },
            h('input', { key:file ? 'selected' : 'empty', type:'file', accept:'.md', 'aria-label':'单文件技能',
              disabled:pending, hidden:!!file, onChange:e => setFile(e.target.files?.[0] ?? null) }),
            file && stack(h('strong', null, file.name), button('cancel', '取消选择', () => setFile(null))),
            button('install', '安装技能', () => install(), !file))) : connector,
        skills && ready && h('details', { className:'ext-register' }, h('summary', null, '注册完整目录包'),
          info('将完整的「技能名/SKILL.md」和配套脚本放入以下任一目录，点击刷新即可注册。覆盖率查询需要在个人目录安装完整的 coverage-query 包。'),
          view.locations?.personal && info('个人目录 · ' + view.locations.personal),
          view.locations?.project && info('项目目录 · ' + view.locations.project + '/skills'),
          view.locations?.build && info('自动化构建只接受下方目录内的可信技能包。请将包含 SKILL.md、pangea.json 和 scripts 的完整目录放入此处，刷新后在构建设置中绑定。'),
          view.locations?.build && info('构建技能目录 · ' + view.locations.build)),
        !skills && servers && view.ssh && h(SshPanel,{selection:view.ssh,pending,refresh,revision:view}),
        skills && ready ? card(bar(
          title('已安装技能', '在会话中输入 / 调用单文件技能。可分别为外部分析和真机核验授权。'),
          h('input', { type:'search', className:'ext-search', 'aria-label':'搜索技能', placeholder:'搜索技能名称或说明',
            value:query, onChange:event=>setQuery(event.target.value) })), permissionRows) :
          servers && entries.length > 0 && card(title('外部分析权限', '授权默认用于新分析，可选服务不可用时会提示缺少的证据。设为必需后，缺少该服务将阻止分析启动。已有任务保留原选择。'), permissionRows))
    }
    exports.inject = ['slots', 'pangea']
    exports.apply = ctx => {
      ctx.effect(() => projectConnector(ctx,'connectors.custom',null,'pangea.mcp.servers'))
      ctx.effect(() => projectConnector(ctx,'connectors.actions','add-server','pangea.mcp.add'))
      ctx.effect(() => projectConnector(ctx,'connectors.actions','import-servers','pangea.mcp.import'))
      for (const [id, kind, title, order] of [['mcp','mcp','MCP',800], ['skills','skill','Skills',810]]) {
        ctx.effect(() => ctx.pangea.registerPage({ id, title, order, component: props => h(Catalog,{...props,kind}) }))
      }
    }
    return exports
  }
})
