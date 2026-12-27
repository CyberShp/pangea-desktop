import {createHash,verify} from "node:crypto"
import {readFileSync } from "node:fs"
import {extractPackage, verifyPackage, sha256} from "./input/release-package-trust.mjs"
import assert from 'node:assert/strict'
const publicKey=readFileSync("input/prior-key.pem")
assert.equal(createHash('sha256').update(publicKey).digest('hex'), '9cc6d7dc032e472c460fe31ffeee640ac9f556b0fea12411bae37eebee283fd0')
const b=readFileSync("input/pangea-desktop-update.json")
assert(verify(null,b,publicKey,Buffer.from(readFileSync('input/pangea-desktop-update.json.sig','utf8').trim(),'base64')))
const m=JSON.parse(b),p=process.argv[2]+'/'+m.package.name
assert.equal(m.version,'3.0.41')
assert.equal(await sha256(p),m.package.sha256)
console.log("verified signed metadata and carrier",m.package.sha256)
await extractPackage(p,"./original")
const a=await verifyPackage("./original",{version:m.version,channel:"stable",publicKey})
console.log("verified unmodified files",a.manifest.files.length)
