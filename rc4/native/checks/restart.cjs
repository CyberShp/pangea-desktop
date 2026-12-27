const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const assert = require('node:assert/strict')
module.exports=async ({web,home,step,sleep,until,errors})=>{
  const js=s=>web.executeJavaScript(s)
  async function press(selector) {
    const point=await until(()=>js(`(()=>{
      const b=${selector}
      if(!b || b.disabled) return null
      b.scrollIntoView({block:'nearest',behavior:'instant'})
      const r=b.getBoundingClientRect()
      const x=Math.round(r.x+r.width/2), y=Math.round(r.y+r.height/2)
      return b.contains(document.elementFromPoint(x,y))?{x,y}:null
    })()`))
    web.sendInputEvent({type:'mouseMove',...point})
    for(const type of ['mouseDown','mouseUp']) web.sendInputEvent({type,...point,button:'left',clickCount:1})
    await sleep(350)
  }
  const screenshot=async file=>writeFileSync(join(home,file+'.png'),(await web.capturePage()).toPNG())
  step('report-list')
  const latest="document.querySelector('[data-pangea-page=workbench] button.b06-report')"
  await until(()=>js(`!!${latest}`))
  await sleep(700)
  assert.doesNotMatch(await js('document.body.innerText'), /预览版说明|DeepSeek Harness/i)
  await sleep(650)
  await screenshot('reopened')
  step('report-panel')
  await press(latest)
  await until(()=>js("!!document.querySelector('[data-pangea-page=analysis]')"))
  await sleep(2700)
  const details=await js(`document.querySelector('[data-pangea-page=analysis]').innerText.slice(0,780)`)
  await screenshot('report-panel')
  assert.match(details,/TLS recovery fixture/i)
  assert.match(details,/固定恢复 fixture/)
  step('report-file')
  await press("[...document.querySelectorAll('[data-pangea-page=analysis] button')].find(b=>b.innerText.trim()==='查看分析报告')")
  await sleep(2200)
  await screenshot('report-open')
  const opened = await js("document.body.innerText.slice(-620)")
  assert.deepEqual(errors,[])
  assert.match(opened,/固定恢复 fixture/)
  assert.match(opened,/未进行模型审核/)
  assert.match(opened,/report\.html/)
  assert.match(opened,/report\.md/)
  return {restored:true,reportVisible:true,reviewed:false}
}
