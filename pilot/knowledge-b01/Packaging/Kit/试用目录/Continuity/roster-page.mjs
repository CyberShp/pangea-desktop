import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'

export const statusText={opened:'已打开',reachable:'待打开',connection:'连接异常',identity:'账号受限',
  outdated:'版本不一致',content:'正文异常',local:'本机记录异常',missing:'未交回执',conflict:'记录冲突'}
export const nextStep={opened:'已交回该版本的接入回执',reachable:'在轻量工作台打开此版本，再生成回执',
  connection:'检查网络、系统时间、成员证书和服务状态',identity:'核对名册权限，再更新个人连接',
  outdated:'同步后核对当前版本，必要时换批次',content:'维护者核对正文完整性与服务状态',
  local:'检查本机工作台目录和读取权限',missing:'确认已接入，请本人完成核对并交回回执',
  conflict:'核对本机时间，重新生成回执'}
const roles={maintainer:'维护者',contributor:'贡献者',reader:'阅读者'}
const esc=value=>String(value).replace(/[<>&"']/g,c=>'&#'+c.charCodeAt(0)+';')
const tone=status=>status==='opened'?'ok':status==='missing'?'none':status==='reachable'?'read':'warn'
const date=iso=>iso?esc(iso.slice(0,16).replace('T',' ')):'—'
const controller=String.raw`
const $=key=>document.getElementById(key)
const tabs=Array.from(document.querySelectorAll('[data-tab]'))
const all=Array.from(document.querySelectorAll('#rows tr'))
const limit=12
let filter=all.some(x=>x.dataset.tone!=='ok')?'attention':'all',page=0
function draw(){
 const q=$('name').value.trim().toLowerCase()
 const matches=all.filter(row=>(filter==='all'||(filter==='attention'?row.dataset.tone!=='ok':row.dataset.tone===filter))&&
 (!q||row.dataset.id.includes(q))&&(!$('role').value||$('role').value===row.dataset.role))
 const start=page*limit
 all.forEach(row=>row.hidden=true)
 matches.slice(start,start+limit).forEach(row=>row.hidden=false)
 for(const b of tabs)b.setAttribute('aria-pressed',String(b.dataset.tab===filter))
 $('empty').hidden=!!matches.length
 $('back').disabled=!page
 $('next').disabled=matches.length<=start+limit
 $('count').textContent=matches.length?(start+1)+' – '+Math.min(matches.length,start+limit)+' / '+matches.length:'0 / 0'
}
for(const b of tabs)b.onclick=()=>{filter=b.dataset.tab;page=0;draw()}
$('name').oninput=$('role').onchange=()=>{page=0;draw()}
$('back').onclick=()=>{page--;draw()}
$('next').onclick=()=>{page++;draw()}
draw()
`
const policy=createHash('sha256').update(controller).digest('base64')
export function render(data){
  const css=readFileSync(new URL('./roster.css',import.meta.url),'utf8')
  const {rows,attention,expected,online,opened,missing,stats}=data
  const parts=[['ok','已打开',opened],['read','待打开',rows.filter(r=>r.status==='reachable').length],
    ['warn','异常',rows.filter(r=>tone(r.status)==='warn').length],['none','未交',missing]]
  const ranks={warn:0,read:1,none:2,ok:3}
  const problems=stats.invalid+stats.unmatched
  const items=rows.slice().sort((a,b)=>ranks[tone(a.status)]-ranks[tone(b.status)])
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'sha256-${policy}';base-uri 'none';form-action 'none'">
<title>团队接入核对 · PANGEA</title><style>${css}</style></head>
<body><header><div class="brand"><b>PANGEA</b><i></i>团队知识库</div><span class="mono">本地报告　${date(data.generated)} UTC</span></header>
<main><section class="top"><div><h1>团队接入核对</h1><p class="meta">${esc(data.guide)}</p>
<div class="mono">批次 ${esc(data.round.slice(0,8))}　·　版本摘要 ${esc(data.digest.slice(0,12))}</div></div>
<div class="meter"><div class="metric"><strong>${opened}<span> / ${expected}</span></strong>人打开过指定版本</div>
<div class="line" aria-hidden="true">${parts.filter(x=>x[2]).map(([k,,n])=>`<i class="${k}" style="flex-grow:${n}"></i>`).join('')}</div>
<div class="legend">${parts.map(([k,s,n])=>`<span class="${k}">${s} ${n}</span>`).join('')}</div></div></section>
<section class="advice ${problems?'alert':''}"><b>${attention?attention+' 人待跟进':'全员已有打开记录'}</b>
<div>${online} 人已连通并核对正文。${missing?'未交回执的成员，接入情况仍未知。':''}${problems?problems+' 份回执无法识别或不属于本批，请单独核查。':''}</div></section>
<nav aria-label="回执筛选"><div class="row">${[['attention','待跟进',attention],['warn','异常',parts[2][2]],['none','未交',missing],['all','全部',expected]].map(([key,title,n])=>`<button type="button" data-tab="${key}">${title} ${n}</button>`).join('')}</div>
<div class="row"><select id="role" aria-label="身份"><option value="">所有身份</option>${Object.entries(roles).map(([key,title])=>`<option value="${key}">${title}</option>`).join('')}</select><input aria-label="查找账号" id="name" type="search" placeholder="查找账号"></div></nav>
<div class="table"><table><thead><tr><th>团队账号</th><th>身份</th><th>接入状态</th><th>处理建议</th><th>核对时间 · UTC</th></tr></thead><tbody id="rows">${
items.map(({member,role,status,checked})=>`<tr data-id="${esc(member)}" data-role="${esc(role)}" data-tone="${tone(status)}"><td>${esc(member)}</td><td>${esc(roles[role])}</td><td><span class="badge ${tone(status)}">${esc(statusText[status])}</span></td><td>${esc(nextStep[status])}</td><td>${date(checked)}</td></tr>`).join('')}</tbody></table><p id="empty" hidden>当前筛选下没有成员</p></div>
<div class="under"><p class="caption">按账号去重，保留最近的回执。已合并 ${stats.duplicates+stats.superseded} 份历史或重复记录。</p>
<div class="tools"><span id="count" class="mono" aria-live="polite"></span><button id="back">上一页</button><button id="next">下一页</button></div></div></main>
<footer>回执由成员主动生成，未签名，仅用于排查接入。打开记录取自轻量工作台最近 30 条，无法证明已读懂或在本批次首次打开。<details><summary>查看核对范围</summary><div class="mono">团队 ${esc(data.teamId)}<br>批次 ${esc(data.round)}<br>指定版本 ${esc(data.digest)}</div></details></footer>
<script>${controller}</script></body></html>`
}
