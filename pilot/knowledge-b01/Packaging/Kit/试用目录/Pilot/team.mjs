#!/usr/bin/env node
import {join} from 'node:path'
import {verify,plugin,manifest} from './payload.mjs'
await verify()
process.env.PANGEA_VERIFY_ROOT=join(plugin,'vendor','pangea-verify')
process.env.PANGEA_REQUIRE_TERMINAL_PROOF='1'
process.env.PANGEA_REQUIRE_VERIFIED_GUIDES='1'
if(process.argv[2]==='verify'){
  const {loadPangeaVerify}=await import('./app/node_modules/dsh-pangea-companion/src/pangea-verify-bridge.js')
  const loaded=await loadPangeaVerify()
  if(loaded?.root!==process.env.PANGEA_VERIFY_ROOT||!loaded?.mod) throw Error('未加载内置核验组件')
  console.log(JSON.stringify({ok:true,node:process.version,matched:Object.keys(manifest.files).length,sourceFreeze:manifest.digest}))
}else await import('./app/node_modules/dsh-pangea-companion/scripts/team-library.mjs')
