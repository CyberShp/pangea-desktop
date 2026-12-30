import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Script } from 'node:vm'

// DSH rc.5 owns the data, controls and translated labels. Adapt the existing
// conditional children during staging. No second client or extra polling.
const jsx = '(0,react_jsx_runtime.jsx)'
const ui = '_deepseek_ai_dsh_client_ui_primitives_client.'
const mark = (mode='"working"',kind='inline') =>
  `${jsx}("pangea-wait",{mode:${mode},kind:"${kind}","aria-hidden":"true"})`
const pair = (text,mode) =>
  `(0,react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment,{children:[${mark(mode)},${text}]})`
const spinner = mark()
const lead = 'QueueDock_module_css_default.lead,"aria-hidden":true,children:'
const queueIcon = `${jsx}(${ui}IconQueueOutlineRegular,{})`
const trigger = `${jsx}(${ui}IconDataOutlineRegular,{className:ModelSelect_module_css_default.triggerIcon,size:16})`
const title = 'className:ModelsSection_module_css_default[`intro`],children:t(`intro`)})]});return'
const previous = '/* pangea-wait:rc5:2 */'
const version = '/* pangea-wait:rc5:3 */'
// Register the existing Markdown root only while the assistant is streaming.
// The ref stays stable across tokens and React releases it on stop or unmount.
const markdown = 'const AssistantMarkdown=(0,react.memo)(function AssistantMarkdown('
const proseRoot = 'className:AssistantMarkdown_module_css_default.root,"data-streaming":streaming||void 0,children:'
const proseRef = `function pangeaLiveProse(element){
  const win=element?.ownerDocument?.defaultView
  if(!win?.AbortController||!win.CustomEvent)return
  const controller=new win.AbortController()
  element.dispatchEvent(new win.CustomEvent("pangea:live-prose",{bubbles:true,detail:controller.signal}))
  return ()=>controller.abort()
}`
const live = 'streaming&&!interrupted&&groupPart!=="reasoning"'
// Hand off to the existing scroll owner when a turn starts. An explicit
// return to the latest message must keep working for the rest of that turn.
function bindReadingPreference(win,reading,viewport) {
  let manual=false
  const update=()=>{
    const next=win.document.documentElement.dataset.pangeaFollow==='manual'
    if (next && !manual && reading.followingTail && !reading.pending) {
      viewport.motion.cancelInput()
      reading.interruptFollow()
      reading.pauseFollowing()
    }
    manual=next
  }
  update()
  win.addEventListener('pangea:motion-change',update)
  return ()=>win.removeEventListener('pangea:motion-change',update)
}
const viewAnchor='const previousView=(0,react.useRef)(transcriptView);'
const readingEffect=`(0,react.useLayoutEffect)(()=>{
  if(isOpen&&running)return (${bindReadingPreference.toString()})(window,reading,viewport)
},[isOpen,running,reading,viewport]);`
const systemQuiet='typeof matchMedia===`function`&&matchMedia(`(prefers-reduced-motion: reduce)`).matches'
const systemFull='typeof matchMedia!==`function`||!matchMedia(`(prefers-reduced-motion: reduce)`).matches'
const quiet='globalThis.document?.documentElement?.dataset?.pangeaMotion==="quiet"'
const chatEdits = [
  [markdown,proseRef+markdown],
  [proseRoot,`ref:${live}?pangeaLiveProse:null,"data-pangea-live-prose":${live}||void 0,${proseRoot}`],
  [viewAnchor,readingEffect+viewAnchor],
  [systemQuiet,`(${quiet}||(${systemQuiet}))`,4],
  [systemFull,`(!(${quiet})&&(${systemFull}))`],
]
const byBundle = {
  'model-selection': [
    ['"aria-busy":busy,"data-selection-focus":','"aria-busy":state.status==="loading"||busy,"data-selection-focus":'],
    [trigger, `state.status==="loading"||busy?${mark('"thinking"')}:${trigger}`],
    ['children:t(`status.loading`)', `children:${pair('t(`status.loading`)','"thinking"')}`],
  ],
  conversation: [
    [lead+queueIcon,lead+mark('pendingQueue.length>0?"working":"queued"'),3],
  ],
  attachment: [
    [`${jsx}(\`span\`,{className:FileCard_module_css_default.spinner})`,spinner],
    [`${jsx}(${ui}IconLoadingOutlineRegular,{className:MessageImage_module_css_default.spinner})`,spinner],
  ],
  chat: [
    // Preserve closed group icons and durable retry and cancellation records.
    // The first response has no group yet. Holding and disconnected rows
    // retain their layout while both the clock and the motion are paused.
    [`${jsx}(RunningWhaleTail,{})`, `!holding&&!paused?${mark('"thinking"')}:null`],
    ['active:!holding,className:ChatView_module_css_default.runningText',
      'active:!holding&&!paused,className:ChatView_module_css_default.runningText'],
    ['ChatGroupSeat,{...seatProps,key:', 'ChatGroupSeat,{...seatProps,waitLive:running&&!disconnected,key:'],
    ['ChatGroupSeat({groupKey,useChatGroup,useGroupHeaderAction,...props})',
      'ChatGroupSeat({groupKey,useChatGroup,useGroupHeaderAction,waitLive,...props})'],
    ['ProcessGroupHeader,{groupKey,useChatGroup,','ProcessGroupHeader,{waitLive,groupKey,useChatGroup,'],
    ['ProcessGroupHeader({groupKey,useChatGroup,','ProcessGroupHeader({waitLive,groupKey,useChatGroup,'],
    ['children:PROCESS_ICONS[activity]',`children:data.closed||!waitLive?PROCESS_ICONS[activity]:${mark('activity==="thinking"?"thinking":activity==="questions"?"waiting":"working"')}`],
    ['icon:retryIcon(node,failed)',`icon:failed||!retrying?retryIcon(node,failed):${mark('inFlight?"working":"queued"')}`],
    ['icon:COMMAND_ICON,title,running',`icon:running?${spinner}:COMMAND_ICON,title,running`],
    ['children:t(`chat.loadingHistory`)',`children:${pair('t(`chat.loadingHistory`)')}`],
    ['ChatView_module_css_default.historyHidden,children:label},state)',
      `ChatView_module_css_default.historyHidden,children:state===current&&(state==="loading"||state==="processing")?${pair('label')}:label},state)`],
  ],
  tool: [
    ['icon,title,running,open,expandable,expandOnRowClick:true',`icon:running?${spinner}:icon,title,running,open,expandable,expandOnRowClick:true`],
    ['icon,title,running:state===`running`||state===`preparing`',
      `icon:state==="running"||state==="preparing"?${spinner}:icon,title,running:state==="running"||state==="preparing"`],
    ['icon:BASH_ICON,title:t(model.titleKey),running',`icon:running?${spinner}:BASH_ICON,title:t(model.titleKey),running`],
    [`icon:${jsx}(${ui}IconQuestionOutlineRegular,{}),title:t(\`ask.rowTitle\`)`,
      `icon:state==="running"?${mark('"waiting"')}:${jsx}(${ui}IconQuestionOutlineRegular,{}),title:t(\`ask.rowTitle\`)`],
  ],
  'settings-models': [
    [title,title.replace(']});return',`,${mark('"thinking"','model')},${mark('"working"','skeleton')}]});return`)],
    ['children:busy?t(`fetching`):t(`fetchModels`)',`children:busy?${pair('t(`fetching`)','"thinking"')}:t(\`fetchModels\`)`],
    ['children:props.busy?t(props.submitBusyLabelKey)',`children:props.busy?${pair('t(props.submitBusyLabelKey)')}`],
  ],
  'sidebar-files': [
    ['"data-files-row":`loading`,children:t(`loading`)',`"data-files-row":\`loading\`,children:${pair('t(`loading`)')}`,2],
    [`${jsx}(${ui}StateDot,{state:\`ongoing\`,size:12,className:FilesBody_module_css_default.searchSpinner})`,spinner],
  ],
  'sidebar-documentpreview': [
    [`${jsx}(${ui}StateDot,{state:\`ongoing\`,size:inline?14:28})`,
      `${jsx}("pangea-wait",{mode:"working",kind:inline?"inline":"model","aria-hidden":"true"})`],
  ],
  'sidebar-documentpreview:pdf': [
    ['PdfBody_module_css_default.placeholder,role:`status`,"aria-label":t(`rendering`)',
      'PdfBody_module_css_default.placeholder,role:`status`,"aria-label":t(`rendering`),children:'+spinner],
  ],
  'sidebar-terminal': [
    ['TerminalGuide_module_css_default.icon,"aria-hidden":`true`,children:',
      `TerminalGuide_module_css_default.icon,"aria-hidden":\`true\`,children:open&&state.phase==="loading"?${spinner}:`],
  ],
  'sidebar-terminal:terminal': [
    ['terminal_module_css_default.status,role:`status`,children:[status,',
      `terminal_module_css_default.status,role:\`status\`,children:[["idle","loading","creating","connecting"].includes(state.phase)&&${spinner},status,`],
  ],
  'sidebar-browser': [
    ['Browser_module_css_default.start,children:t(target===void 0?`start`:`loading`)',
      `Browser_module_css_default.start,children:target===void 0?t("start"):${pair('t("loading")')}`],
  ],
}

