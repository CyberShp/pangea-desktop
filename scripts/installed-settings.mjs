// Adapt only the generated client of the pinned plugin. Its source repository
// and its standalone web client keep their own update contract.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Embedded into the installed client below. Keep session identity for navigation,
// but never pass the external chat directory or its workspace ID to a PANGEA job.
export function installedBusinessScope(scope, workspaces, root) {
  if (!scope?.cwd || !root || scope.cwd === root) return scope
  const key = value => /^[a-z]:[\\/]/i.test(value) ? value.replaceAll('\\', '/').toLowerCase() : value
  const workspace = workspaces.items.find(item => key(item.path) === key(root))
  return { ...scope, cwd:root, workspaceId:workspace?.workspaceId }
}

export function installSettings(plugin, version, versions = {}) {
  const components = [['工作台', versions.dshPangea], ['分析', versions.pangeaAgent], ['核验', versions.pangeaVerify]]
    .map(([name, hash]) => name + ' ' + (/^[0-9a-f]{40}$/.test(hash || '') ? hash.slice(0,12) : '未知')).join(' · ')
  const file = join(plugin, 'lib/client.js')
  let client = readFileSync(file, 'utf8')
  // Keep the pinned client and the reviewed build-form CSS revision compatible.
  const reviewed = [
    // Global appearance, live prose, task inbox and keyboard navigation.
    '19b1d4d617a30e3bb2128aefe38d0ec150e2e2811f34799a636144fc8f72e071',
    // State-driven feedback and the local style control.
    '347732f30bcf03c4aa8c7fc1d887783293af031eb85628f40a043bd91d811f11',
    // Open session tools alongside the active PANGEA page.
    'fe7f4042f4d43c462dd18939ec5e743c7f414d02feb60292edf93a458ee46986',
    // Workbench navigation, motion and business panel presentation.
    '99b759bd456c7394220e6390e798265d230795a3e43d8f07daef5b6a424bb427',
    '6d452d7af85b437dfd0b6b907136562c28e1986b041c33664acb7cc109501957',
    'adb99f3cc4464f95239e6aa0befbb4354930d80430a432e84e651976f81cce0d',
  ]
  if (!reviewed.includes(createHash('sha256').update(client).digest('hex'))) {
    throw Error('Review Desktop settings against the new dsh-pangea client before packaging.')
  }
  function replace(start,end,body='') {
    const first = client.indexOf(start)
    const last = client.indexOf(end,first+start.length)
    if (first < 0 || last < 0) throw Error('Missing settings boundary: '+start)
    client = client.slice(0,first)+body+client.slice(last)
  }
  // The desktop sidebar already has a home button (the PANGEA mark) and
  // a project switcher in the header. Keep history reachable in that switcher.
  replace("      group('工作空间',", "      group('测试与分析',")
  // The header, chat, native file tools, session history and draft selection
  // follow the user's project. Only business views use the app's managed root.
  replace('    function PageStack({ page, service, scope, ', 'renderFactorySlot, useRemoteAccess }) {',
    '    ' + installedBusinessScope.toString() + '\n    function PageStack({ page, service, scope, business, ')
  replace('          h(item.component, { visible, scope, ', 'service, renderFactorySlot, useRemoteAccess }))',
    '          h(item.component, { visible, scope:managementPages.has(item.id) ? scope : business, ')
  replace('      const page = service.activePage(scope)', '      if (!page) {', `
      const business = React.useMemo(() => installedBusinessScope(scope, workspaces, globalThis.__PANGEA_WORKBENCH__?.root), [scope, workspaces])
      const page = service.activePage(scope)
`)
  replace('        h(PageStack, { page, scope:binding, ', 'service, renderFactorySlot, useRemoteAccess }))',
    '        h(PageStack, { page, scope:binding, business:business ?? binding, ')
  replace('      const productStateKey = scope.cwd', '      const initialProductState = ',
    '      const productStateKey = globalThis.__PANGEA_WORKBENCH__?.root || scope.cwd\n')
  replace('        && (!scope?.cwd || cachedAssistantContext.workspaceKey === scope.cwd)', '        ? cachedAssistantContext : null',
    '        && (!productStateKey || cachedAssistantContext.workspaceKey === productStateKey)\n')
  // Keep the live import status, without the retired sidebar path preceding it.
  replace('        [data-pangea-product-content] { height: 100%; }', '        [data-pangea-native-models]', `
        [data-pangea-product-content] { height: 100%; }
        /* The installed shell removes the separate workbench link. Keep the
           home mark and the expand toggle reachable on the 56px rail. */
        [data-pangea-product-nav][data-pangea-nav-collapsed=true] [data-pangea-nav-brand] {
          flex-direction:column; height:auto; gap:4px; padding:8px 0 4px;
        }
        [data-pangea-product-nav][data-pangea-nav-collapsed=true] [data-pangea-nav-brand] button:first-child {
          display:flex; width:34px; height:34px; justify-content:center;
        }
`)
  replace('function NativeSpaces({ ctx, scope, view, ', 'useRemoteAccess }) {',
    'function NativeSpaces({ ctx, scope, view, service, ')
  replace("      h('div', { className: 'pg-space-toolbar' },", "        !managing && h('div', { className: 'pg-space-tabs'", `      h('div', { className: 'pg-space-toolbar' },
        managing && h(SpaceAction, {
          action: 'history', label: '历史会话', icon: 'chat', variant: 'accent', disabled: pending,
          onClick: () => service.openPage(scope, 'sessions'),
        }),
`)
  replace('    function updateStatusCopy(', '    const settingsIcons = ')
  // Keep binding state and navigation common to standalone and installed
  // clients. Settings now also uses the managed workspace for build bindings.
  replace('      const bridge = globalThis.dshDesktop','      const [selectedSection, selectSection] = ',`
      const installed = globalThis.__PANGEA_SETUP__
      const [showSources, setShowSources] = React.useState(false)
      const [address, setAddress] = React.useState('')
      const current = ${JSON.stringify(version)}
`)
  replace('      React.useEffect(() => {\n        if (!updateAvailable)', '      const openModels = ')
  replace('      const checkOnline = ', '      const node = (tag, className,')
  replace('      const updateAction = ', '      const card = (title, description,',`
      const updatePanel = () => h(React.Fragment, null,
        node('div', 'settings-section-head', node('div','',h('h2', null, '版本与升级'))),
        node('div', 'settings-main-cols',
          h('section', {className:'panel settings-update-card','data-pangea-update-state':'installed'},
            node('div', 'settings-version-hero', h(ProductMark), node('div', '', h('h3', null, 'PANGEA Desktop'),
              h('p',null, '当前版本 ',h('strong',null,current), installed ? ' · Windows x64' : ' · 本地运行'))),
            h('h3',{className:'settings-update-title'},'内网更新'),
            h('p',{className:'settings-update-description'},installed
              ? '启动后自动检查新版本。默认通过内网 HTTPS 下载，支持断点续传。下载和重启前都会请你确认。'
              : '请在 Windows 安装版中检查更新。'),
            installed && node('div','settings-update-actions',
              button('检查更新',()=>installed.check(),true,'PackageCheck'),
              button('选择更新源',()=>setShowSources(value=>!value),false,'FolderOpen')),
            installed && showSources && h('div',{className:'settings-update-description'},
              h('label',null,'自定义 HTTPS 索引地址',
                h('input',{type:'url',maxLength:2048,autoComplete:'off',spellCheck:false,value:address,
                  style:{display:'block',width:'100%',margin:'8px 0',padding:'8px',boxSizing:'border-box'},
                  placeholder:'https://…/stable/installed-latest.json',onChange:e=>setAddress(e.target.value)})),
              address && !/^https:\\/\\//i.test(address.trim()) && h('p',{role:'alert'},'请输入以 https:// 开头的地址。'),
              node('div','settings-update-actions',
                /^https:\\/\\//i.test(address.trim()) && button('验证并保存',()=>installed.configure(address.trim()),true,'PackageCheck'),
                button('恢复默认内网源',()=>installed.restore()),
                button('选择共享目录清单',()=>installed.choose(),false,'FolderOpen')))),
          node('aside','panel settings-help',
            h('h2',{className:'panel-title'},'离线更新'),
            h('p',null,'选择正式版 Setup.exe，校验通过后确认安装。导入不会更改在线更新源。'),
            installed && button('导入更新包',()=>installed.importSetup(),false,'Upload'),
            h('p',null,'也可以在任务结束后退出工作台，双击安装包升级或修复。'),
            node('div','divider'),h('h3',null,'工作区会保留'),
            h('p',null,'升级沿用原程序和数据目录，保留任务、报告和个人技能。'),
            installed?.legacyImport && button('导入旧版数据',()=>installed.legacyImport(),false,'FolderOpen'),
            h('h3',null,'当前组件'),
            h('p',{style:{overflowWrap:'anywhere'},'data-pangea-component-versions':true},${JSON.stringify(components)}))))
`)
  replace('      const versionCard = ', "      return node('section', 'pangea-ui pangea-settings-workspace',",`
      const versionCard = card('版本与升级', 'PANGEA Desktop '+current, 'PackageCheck', badge(installed ? 'Windows x64' : '本地运行'),
        null, installed ? '通过内网检查更新或导入本地安装包。' : '查看当前组件与安装版升级说明。', button('管理版本',()=>setSection('update')))
      const help = node('aside','panel settings-help',h('h2',{className:'panel-title'},'设置作用范围'),
        h('p',null,'分析执行器和讨论助手各自使用独立的模型配置。更换讨论模型不会影响分析任务。'),
        typeof WaitStylePicker === 'function' ? h(WaitStylePicker) : null)
`)
  writeFileSync(file,client)
}
