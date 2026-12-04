// 宋词三百首 into the library: originals from the corpus through the plugin's own vibe_reader
// tool code (draft → import, source corpus), no model involved. Notes and 知人论世 come after,
// from annotate-batch.mjs and about-batch.mjs running headless DSH.
//
//   node songci-import.mjs --dry     print the plan and every text decision, write nothing
//   node songci-import.mjs           import (skips volumes already in the library)
//
// Two chinese-poetry files carry these ci and neither is clean:
//   宋词三百首 drops rare characters (朱钿宝玦 → 朱钿宝, 鹈鴂 → 鹈, 縠皱 → 皱, author 张鎡 → 张 …) and
//   leaves stray traditional characters (後); 全宋词 has those characters but now and then drops one
//   that 宋词三百首 keeps (琼枝玉树相倚, 笮) and has its own readings (萧瑟处 → 潇洒处).
// Each ci takes ONE source, never a splice: 宋词三百首's text is first normalized with opencc (t → cn),
// then compared with its 全宋词 match. 全宋词 wins when it only adds characters, 宋词三百首 wins when
// it only adds characters, and real variants follow PREFER_SELECTION (reviewed by hand). Names lost
// in both files are fixed by AUTHOR_FIX. The 全宋词 position, roughly chronological, orders ci.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { cleanParagraphs, loadT2S } from '../../plugins/dsh-vibe-reader/lib/clean.js'
import { createCorpus } from '../../plugins/dsh-vibe-reader/lib/corpus.js'
import { createLibrary } from '../../plugins/dsh-vibe-reader/lib/store.js'
import { createToolService } from '../../plugins/dsh-vibe-reader/lib/tool.js'
import { diffChars } from '../../plugins/dsh-vibe-reader/lib/verify.js'
import { resolvePaths } from '../../plugins/dsh-vibe-reader/index.js'

const dry = process.argv.includes('--dry')
const OWN_VOLUME_MIN = 3 // poets with at least this many ci get their own volume(s)
const CHUNK = 10 // ci per volume, so one annotation turn stays manageable
const SIMILAR_MIN = 0.85
const PINYIN = {
  吴文英: 'wu-wenying', 周邦彦: 'zhou-bangyan', 晏几道: 'yan-jidao', 姜夔: 'jiang-kui', 柳永: 'liu-yong', 辛弃疾: 'xin-qiji',
  苏轼: 'su-shi', 贺铸: 'he-zhu', 晏殊: 'yan-shu', 史达祖: 'shi-dazu', 欧阳修: 'ouyang-xiu', 张炎: 'zhang-yan', 王沂孙: 'wang-yisun',
  秦观: 'qin-guan', 周密: 'zhou-mi', 张先: 'zhang-xian', 李清照: 'li-qingzhao', 刘克庄: 'liu-kezhuang', 刘辰翁: 'liu-chenweng',
  袁去华: 'yuan-quhua', 王安石: 'wang-anshi', 晁补之: 'chao-buzhi', 蒋捷: 'jiang-jie', 范成大: 'fan-chengda'
}
const NUMERALS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']
// Names whose rare character is lost in both files (or left traditional): 张镃《宴山亭》《满庭芳》, 韩疁《高阳台·除夜》, 赵令畤.
const AUTHOR_FIX = { 张: '张镃', 张鎡: '张镃', 韩: '韩疁', 赵令: '赵令畤' }
// Real variants decided for 宋词三百首's reading (the common one): 苏轼「萧瑟处」, 汪藻「浓于酒」; and plain
// variant forms where it has the modern simplified one (晏殊 于, 欧阳修 蒙蒙, 吴文英 茜).
const PREFER_SELECTION = new Set(['定风波/苏轼', '点绛唇/汪藻', '木兰花・玉楼春/晏殊', '采桑子/欧阳修', '花犯/吴文英'])

const han = (text) => Array.from(String(text)).filter((ch) => /\p{Script=Han}/u.test(ch)).join('')
const bigrams = (text) => { const set = new Set(); for (let i = 0; i < text.length - 1; i++) set.add(text.slice(i, i + 2)); return set }
const nameOf = (author) => AUTHOR_FIX[author] || author
const t2s = await loadT2S()

