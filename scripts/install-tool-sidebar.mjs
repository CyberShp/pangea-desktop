// DSH rc.5 couples both the right-column controller and its renderer to the
// conversation. Adapt the private install tree, never the running application.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Embedded into the client below. Keep the request ephemeral: visiting a
// different session, returning from chat or restarting must not show old tools.
export function bindToolSidebar(controller, views, panel, show) {
  let requested
  const selected = () => views.getSnapshot().find(view => view.selected)?.sessionId
  const sync = () => {
    const main = panel.getSnapshot().activePanelId
    const id = selected()
    if (main !== 'pangea' || id !== requested) requested = undefined
    show(main === null ? id : requested)
  }
  controller.showForPangea = id => {
    if (!id || panel.getSnapshot().activePanelId !== 'pangea' || selected() !== id) return false
    requested = id
    show(id)
    return true
  }
  const stopViews = views.subscribe(sync)
  const stopPanel = panel.subscribe(sync)
  sync()
  return () => {
    stopViews()
    stopPanel()
    delete controller.showForPangea
    show(undefined)
  }
}

export function adaptToolSidebar(source) {
  // The controller and the renderer must agree even during a session change.
  // Use the same observable for both, leaving DSH's tab stores untouched.
  const replace = (before, after) => {
    if (source.split(before).length !== 2) throw Error('Unexpected DSH right sidebar: ' + before.slice(0, 42))
    source = source.replace(before, () => after)
  }
  replace('const sync=()=>{const selected=views.source.getSnapshot().find(view=>view.selected);' +
    'show(layout.panelInfo.getSnapshot().activePanelId===null?selected?.sessionId:void 0)};' +
    'const unsubscribeViews=views.source.subscribe(sync);const unsubscribePanel=layout.panelInfo.subscribe(sync);' +
    'sync();return()=>{unsubscribeViews();unsubscribePanel();show(void 0)}',
    'return (' + bindToolSidebar.toString() + ')(controller,views.source,layout.panelInfo,show)')
  replace('hooks:{views:views.source},mountView:', 'hooks:{views:views.source,toolSession:controller.mounted},mountView:')
  replace('RightbarRoot({usePanelInfo,useViews,...props}){const visible=usePanelInfo(info=>info.activePanelId===null)',
    'RightbarRoot({useToolSession,useViews,...props}){const visible=useToolSession(id=>id!==undefined)')
  return source
}

export function installToolSidebar(host) {
  const file = join(host, 'node_modules/@deepseek-ai/dsh-client-ui-sidebar-right/lib/client.js')
  writeFileSync(file, adaptToolSidebar(readFileSync(file, 'utf8')))
}

if (import.meta.main) installToolSidebar(process.argv[2])
