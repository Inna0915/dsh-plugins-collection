import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const client = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const marker = '    function RefreshIcon() {'
assert.equal(client.split(marker).length, 2)
const source = client.replace(marker, '    globalThis.popoverTest = { popoverFrameFor };\n' + marker)
let factory
const sandbox = { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } }
vm.runInNewContext(source, sandbox)
factory(() => ({ createElement() {} }))
const { popoverFrameFor } = sandbox.popoverTest
const plain = value => JSON.parse(JSON.stringify(value))

assert.deepEqual(
  plain(popoverFrameFor({ left: 12, top: 800, width: 372 }, { width: 1440, height: 900 })),
  { left: 12, width: 600, bottom: 108, maxHeight: 792 },
  'a desktop quick panel widens past the footer bar and keeps an 8px gap above it',
)
assert.deepEqual(
  plain(popoverFrameFor({ left: 600, top: 500, width: 620 }, { width: 1440, height: 900 })),
  { left: 600, width: 620, bottom: 408, maxHeight: 492 },
  'a bar wider than the 600px floor keeps its own width',
)
assert.deepEqual(
  plain(popoverFrameFor({ left: 200, top: 500, width: 720 }, { width: 1440, height: 900 })),
  { left: 200, width: 680, bottom: 408, maxHeight: 492 },
  'a very wide bar is capped at 680px',
)
assert.deepEqual(
  plain(popoverFrameFor({ left: 1000, top: 600, width: 360 }, { width: 1200, height: 900 })),
  { left: 592, width: 600, bottom: 308, maxHeight: 592 },
  'a right-side bar pulls a wide panel back inside the viewport',
)
assert.deepEqual(
  plain(popoverFrameFor({ left: 12, top: 700, width: 280 }, { width: 480, height: 800 })),
  { left: 8, width: 464, bottom: 108, maxHeight: 692 },
  'a narrow window keeps the panel inside the 8px right gutter',
)
console.log('PASS: quick-panel frame widens to 600-680px and stays inside the viewport')
