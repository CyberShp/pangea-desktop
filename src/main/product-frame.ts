// Run in the renderer. The navigation slot mounts before DSH has selected a
// session. A panel with no scope can also briefly render the project picker.
export const productFrameScript = `(async () => {
  function inspect() {
    const visible = selector => [...document.querySelectorAll(selector)].filter(node =>
      node.offsetWidth && node.offsetHeight && !node.closest('[inert],[hidden]') &&
      node.checkVisibility({visibilityProperty:true, opacityProperty:true}))
    if (!visible('[data-pangea-product-nav], [data-pangea-leading]').length) return
    if (visible('[data-pangea-page="workbench"] [data-pangea-product-content] [data-workflow]').length) {
      return {workbench:true}
    }
    const chats = visible('[data-conversation-content][data-conversation-region="chat"][data-conversation-session]')
    if (chats.length === 1 && !visible('[data-pangea-page]').length &&
        visible('textarea,[contenteditable="true"]').length) {
      return {sessionId:chats[0].dataset.conversationSession}
    }
  }
  const first = inspect()
  if (!first) return
  // Allow a paint, then verify that the same destination survived layout.
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const next = inspect()
  if (next && next.workbench === first.workbench && next.sessionId === first.sessionId) return next
})()`

export function readyProductFrame(frame?: {workbench?:boolean, sessionId?:string}, target?:string) {
  return frame?.workbench === true || (!!target && frame?.sessionId === target)
}
