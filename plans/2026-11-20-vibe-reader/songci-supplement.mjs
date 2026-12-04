// 宋词名篇补遗: well-known ci missing from chinese-poetry's 宋词三百首 (it has 280 of ~300, and lacks
// e.g. 念奴娇·赤壁怀古). The list below only NAMES the pieces (poet + opening words); every text comes
// from 全宋词 through the plugin's draft → import, source corpus. Pieces already anywhere in the
// library are skipped. Notes and 知人论世 follow from annotate-batch.mjs / about-batch.mjs.
//
//   node songci-supplement.mjs --dry   show found / missing / already present, write nothing
//   node songci-supplement.mjs         import
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createCorpus } from '../../plugins/dsh-vibe-reader/lib/corpus.js'
import { createLibrary } from '../../plugins/dsh-vibe-reader/lib/store.js'
import { createToolService } from '../../plugins/dsh-vibe-reader/lib/tool.js'
import { resolvePaths } from '../../plugins/dsh-vibe-reader/index.js'

const dry = process.argv.includes('--dry')
const WANTED = {
  柳永: ['寒蝉凄切', '东南形胜', '伫倚危楼风细细'],
  范仲淹: ['塞下秋来风景异', '碧云天'],
  晏殊: ['一曲新词酒一杯', '槛菊愁烟兰泣露', '燕子来时新社'],
  欧阳修: ['去年元夜时'], // 「庭院深深深几许」蝶恋花不在全宋词（一说冯延巳作）
  苏轼: ['大江东去', '老夫聊发少年狂', '花褪残红青杏小', '山下兰芽短浸溪', '簌簌衣巾落枣花', '世事一场大梦', '细雨斜风作晓寒'],
  黄庭坚: ['春归何处'],
  秦观: ['纤云弄巧', '雾失楼台'],
  李之仪: ['我住长江头'],
  王观: ['水是眼波横'],
  贺铸: ['凌波不过横塘路', '重过阊门万事非'],
  周邦彦: ['燎沈香'], // 全宋词作「沈」
  李清照: ['常记溪亭日暮', '昨夜雨疏风骤', '红藕香残玉簟秋', '风住尘香花已尽', '天接云涛连晓雾'],
  朱敦儒: ['我是清都山水郎'],
  陈与义: ['忆昔午桥桥上饮'],
  岳飞: ['怒发冲冠', '昨夜寒蛩不住鸣'],
  张孝祥: ['洞庭青草'],
  陆游: ['红酥手', '驿外断桥边', '当年万里觅封侯'],
  辛弃疾: ['东风夜放花千树', '千古江山', '醉里挑灯看剑', '何处望神州', '茅檐低小', '少年不识愁滋味', '郁孤台下清江水', '楚天千里清秋', '更能消几番风雨', '甚矣吾衰矣'],
  陈亮: ['不见南师久'],
  姜夔: ['旧时月色', '苔枝缀玉'],
  史达祖: ['过春社了'],
  刘过: ['芦叶满汀洲'],
  吴文英: ['何处合成愁'],
  蒋捷: ['一片春愁待酒浇', '少年听雨歌楼上'],
  张炎: ['楚江空晚'],
  王沂孙: ['一襟馀恨宫魂断'] // 全宋词作「馀」
}
const PINYIN = { 苏轼: 'su-shi', 李清照: 'li-qingzhao', 辛弃疾: 'xin-qiji', 柳永: 'liu-yong', 陆游: 'lu-you', 晏殊: 'yan-shu' }
const OWN_VOLUME_MIN = 3
const CHUNK = 10
const NUMERALS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十']
const han = (text) => Array.from(String(text)).filter((ch) => /\p{Script=Han}/u.test(ch)).join('')

const paths = resolvePaths({})
const corpus = createCorpus({ cacheDir: join(homedir(), '.dsh', 'vibe-reader', 'cache', 'corpus') })
const library = createLibrary([{ origin: 'builtin', dir: paths.seedsDir }, { origin: 'library', dir: paths.libraryDir }])
const tool = createToolService({ library, libraryDir: paths.libraryDir, corpus })
const full = await corpus.index('quansongci')
const snapshot = await library.scan()
const present = [...snapshot.volumes.values()].map((volume) => han(volume.sections.flatMap((s) => s.paragraphs.map((p) => p.text)).join('')))

const found = []
const missing = []
const already = []
for (const [author, openings] of Object.entries(WANTED)) {
  for (const opening of openings) {
    const key = han(opening)
    if (present.some((text) => text.includes(key))) { already.push(`${author}「${opening}」`); continue }
    const position = full.findIndex((entry) => entry.author === author && han(entry.text).startsWith(key))
    const loose = position >= 0 ? position : full.findIndex((entry) => entry.author === author && han(entry.text).includes(key))
    if (loose < 0) { missing.push(`${author}「${opening}」`); continue }
    found.push({ ref: full[loose].ref, title: full[loose].title, author, opening, order: loose })
  }
}
found.sort((a, b) => a.order - b.order)

const byAuthor = new Map()
for (const item of found) byAuthor.set(item.author, [...(byAuthor.get(item.author) || []), item])
const volumes = []
const minor = []
for (const [author, list] of byAuthor) {
  if (list.length >= OWN_VOLUME_MIN && PINYIN[author]) volumes.push({ id: `songci-buyi-${PINYIN[author]}`, title: `${author}词·补遗`, author, tags: ['宋词', '宋词名篇', author], items: list })
  else minor.push(list)
}
const minorVolumes = []
for (const group of minor) {
  const current = minorVolumes[minorVolumes.length - 1]
  if (current && current.length + group.length <= CHUNK) current.push(...group)
  else minorVolumes.push([...group])
}
minorVolumes.forEach((part, index, all) => volumes.push({
  id: `songci-buyi-zhujia-${index + 1}`, title: `宋词名篇补遗·诸家${all.length > 1 ? '·' + NUMERALS[index] : ''}`,
  author: '', tags: ['宋词', '宋词名篇', '诸家'], items: part
}))

console.log(`补遗清单 ${Object.values(WANTED).flat().length} 首：书库已有 ${already.length}，全宋词找到 ${found.length}，找不到 ${missing.length}`)
if (already.length) console.log('  已有：' + already.join('、'))
if (missing.length) console.log('  找不到：' + missing.join('、'))
for (const volume of volumes) console.log(`  ${volume.id}\t${volume.title}\t${volume.items.map((i) => `${i.title}「${i.opening}」${volume.author ? '' : '/' + i.author}`).join('、')}`)
if (dry) process.exit(0)

let imported = 0
for (const volume of volumes) {
  if (snapshot.volumes.has(volume.id)) { console.log('已有，跳过', volume.id); continue }
  const draft = await tool.execute({ action: 'draft', refs: volume.items.map((i) => i.ref), id: volume.id, volumeTitle: volume.title })
  if (!draft.ok) { console.log('✗ draft', volume.id, draft.problems); continue }
  const markdown = draft.markdown.replace(/^author: .*$/m, `author: ${volume.author || '多家'}`)
    .replace(/^tags: \[.*\]$/m, `tags: [${volume.tags.join(', ')}]`)
    .replace(/^edition: .*$/m, 'edition: 全宋词（chinese-poetry），宋词名篇补遗')
  const result = await tool.execute({ action: 'import', markdown, original: draft.original, source: 'corpus' })
  if (!result.ok) { console.log('✗ import', volume.id, result.stage, JSON.stringify(result.problems).slice(0, 300)); continue }
  imported++
  console.log(`✓ ${volume.id} ${volume.title} ${draft.sections} 节`)
}
console.log(`导入 ${imported} 卷`)
