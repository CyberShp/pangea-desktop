module.exports=async ({web,win,home,sleep})=>{
 await sleep(4000)
 return web.executeJavaScript(`({text:document.body.innerText.slice(0,540),custom:performance.getEntriesByType("resource").map(e=>new URL(e.name).pathname).filter(p=>/pangea|connector/.test(p)).slice(0,32)})`)
}