const paths = resolvePaths({})
const corpus = createCorpus({ cacheDir: join(homedir(), '.dsh', 'vibe-reader', 'cache', 'corpus') })
const library = createLibrary([{ origin: 'builtin', dir: paths.seedsDir }, { origin: 'library', dir: paths.libraryDir }])
const tool = createToolService({ library, libraryDir: paths.libraryDir, corpus })

const picks = await corpus.index('songci300')
const full = await corpus.index('quansongci')
const byText = new Map()
const byHead = new Map()
full.forEach((entry, position) => {
  const key = han(entry.text)
  if (key && !byText.has(key)) byText.set(key, { entry, position })
  if (key.length >= 12 && !byHead.has(key.slice(0, 16))) byHead.set(key.slice(0, 16), { entry, position })
})

function matchOf(pick, normalized) {
  const direct = byText.get(han(pick.text)) || byText.get(normalized) || byHead.get(han(pick.text).slice(0, 16)) || byHead.get(normalized.slice(0, 16))
  if (direct) return direct
  const key = bigrams(normalized)
  let best = null
  full.forEach((candidate, position) => {
    if (candidate.title !== pick.title) return
    if (!(candidate.author.startsWith(pick.author) || nameOf(candidate.author) === nameOf(pick.author))) return
    const other = bigrams(han(candidate.text))
    let shared = 0
    for (const pair of key) if (other.has(pair)) shared++
    const score = shared / Math.max(key.size, other.size)
    if (!best || score > best.score) best = { entry: candidate, position, score }
  })
  return best && best.score >= SIMILAR_MIN ? best : null
}

const decisions = { same: 0, traditionalOnly: 0, fullAdds: 0, selectionAdds: [], variants: [], fixes: [], skipped: [] }
const items = []
for (const pick of picks) {
  const normalized = han(t2s(pick.text))
  const match = matchOf(pick, normalized)
  if (!match) { decisions.skipped.push(`${pick.title}/${pick.author}`); continue }
  const other = han(match.entry.text)
  const key = `${pick.title}/${pick.author}`
  let source = 'quansongci'
  if (other === han(pick.text)) decisions.same++
  else if (other === normalized) decisions.traditionalOnly++
  else {
    const hunks = diffChars(normalized, other)
    const fullOnlyAdds = hunks.every((h) => !h.removed)
    const selectionOnlyAdds = hunks.every((h) => !h.added)
    const summary = hunks.map((h) => `${h.removed || '∅'}→${h.added || '∅'}`).join('，')
    if (fullOnlyAdds) decisions.fullAdds++
    else if (selectionOnlyAdds) { source = 'songci300'; decisions.selectionAdds.push(`${key}：全宋词缺「${hunks.map((h) => h.removed).join('、')}」`) }
    else {
      if (PREFER_SELECTION.has(key)) source = 'songci300'
      decisions.variants.push(`${key}：${summary} → 取${source === 'songci300' ? '宋词三百首' : '全宋词'}`)
    }
  }
  const author = nameOf(match.entry.author.startsWith(pick.author) ? match.entry.author : pick.author)
  if (author !== pick.author) decisions.fixes.push(`${pick.title}：${pick.author} → ${author}`)
  items.push({
    ref: source === 'songci300' ? pick.ref : match.entry.ref,
    source,
    title: source === 'songci300' ? pick.title : match.entry.title,
    author,
    sourceAuthor: source === 'songci300' ? pick.author : match.entry.author,
    paragraphs: source === 'songci300' ? pick.item.paragraphs : null,
    order: match.position
  })
}
items.sort((a, b) => a.order - b.order)

