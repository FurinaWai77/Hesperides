// 源监控的判定口径：`absent` 是上游 404 的正常状态，不能把监控判红
//
// 背景：每周全量在 2026-11-18 首次手动运行时被判红，唯一原因是 `lunaris:gi:quest` 为 `absent`
// （Lunaris 的 chapterlist 本来就没发布，接入时按 absent 记录并保留旧数据）。本套件锁住三档口径。
import fs from 'node:fs'
import path from 'node:path'
import { mod, checker, freshDir } from './_helper.mjs'

const { buildRows, renderMarkdown, shouldRetry, verdictOf } = await import(mod('tools/validate-sources.mjs'))
const { CHANNEL_BY_ID, harvestSelected } = await import(mod('src/sources/registry.mjs'))
const { check, finish } = checker()

const row = (id, status, records) => ({ id, status, records })

console.log('=== 三档判定 ===')
{
  const all = [row('a', 'ok', 10), row('b', 'ok', 0 + 5)]
  const verdict = verdictOf({ exit: 0, rows: all })
  check('全部 ok → green', verdict.level === 'green')
}

{
  const verdict = verdictOf({ exit: 0, rows: [row('a', 'ok', 1), row('b', 'failed', 0)] })
  check('有 failed → red', verdict.level === 'red' && verdict.broken.map((r) => r.id).join(',') === 'b')
}

{
  const verdict = verdictOf({ exit: 0, rows: [row('a', 'ok', 1), row('b', 'missing', 0)] })
  check('没写进台账 → red', verdict.level === 'red' && verdict.broken.map((r) => r.id).join(',') === 'b')
}

{
  const verdict = verdictOf({ exit: 0, rows: [row('a', 'ok', 1), row('b', 'ok', 0)] })
  check('有频道 0 条 → yellow', verdict.level === 'yellow' && verdict.empty.map((r) => r.id).join(',') === 'b')
}

console.log('=== absent 是正常状态 ===')
{
  const rows = [row('nanoka:gi:character', 'ok', 154), row('lunaris:gi:quest', 'absent', 0)]
  const verdict = verdictOf({ exit: 0, rows })
  check('只有 absent → green（不判红）', verdict.level === 'green', verdict.level)
  check('absent 单独列出', verdict.absent.map((r) => r.id).join(',') === 'lunaris:gi:quest')
  check('absent 不算 broken/empty', verdict.broken.length === 0 && verdict.empty.length === 0)
}

{
  const rows = [row('a', 'failed', 0), row('b', 'absent', 0)]
  const verdict = verdictOf({ exit: 0, rows })
  check('failed + absent 同时存在 → 仍红，且 absent 不被当成原因', verdict.level === 'red'
    && verdict.broken.map((r) => r.id).join(',') === 'a' && verdict.absent.length === 1)
}

console.log('=== 退出码 ===')
{
  const verdict = verdictOf({ exit: 1, rows: [row('a', 'ok', 1)] })
  check('CLI 退出码非 0 → red（即使频道都 ok）', verdict.level === 'red')
}

console.log('=== 来源拒绝、目录缺席与简中未验证 ===')
{
  const dataDir = freshDir('monitor-refused')
  const ids = ['lunaris:gi:quest', 'gachabase:gi:character']
  const channels = ids.map(id => CHANNEL_BY_ID.get(id))
  await harvestSelected(channels, {
    dataDir, mode: 'full', delay: false,
    fetchImpl: async url => {
      if (url.endsWith('/version.json')) return { ok: true, text: '{"version":"7.3.51"}' }
      return { ok: false, status: url.endsWith('/chapterlist.json') ? 404 : 403 }
    }
  })
  const rows = buildRows(channels, JSON.parse(fs.readFileSync(path.join(dataDir, 'manifest.json'), 'utf8')))
  const verdict = verdictOf({ exit: 1, rows })
  check('只有实际 404 归为 absent', verdict.absent.length === 1 && verdict.absent[0].id === ids[0])
  check('目录拒绝仍红，周报标出 HTTP 403', verdict.level === 'red' && verdict.broken.length === 1 &&
    verdict.broken[0].id === ids[1] && verdict.broken[0].reason === 'HTTP 403')
  const report = renderMarkdown({ scope: 'all', result: { exit: 1, seconds: 2 }, rows, verdict, dataDir })
  check('报告可区分拒绝与缺席', report.includes('HTTP 403') && report.includes('HTTP 404'))
  const failed = { exit: 1 }
  check('只有目录 403 不重复全抓', !shouldRetry(failed, rows))
  check('混合故障、部分失败、缺失和中断保留重试', shouldRetry(failed, [...rows, row('more', 'failed', 0)]) &&
    shouldRetry(failed, [row('partial', 'ok', 5)]) && shouldRetry(failed, [...rows, row('missing', 'missing', 0)]) &&
    shouldRetry({ ...failed, interrupted: true }, rows))
  for (const [status, error] of [
    ['ok', '条目 102 失败 HTTP 503'],
    ['ok', '条目 102 失败 HTTP 0 invalid json'],
    ['failed', '条目 101 失败 HTTP 403']
  ]) {
    const [entry] = buildRows([{ id: 'item' }], { channels: { item: { status, error } } })
    check(`目录拒绝与条目故障并存时仍重试：${error}`, entry.reason && !entry.catalogDenied &&
      shouldRetry(failed, [...rows, entry]))
  }
}
{
  const channels = [{ id: 'book' }, { id: 'quest' }, { id: 'item' }, { id: 'failed' }]
  const entries = {
    book: { status: 'unverified', records: 80, error: 'chs 目录没有可验证的中文名称，保留旧记录' },
    quest: { status: 'absent', records: 10, error: 'HTTP 404 @ 7.3.51' },
    item: { status: 'ok', records: 3 },
    failed: { status: 'failed', records: 17, error: '失败 | https://example.invalid/?private=1' }
  }
  const rows = buildRows(channels, { channels: entries })
  const yellow = verdictOf({ exit: 0, rows: rows.slice(0, 3) })
  check('含历史记录的未验证目录单列黄灯', yellow.level === 'yellow' && yellow.unverified[0].id === 'book' &&
    yellow.empty.length === 0 && rows[0].reason.includes('简中'))
  check('旧条数不计入本次，也不修改原台账', rows.reduce((n, r) => n + r.records, 0) === 3 && entries.book.records === 80)
  check('未验证不能掩盖失败，未知错误不原样发布', verdictOf({ exit: 0, rows }).level === 'red' &&
    !JSON.stringify(rows).includes('private=1'))
}

finish()
