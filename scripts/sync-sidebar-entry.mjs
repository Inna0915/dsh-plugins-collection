// Inline shared/sidebar-entry.js into client plugins that ship as a single
// hand-written browser bundle (no build step of their own).
//
//   node scripts/sync-sidebar-entry.mjs           update the marked block in each consumer
//   node scripts/sync-sidebar-entry.mjs --check   exit 1 when any consumer is out of date
//
// Built plugins import shared/sidebar-entry.js through their bundler instead.
// The source is inlined between /* @sidebar-entry */ and
// /* @sidebar-entry-end */. This is a build-time shared source, not a runtime
// dependency: each plugin can still be installed and removed on its own.
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
export const CONSUMERS = [
  'plugins/codex-monitor/client.js',
  'plugins/dsh-vibe-reader/client.js',
  'plugins/meal-panel/client.js',
]
const MARKER = /\/\* @sidebar-entry \*\/[\s\S]*?\/\* @sidebar-entry-end \*\//g

const source = (await readFile(join(root, 'shared', 'sidebar-entry.js'), 'utf8'))
  // Keep comments in the shared file but drop the leading file banner when
  // inlining: each client already documents its own build pipeline.
  .replace(/^\/\*[\s\S]*?\*\/\s*/, '')
  .replace(/^export /gm, '')
  .trim()
const block = `/* @sidebar-entry */\n${source}\n/* @sidebar-entry-end */`
const check = process.argv.includes('--check')
const stale = []
for (const relative of CONSUMERS) {
  const file = join(root, relative)
  const text = await readFile(file, 'utf8')
  const count = (text.match(MARKER) || []).length
  if (count !== 1) {
    stale.push(`${relative}：应有且只有一处 /* @sidebar-entry */ 标记，现有 ${count} 处`)
    continue
  }
  const next = text.replace(MARKER, block)
  if (next === text) continue
  if (check) stale.push(`${relative}：未同步`)
  else {
    await writeFile(file, next, 'utf8')
    console.log('已同步', relative)
  }
}
if (stale.length) {
  console.error(stale.join('\n'))
  process.exitCode = 1
} else if (check) console.log(`侧栏入口共享源码：${CONSUMERS.length} 个插件均已同步`)
