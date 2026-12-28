// Offline counterpart of the launch-splash shader. The installer reads these
// frames with GDI after Electron has exited, without starting another runtime.
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const size = 144, frames = 120
const frameBytes = size * size * 3 // 24-bit scanlines are already DWORD aligned.
const { abs, cos, exp, max, min, sin, sqrt } = Math
const sq = x => x*x
const G = x => 1/(1+x*x)
const B = x => sq(G(x))
const length = (x,y) => sqrt(x*x+y*y)
const box = (x,y,r) => min(max(x,y),0) + length(max(x,0),max(y,0)) - r

// Signed distance to the forward-leaning P, including its open counter.
function shape(x,y) {
  x += .186*y
  const a = box(abs(x+.377)-.106,abs(y-.025)-.645,.084)
  const l = length(max(0,x-.101),y+.207)
  const b = box(max(-.40-x,l-.426),abs(y+.207)-.426,.08)
  const h = box(max(-.113-x,l-.129),abs(y+.207)-.129,.078)
  return max(-h,min(a,b)-sq(max(.166-abs(a-b),0))/.664)
}

function tint(c,power,hue,white=0) {
  c[0] += power*(.025+1.54*sq(.5+.5*cos(hue))) + white
  c[1] += power*(.03+.41*sq(.5+.5*cos(2*hue+1.46))) + white
  c[2] += power*(.026+1.45*sq(.5+.5*sin(hue-.42))) + white
}

function shade(c,x,y,t) {
  c[0]=c[1]=c[2]=0
  const radius = length(x,y)
  if (radius>1.55) return
  const u = x+.021*sin(4*y+2*t)+.012*sin(4*x-3*y-t)
  const v = y+.018*sin(4*x+t)+.01*cos(5*y+3*x-2*t)
  const d = shape(u,v)
  const k = 3*x+2.6*y+2*t
  const f = 3.7*y-1.8*x-2*t
  const hue = 1.18-1.96*x+.31*y+.63*sin(2*t-.9*y)+.50*cos(k)
  tint(c,.09*G(d/.28)+.06*B(d/.146),hue)

  // Four offset light bands and two orbiting folds.
  for (let n=0;n<4;n++) {
    const b = 1.5707963*n+t*(n%2 ? 1 : -1)
    const w = sin(3*u+4*v+2*b+.7*sin(f-b))
    const j = cos(4*u-3*v+b+.7*sin(k-b))
    const p = shape(u+(.051+n*.036)*w+.098*cos(b),v+(.05+n*.045)*j+.071*sin(b))-.048*n
    const strength = (.50+.32*cos(3*x+2*y+2*t+n*4))*(1-.12*n)
    const width = .064+.037*j
    const lum = (.35*B(p/.18)+.59*B(p/width)+.41*G(p/(width*.36)))*strength
    tint(c,lum,hue+.72*sin(f+2*n)+n*.18,.042*lum)
  }
  for (let n=0;n<2;n++) {
    const l = t*(n ? 2 : -1)+3*n
    const xi = x+.102+.146*cos(l)+.09*sin(y*3+l)
    const yi = y+.076+.129*sin(l*2)+.101*sin(x*3-l)
    const q = length(.86*(xi*cos(l)+yi*sin(l)),1.46*(-xi*sin(l)+yi*cos(l)))
      - (.772+.138*cos(3*x+2*y+t*2))
    const sil = .405+.34*cos(4*xi-2*yi+3*t+n*3)+.16*sin(yi*6+t)
    const lum = max(0,sil)*(.38*B(q/.17)+.46*G(q/.027)+.29*B((q+.097)/.064)+.155*B((q-.029)/.009))
    tint(c,lum,hue+.77*sin(l+2*y)+n*.52,.08*lum)
  }

  // Multiple wavelengths refract at slightly different offsets.
  const hole = length(max(0,abs(u+.186*v-.071)-.075),v+.207)
  const mask = 1-.84*B(hole/.161)
  for (let ch=0;ch<3;ch++) c[ch] *= mask
  const edge = .43+.32*cos(5*x+4*y-2*t)+.23*sin(4*y-4*x+t)
  tint(c,.45*G(d/.075)+.84*G(d/.028)+.26*B(d/.15),hue,
    edge*(1.08*G(d/.022)+.20*G(d/.064))+.43*G(d/.009))
  const refr = d+.042+.012*cos(4*x+5*y+2*t)
  const front = .3+.29*cos(-3*t+u*5+v*2)
  c[0] += front*.87*G((refr-.012)/.009)
  c[1] += front*G(refr/.013)
  c[2] += front*1.4*G((refr+.014)/.012)
  if (d<0) {
    const bend = sqrt(-d)*1.7
    const p = cos((u+v)*4.5+t*2+sin(u*5-t)+bend*3.2)
    const q = G((p-.43)/.25)
    tint(c,(.09+.28*q)*B(d/.32),hue+sin(f+bend),q*.05)
  }

  // Moving point light, diffraction streaks and the opposite lens reflection.
  const px = .073+.39*cos(t-.68), py = -.22+.314*sin(t-.68)
  const dx = x-px, dy = y-py, rr = length(dx,dy)
  const intensity = .73+.43*cos(t*2-1.1)+.19*sin(t+1)
  const light = intensity*(4*B(rr/.035)+1.12*G(rr/.108)+.67*G(dy*225)*G(dx*8)+.36*G(dx*217)*G(dy*8))
  const ring = (.18*G((rr-.89-.06*sin(t))/.018)+.04*G((rr-1-.054*sin(t))/.026))
    *(.6+.39*sin(4*x+y*2-t))*intensity
  const other = length(x+px*1.2,y+py*1.2)
  const ghost = (.065*B(other/.104)+.033*B((other-.13)/.022))*intensity
  c[0] += light + .3*ring + ghost
  c[1] += 1.3*light + .61*ring + 1.1*ghost
  c[2] += 2*light + ring + 1.52*ghost
  const gain = min(1,max(0,(1.55-radius)*3.3))/(1+(radius/1.37)**8)
  for (let ch=0;ch<3;ch++) c[ch] = 255*(1-exp(-1.04*c[ch]*gain))
}

export function renderFrame(index) {
  const t = (index%frames/frames+.055)*Math.PI*2
  const pixels = Buffer.alloc(frameBytes)
  const rgb = new Float64Array(3)
  const step = 3.16/size, delta = .25*step
  let offset=0
  for (let row=0;row<size;row++) {
    const y = (row+.5-size/2)*step
    for (let col=0;col<size;col++) {
      const x = (col+.5-size/2)*step
      // Supersample the thin rim and glints to prevent temporal aliasing.
      let red=0, green=0, blue=0
      for (let sample=0;sample<4;sample++) {
        shade(rgb,x+(sample&1 ? delta : -delta),y+(sample&2 ? delta : -delta),t)
        red+=rgb[0]
        green+=rgb[1]
        blue+=rgb[2]
      }
      pixels[offset++]=Math.round(blue/4)
      pixels[offset++]=Math.round(green/4)
      pixels[offset++]=Math.round(red/4)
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
  sheet.writeInt32LE(size,18)
  sheet.writeInt32LE(-size*frames,22) // Negative height: top-down uncompressed DIB.
  sheet.writeUInt16LE(1,26)
  sheet.writeUInt16LE(24,28)
  sheet.writeUInt32LE(frames*frameBytes,34)
  for (let i=0;i<frames;i++) renderFrame(i).copy(sheet,54+i*frameBytes)
  writeFileSync(process.argv[2],sheet)
}
