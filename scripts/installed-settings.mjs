// Adapt only the generated client of the pinned plugin. Its source repository
// and its standalone web client keep their own update contract.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function installSettings(plugin, version) {
  const file = join(plugin, 'lib/client.js')
  let client = readFileSync(file, 'utf8')
  if (createHash('sha256').update(client).digest('hex') !==
      '23eb2bfe87baa63c47e1304194a4cdad49e77f12b1c4df1a09e8f392904bfaaa') {
    throw Error('Review Desktop settings against the new dsh-pangea client before packaging.')
  }
  function replace(start,end,body='') {
    const first = client.indexOf(start)
    const last = client.indexOf(end,first+start.length)
    if (first < 0 || last < 0) throw Error('Missing settings boundary: '+start)
    client = client.slice(0,first)+body+client.slice(last)
  }
  replace('    function updateStatusCopy(', '    const settingsIcons = ')
  replace('      const bridge = globalThis.dshDesktop','      const openModels = ',`
      const [section, setSection] = React.useState('general')
      const installed = globalThis.__PANGEA_SETUP__
      const current = ${JSON.stringify(version)}
`)
  replace('      const checkOnline = ', '      const node = (tag, className,')
  replace('      const updateAction = ', '      const card = (title, description,',`
      const updatePanel = () => h(React.Fragment, null,
        node('div', 'settings-section-head', node('div','',h('h2', null, '版本与升级'))),
        node('div', 'settings-main-cols',
          h('section', {className:'panel settings-update-card','data-pangea-update-state':'installed'},
            node('div', 'settings-version-hero', h(ProductMark), node('div', '', h('h3', null, 'PANGEA Desktop'),
              h('p',null, '当前版本 ',h('strong',null,current), ' · Windows x64'))),
            h('h3',{className:'settings-update-title'},'内网更新'),
            h('p',{className:'settings-update-description'},installed
              ? '首次检查时，请选择共享目录中的 release.json。下载和安装前都会请你确认。'
              : '请在 Windows 安装版中检查更新。'),
            installed && node('div','settings-update-actions',
              button('检查更新',()=>installed.check(),true,'PackageCheck'),
              button('选择更新源',()=>installed.choose(),false,'FolderOpen'))),
          node('aside','panel settings-help',
            h('h2',{className:'panel-title'},'离线安装'),
            h('p',null,'等待任务完成，退出工作台，再双击新版 Setup.exe。'),
            node('div','divider'),h('h3',null,'工作区会保留'),
            h('p',null,'升级和重新安装都会继续使用现有任务、报告和个人技能。'))))
`)
  replace('      const versionCard = ', "      return node('section', 'pangea-ui pangea-settings-workspace',",`
      const versionCard = card('版本与升级', 'PANGEA Desktop '+current, 'PackageCheck', badge('Windows x64'),
        null,'使用内网共享目录或离线安装程序升级。', button('管理版本',()=>setSection('update')))
      const help = node('aside','panel settings-help',h('h2',{className:'panel-title'},'设置作用范围'),
        h('p',null,'分析使用外部 Agent，在新建分析中选择并检查就绪状态。讨论助手使用这里配置的内部模型。两类配置分别生效。'))
`)
  writeFileSync(file,client)
}