// Volumes: one or more per major poet (≤ CHUNK each), the rest as 诸家, a poet never split across two.
const byAuthor = new Map()
for (const item of items) byAuthor.set(item.author, [...(byAuthor.get(item.author) || []), item])
const chunks = (list, size) => { const count = Math.ceil(list.length / size); const per = Math.ceil(list.length / count); return Array.from({ length: count }, (_, i) => list.slice(i * per, (i + 1) * per)) }
const volumes = []
const minor = []
for (const [author, list] of [...byAuthor].sort((a, b) => a[1][0].order - b[1][0].order)) {
  if (list.length >= OWN_VOLUME_MIN && PINYIN[author]) {
    const parts = chunks(list, CHUNK)
    parts.forEach((part, index) => volumes.push({
      id: `songci-${PINYIN[author]}${parts.length > 1 ? '-' + (index + 1) : ''}`,
      title: `${author}词${parts.length > 1 ? '·' + NUMERALS[index] : ''}`,
      author, tags: ['宋词', '宋词三百首', author], items: part
    }))
  } else minor.push(...list)
}
// All of a poet's ci together, poets ordered by their first ci.
const byMinor = new Map()
for (const item of minor.sort((a, b) => a.order - b.order)) byMinor.set(item.author, [...(byMinor.get(item.author) || []), item])
const groups = [...byMinor.values()]
const minorVolumes = []
for (const group of groups) {
  const current = minorVolumes[minorVolumes.length - 1]
  if (current && current.length + group.length <= CHUNK) current.push(...group)
  else minorVolumes.push([...group])
}
minorVolumes.forEach((part, index, all) => volumes.push({
  id: `songci-zhujia-${index + 1}`, title: `宋词三百首·诸家${all.length > 1 ? '·' + NUMERALS[index] : ''}`,
  author: '', tags: ['宋词', '宋词三百首', '诸家'], items: part
}))

console.log(`宋词三百首 ${picks.length} 首 → ${items.length} 首入 ${volumes.length} 卷（全宋词找不到而未导 ${decisions.skipped.length} 首）`)
console.log(`正文来源：两本一致 ${decisions.same}；只差残留繁体 ${decisions.traditionalOnly}；宋词三百首缺字取全宋词 ${decisions.fullAdds}；全宋词缺字取宋词三百首 ${decisions.selectionAdds.length}；异文 ${decisions.variants.length}`)
for (const line of [...decisions.selectionAdds, ...decisions.variants]) console.log('  ', line)
for (const fix of decisions.fixes) console.log('   作者补正', fix)
for (const skip of decisions.skipped) console.log('   未导', skip)
for (const volume of volumes) console.log(`  ${volume.id}\t${volume.title}\t${volume.items.length} 首${volume.author ? '' : '\t' + [...new Set(volume.items.map((i) => i.author))].join('、')}`)
if (dry) process.exit(0)

const existing = (await library.scan()).volumes
let imported = 0
for (const volume of volumes) {
  if (existing.has(volume.id)) { console.log('已有，跳过', volume.id); continue }
  const draft = await tool.execute({ action: 'draft', refs: volume.items.map((i) => i.ref), id: volume.id, volumeTitle: volume.title })
  if (!draft.ok) { console.log('✗ draft', volume.id, draft.problems); continue }
  let { markdown, original } = draft
  // 宋词三百首 texts: the same opencc t → cn the corpus cleaner uses, line by line on exactly those lines.
  for (const item of volume.items.filter((i) => i.source === 'songci300')) {
    const cleaned = await cleanParagraphs(item.paragraphs)
    for (const line of cleaned.paragraphs.map((p) => p.text)) {
      const simple = t2s(line)
      if (simple === line) continue
      markdown = markdown.split(`\n${line}\n`).join(`\n${simple}\n`)
      original = original.split(line).join(simple)
    }
  }
  for (const item of volume.items) if (item.author !== item.sourceAuthor) markdown = markdown.split(`> 作者：宋 · ${item.sourceAuthor}\n`).join(`> 作者：宋 · ${item.author}\n`)
  markdown = markdown.replace(/^author: .*$/m, `author: ${volume.author || '多家'}`)
    .replace(/^tags: \[.*\]$/m, `tags: [${volume.tags.join(', ')}]`)
    .replace(/^edition: .*$/m, volume.items.some((i) => i.source === 'songci300') ? 'edition: 全宋词与宋词三百首（chinese-poetry），逐首择优，篇目据《宋词三百首》' : 'edition: 全宋词（chinese-poetry），篇目据《宋词三百首》')
  const result = await tool.execute({ action: 'import', markdown, original, source: 'corpus' })
  if (!result.ok) { console.log('✗ import', volume.id, result.stage, JSON.stringify(result.problems).slice(0, 300)); continue }
  imported++
  const warnings = draft.report.warnings.filter((w) => !/补了标点/.test(w))
  console.log(`✓ ${volume.id} ${volume.title} ${draft.sections} 节${warnings.length ? ' · 提示：' + warnings.join('；') : ''}`)
}
console.log(`导入 ${imported} 卷`)