const waitBundles = Object.keys(byBundle)
function adaptWaitFeedback(name,source) {
  if (source.startsWith(version)) return source
  const upgraded = source.startsWith(previous)
  if (upgraded) source=source.slice(previous.length)
  const edits = upgraded ? [] : byBundle[name]
  for (const [before,after,count=1] of name==='chat' ? [...edits,...chatEdits] : edits) {
    const found = source.split(before).length-1
    if (found !== count) throw new Error(`Review ${name} wait marker: ${before.slice(0,64)} (${found}/${count})`)
    source=source.replaceAll(before,()=>after)
  }
  new Script(source,{filename:`${name}/client.js`})
  return version+source
}
function installWaitFeedback(host) {
  const files=waitBundles.map(key=>{
    const [pkg,chunk]=key.split(':')
    const file=join(host,'node_modules','@deepseek-ai',`dsh-client-ui-${pkg}`,'lib',chunk?`client.${chunk}.js`:'client.js')
    const source=readFileSync(file,'utf8')
    return {file,source,adapted:adaptWaitFeedback(key,source)}
  })
  for(const {file,source,adapted} of files)if(source!==adapted)writeFileSync(file,adapted)
}
export {waitBundles,adaptWaitFeedback,installWaitFeedback}
if(import.meta.main)installWaitFeedback(process.argv[2])
