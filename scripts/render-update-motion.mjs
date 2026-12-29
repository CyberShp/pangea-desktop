// Setup continues after Electron exits. Render the same city locally into a
// top-down DIB strip so the native progress window only needs GDI at runtime.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const width = 480, height = 192, frames = 80 // 4 seconds at 20 fps
const frameBytes = width * height * 3 // rows are DWORD aligned
const asset = new URL('../src/main/motion/update-city.rgb.gz', import.meta.url)
const city = gunzipSync(readFileSync(asset), { maxOutputLength:frameBytes })
if (city.length !== frameBytes) throw Error('Unexpected update city dimensions')
for (let i=0; i<frameBytes; i+=3) {
  const red = city[i]
  city[i] = city[i+2]
  city[i+2] = red
}

// Endpoints follow rooftops and bridges in the 480 x 192 panorama.
// Each path has a quadratic control point and a phase offset in frames.
const signals = [
  [228, 52, 171, 12, 112, 66, 0],
  [112, 66, 81, 45, 27, 100, 26],
  [228, 52, 284, 6, 345, 66, 37],
  [345, 66, 393, 42, 445, 87, 63],
  [187, 109, 133, 72, 78, 144, 54],
  [273, 112, 330, 81, 390, 144, 13],
]

function glint(pixels, x, y, radius, strength) {
  const left = Math.max(0, Math.floor(x-radius)), top = Math.max(0, Math.floor(y-radius))
  const right = Math.min(width-1, Math.ceil(x+radius)), bottom = Math.min(height-1, Math.ceil(y+radius))
  for (let j=top; j<=bottom; j++) {
    for (let i=left; i<=right; i++) {
      const d = ((i-x)**2 + (j-y)**2) / (radius*radius)
      if (d>=1) continue
      const a = strength*(1-d)**3
      const offset = (j*width+i)*3
      pixels[offset]   = Math.min(255,pixels[offset] + a*(d<.04 ? 120 : 10))
      pixels[offset+1] = Math.min(255,pixels[offset+1] + a*104)
      pixels[offset+2] = Math.min(255,pixels[offset+2] + a*223)
    }
  }
}

export function renderFrame(index) {
  const pixels = Buffer.from(city)
  for (const [x0,y0,cx,cy,x1,y1,offset] of signals) {
    const phase = ((index+frames-offset)%frames)/28
    if (phase>=1.22) continue
    for (let k=20; k>=0; k--) {
      const u = phase-.011*k
      if (u<0 || u>1) continue
      const v = 1-u
      const x = v*v*x0+2*u*v*cx+u*u*x1, y = v*v*y0+2*u*v*cy+u*u*y1
      const a = (1-k/21)*Math.min(1, u*10, v*10)
      glint(pixels,x,y,2.2,a*.74)
      if (!k) {
        glint(pixels,x,y,11,a*.39)
        glint(pixels,x,y,4,a*1.7)
      }
    }
  }
  return pixels
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  if (process.argv.length!==3) throw Error('Usage: node scripts/render-update-motion.mjs OUTPUT.bmp')
  const sheet = Buffer.alloc(54+frames*frameBytes)
  sheet.write('BM',0,'ascii')
  sheet.writeUInt32LE(sheet.length,2)
  sheet.writeUInt32LE(54,10)
  sheet.writeUInt32LE(40,14)
  sheet.writeInt32LE(width,18)
  sheet.writeInt32LE(-height*frames,22)
  sheet.writeUInt16LE(1,26)
  sheet.writeUInt16LE(24,28)
  sheet.writeUInt32LE(frames*frameBytes,34)
  for (let i=0;i<frames;i++) renderFrame(i).copy(sheet,54+i*frameBytes)
  writeFileSync(process.argv[2],sheet)
}
