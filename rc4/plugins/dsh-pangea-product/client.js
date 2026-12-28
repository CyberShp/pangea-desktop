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
      [data-native-extensions] { width:100%; max-width:1180px; box-sizing:border-box; margin:0 auto; padding:26px clamp(20px, 3.3vw, 45px) 36px; font:14px/1.55 var(--pangea-font); color:var(--pangea-ink); }
      [data-native-extensions] .ext-bar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:10px 16px }
      [data-native-extensions] .ext-stack { display:flex; align-items:center; gap:9px; flex-wrap:wrap }
      [data-native-extensions] h1 { font-size:23px; line-height:1.35; font-weight:650; letter-spacing:-.45px; margin:0 }
      [data-native-extensions] h2 { font-size:16px; font-weight:625; margin:0 }
      [data-native-extensions] .ext-info { margin:5px 0 0; font-size:13px; color:var(--pangea-muted); line-height:1.62; overflow-wrap:anywhere }
      [data-native-extensions] .ext-box { padding:20px; margin:18px 0 0; background:#fff; border:1px solid var(--pangea-hairline); box-shadow:var(--pangea-card-shadow); border-radius:14px; }
      [data-native-extensions] .ext-item { padding:16px 0; border-top:1px solid var(--pangea-hairline) }
      [data-native-extensions] .ext-item:last-child { padding-bottom:0 }
      [data-native-extensions] .ext-item strong { font-weight:600; overflow-wrap:anywhere }
      [data-native-extensions] .ext-copy { flex:1 1 320px; min-width:0 }
      [data-native-extensions] .ext-tile { padding:4px 8px; font-size:12px; border-radius:6px; background:var(--pangea-subtle); color:var(--pangea-muted) }
      [data-native-extensions] .ext-tile[data-enabled=true] { background:#e7f6f0; color:var(--pangea-success) }
      [data-native-extensions] .ext-error { color:var(--pangea-red); margin:12px 0 0; overflow-wrap:anywhere }
      [data-native-extensions] .ext-action, [data-native-extensions] input[type=file]::file-selector-button {
        border:1px solid var(--pangea-line); background:#fff; color:var(--pangea-ink); font:500 13px/20px var(--pangea-font); border-radius:8px; cursor:pointer; padding:6px 13px;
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
      [data-native-extensions] [data-custom-server-page] { width:100%; max-width:780px }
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
      const permissionRows = h('div', { style:{ marginTop:16 } }, ...entries.map(row))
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
        skills && ready ? card(
          title('安装技能', '选择 256 KB 以内的 SKILL.md。更新时请选择同名文件，旧版本会自动备份。'),
          h('div', { className:'ext-bar', style:{ marginTop:14 } },
            h('input', { key:file ? 'selected' : 'empty', type:'file', accept:'.md', 'aria-label':'单文件技能',
              disabled:pending, hidden:!!file, onChange:e => setFile(e.target.files?.[0] ?? null) }),
            file && stack(h('strong', null, file.name), button('cancel', '取消选择', () => setFile(null))),
            button('install', '安装技能', () => install(), !file))) : connector,
        skills && card(title('注册完整目录包', '将完整的「技能名/SKILL.md」和配套脚本放入以下任一目录，点击刷新即可注册。覆盖率查询需要在个人目录安装完整的 coverage-query 包。'),
          view.locations?.personal && info('个人目录 · ' + view.locations.personal),
          view.locations?.project && info('项目目录 · ' + view.locations.project + '/skills')),
        !skills && servers && view.ssh && h(SshPanel,{selection:view.ssh,pending,refresh,revision:view}),
        skills && ready ? card(title('已安装技能', '在会话里输入 / 调用工作台单文件技能。单文件和目录包可分别授权给外部分析或普通核验，核验只参考与目标相关的已授权资料。'), permissionRows) :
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
