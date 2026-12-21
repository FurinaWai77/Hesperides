import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { checker, freshDir, mod } from './_helper.mjs'

const { CHANNEL_BY_ID, harvestSelected, SOURCE_BY_NAME } = await import(mod('src/sources/registry.mjs'))
const { detailPath } = await import(mod('src/sources/gachabase/channels.mjs'))
const { pickRuntimeChannels } = await import(mod('tools/validate-sources.mjs'))
const { recordDir } = await import(mod('src/core/paths.mjs'))
const { exportAll } = await import(mod('src/export/index.mjs'))
const { check, finish } = checker()
const dataDir = freshDir('gachabase-characters')
const registered = SOURCE_BY_NAME.get('gachabase').channels
check('只注册三个游戏，沿用消费端的监控范围', registered.length === 28 &&
  equal(new Set(registered.map(c => c.game)), new Set(['gi', 'hsr', 'zzz'])) &&
  !pickRuntimeChannels(registered, []).length)
for (const [key, row, expected] of [
  ['hsr:tutorial', { tutorial_type_id: 5 }, 'tutorials/currency-wars'],
  ['zzz:tutorial', { tutorial_category_id: 40003 }, 'tutorials/other-tutorials'],
  ['zzz:monster', { strength_id: 4 }, 'enemies/notorious-boss'],
  ['gi:readable', { slug: '' }, 'archive/readables']
]) {
  const channel = CHANNEL_BY_ID.get(`gachabase:${key}`)
  check(`${key} 使用实际分类与详情路径`, detailPath(channel, { id: 9, ...row }) === expected + '/9/9')
}
const channels = ['gi', 'hsr', 'zzz'].map(game => CHANNEL_BY_ID.get(`gachabase:${game}:character`))
check('三游角色均由注册表分发', channels.every(channel => channel?.source === 'gachabase'))
const [gi] = channels
const meta = channel => JSON.parse(fs.readFileSync(path.join(dataDir, 'manifest.json'), 'utf8')).channels[channel.id]
const record = (channel, id) => fs.readFileSync(path.join(recordDir(dataDir, channel), `${id}.json`), 'utf8')

// 将合成的 JSON 树写成节点内的局部索引表，跨行 Promise 单独手写。
function table (root) {
  const rows = []
  function add (value) {
    const index = rows.push(value) - 1
    if (Array.isArray(value)) rows[index] = value.map(add)
    else if (value && typeof value === 'object') {
      rows[index] = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, add(item)]))
    }
    return index
  }
  add(root)
  return rows
}

const lastModified = 'Tue, 10 Nov 2026 00:00:00 GMT'
function page (gameId, data, design = 1, language = 'chs') {
  const latest = { branch: 'beta', version: '1.0.1', design_revision: design, resource_revision: 1 }
  const layout = table({ gameId, language, branch: 'beta', revisions: { latest } })
  const request = [{ [data.entries ? 'dataRequest' : 'data']: 1 }, ['Promise', 2], 7]
  const nodes = [{ type: 'data', data: layout }, null, { type: 'data', data: request }]
  const payload = { version: { branch: 'beta' }, ...data }
  if (data.dto) payload.version_tag = latest.version
  const chunk = { type: 'chunk', id: 7, data: table({ data: payload }) }
  const text = [JSON.stringify({ type: 'data', nodes }), JSON.stringify(chunk)].join('\n')
  return { ok: true, status: 200, lastModified, text }
}

const form = { character_id: 10000005, multi_depot: true, name: { text: '旅人' }, rarity: 5, slug: 'aether' }
const fire = { ...form, id: 100000051, depot_id: 502, display_name: '旅人 (火)', href: '/characters/10000005/502/aether' }
const water = { ...form, id: 100000052, depot_id: 503, display_name: '旅人 (水)', href: '/characters/10000005/503/aether' }
const star = { id: 9001, slug: 'test-star', name: { text: '试星' }, rarity: 4 }
const agent = { id: 9002, slug: 'test-agent', name: { text: '试影' }, rarity_id: 3 }
const url = (game, route) => `https://${game}.gachabase.net${route}/beta/__data.json?lang=chs`
const catalogUrl = url('gi', '/characters')
const fireUrl = url('gi', fire.href)
const formPage = (depot, design, id = 10000005) => page('gi', {
  character_id: 10000005, depot_id: depot, multi_depot: true,
  dto: { id, character_id: 10000005, depot_id: depot, level: design }
}, design)
const routes = new Map([
  [catalogUrl, page('gi', { entries: [fire, water] })],
  [fireUrl, formPage(502, 1)],
  [url('gi', water.href), formPage(503, 1)],
  [url('hsr', '/characters'), page('hsr', { entries: [star] })],
  [url('hsr', '/characters/9001/test-star'), page('hsr', { dto: star })],
  [url('zzz', '/agents'), page('zzz', { entries: [agent] })],
  [url('zzz', '/agents/9002/test-agent'), page('zzz', { dto: agent })]
])

const calls = []
const callbacks = []
async function harvest (selected, withDetails = true, mode = 'incremental') {
  calls.length = callbacks.length = 0
  return harvestSelected(selected, {
    dataDir, withDetails, mode, delay: false,
    fetchImpl: async (url, options) => {
      calls.push({ url, headers: options?.headers || {} })
      if (!routes.has(url)) throw new Error(`未预期的请求 ${url}`)
      return routes.get(url)
    },
    onChannel: result => callbacks.push([result.id, meta(CHANNEL_BY_ID.get(result.id)).status])
  })
}

const summary = await harvest(channels, false)
check('仅取目录时只访问三个简中端点', calls.length === 3 && equal(summary.map(r => r.records), [2, 1, 1]))
check('每频道先写清单再回调', equal(callbacks, channels.map(c => [c.id, 'ok'])))
check('摘要尚无详情', channels.every(c => meta(c).detailsComplete === false))
const details = await harvest(channels)
check('同目录升级拉取全部详情', details.length === 3 && details.every(r => r.status === 'ok' && r.failed === 0) &&
  equal(new Set(calls.map(call => call.url)), new Set(routes.keys())) && channels.every(c => meta(c).detailsComplete === true))
check('星铁和绝区零详情按目录 ID 落盘', JSON.parse(record(channels[1], star.id)).detail.dto.id === star.id &&
  JSON.parse(record(channels[2], agent.id)).detail.dto.id === agent.id)
const initial = record(gi, fire.id)
const saved = JSON.parse(initial)
check('形态以独立数字 ID 落盘，详情仍用角色 ID', saved.id === fire.id &&
  saved.detail.dto.id === 10000005 && JSON.parse(record(gi, water.id)).detail.depot_id === 503)

const { index } = await exportAll(dataDir)
for (const [game, ids, names, rarity] of [
  ['gi', ['100000051', '100000052'], ['旅人 (火)', '旅人 (水)'], 5],
  ['hsr', ['9001'], ['试星'], 4],
  ['zzz', ['9002'], ['试影'], 3]
]) {
  const exported = index.games[game].sources.gachabase.pages.character
  check(`${game} 导出独立 ID、简中名与稀有度`, equal(exported.ids, ids) &&
    ids.every((id, i) => exported.entries[id].name === names[i] && exported.entries[id].rarity === rarity))
}

const [same] = await harvest([gi])
check('200 同指纹跳过详情', same.status === 'skipped' && calls.length === 1 && record(gi, fire.id) === initial)
routes.set(catalogUrl, { ok: false, status: 304 })
const [cached] = await harvest([gi])
check('健康目录条件请求 304 沿用详情和记录数', cached.status === 'skipped' && calls.length === 1 &&
  calls[0].headers['if-modified-since'] === lastModified && meta(gi).records === 2 &&
  meta(gi).detailsComplete === true && record(gi, fire.id) === initial)

routes.set(catalogUrl, page('gi', { entries: [fire, water] }, 2))
routes.set(url('gi', water.href), formPage(503, 2))
const level = id => JSON.parse(record(gi, id)).detail.dto.level
for (const [reason, response] of [
  ['503', { ok: false, status: 503 }],
  ['版本错配', formPage(502, 1)],
  ['角色错配', formPage(502, 2, 10000006)],
  ['形态错配', formPage(503, 2)]
]) {
  routes.set(fireUrl, response)
  const [partial] = await harvest([gi])
  check(`详情${reason} 时保留旧详情，另一形态已更新`, partial.status === 'ok' && partial.failed === 1 &&
    calls.some(call => call.url === fireUrl) && meta(gi).detailsComplete === false &&
    level(fire.id) === 1 && level(water.id) === 2)
}
routes.set(fireUrl, formPage(502, 2))
const [repaired] = await harvest([gi])
check('同指纹增量补齐失败项', repaired.failed === 0 && !calls[0].headers['if-modified-since'] &&
  level(fire.id) === 2 && meta(gi).detailsComplete === true)

routes.set(fireUrl, { ok: false, status: 503 })
const [forced] = await harvest([gi], true, 'full')
routes.set(fireUrl, formPage(502, 2))
const [retry] = await harvest([gi])
check('强制刷新失败后，同指纹仍重试失败条目且复用成功条目', forced.failed === 1 &&
  retry.failed === 0 && calls.length === 2 && calls[1].url === fireUrl && meta(gi).detailsComplete)

const original = routes.get(catalogUrl)
routes.set(catalogUrl, page('gi', { entries: [{ ...fire, display_name: '新版旅人' }, water] }, 3))
await harvest([gi], false)
check('目录单独更新时保留旧详情并标记待刷新', level(fire.id) === 2 &&
  !meta(gi).detailsComplete && meta(gi).labels[fire.id].name === '新版旅人')
routes.set(catalogUrl, original)
await harvest([gi])
check('版本回滚时记录和索引都恢复到对应目录', JSON.parse(record(gi, fire.id)).display_name === fire.display_name &&
  meta(gi).labels[fire.id].name === fire.display_name && meta(gi).detailsComplete)

const before = record(gi, fire.id)
const previous = meta(gi)
for (const [reason, response, status] of [
  ['404', { ok: false, status: 404 }, 'absent'],
  ['403', { ok: false, status: 403 }, 'failed'],
  ['503', { ok: false, status: 503 }, 'failed'],
  ['重复 ID', page('gi', { entries: [fire, fire] }), 'failed'],
  ['空目录', page('gi', { entries: [] }), 'failed'],
  ['路径不符', page('gi', { entries: [{ ...fire, href: 'https://example.org/' }] }), 'failed'],
  ['非简中', page('gi', { entries: [water] }, 3, 'en'), 'failed']
]) {
  routes.set(catalogUrl, response)
  const [result] = await harvest([gi])
  const retained = meta(gi)
  check(`目录${reason} 时保留旧索引与记录`, result.status === status && equal(callbacks, [[gi.id, status]]) &&
    equal(retained.ids, previous.ids) && equal(retained.labels, previous.labels) && record(gi, fire.id) === before)
}

const weapon = CHANNEL_BY_ID.get('gachabase:gi:weapon')
const catalog = url('gi', '/weapons')
const blade = { id: 571, slug: 'sample', name: { text: 'Sample' }, search_data: 'English only' }
routes.set(catalog, page('gi', { entries: [blade] }))
const [wrong] = await harvest([weapon], false)
check('chs 目录整页英文时不落盘', wrong.status === 'unverified' && calls.length === 1 &&
  !fs.existsSync(recordDir(dataDir, weapon)))
const route = url('gi', '/weapons/571/sample')
routes.set(route, page('gi', { dto: { id: 571, name: { text: '样剑' }, rarity: 4 } }))
await harvest([weapon])
const good = record(weapon, 571)
check('开启详情后只从简中武器详情构建记录', meta(weapon).labels[571].name === '样剑' &&
  !good.includes('Sample') && !good.includes('English only'))
const refs = { weapon_types: { 1: { name: { text: '单手剑' } } } }
routes.set(route, page('gi', { dto: { ...blade, weapon_type_id: 1 }, refs }))
const [bad] = await harvest([weapon], true, 'full')
check('武器详情也返回英文时保留旧记录', bad.status === 'failed' && record(weapon, 571) === good)
routes.set(route, page('gi', { dto: { id: 571, name: null, weapon_type_id: 1 }, refs }))
const [noName] = await harvest([weapon])
check('未命名武器有简中类别时保留空名称，不用英文目录补名', noName.detailsComplete && meta(weapon).labels[571].name === '')

const book = CHANNEL_BY_ID.get('gachabase:hsr:book')
routes.set(url('hsr', '/items/books'), page('hsr', { entries: [{ id: 1, name: { text: '…' } }] }))
const [empty] = await harvest([book])
check('整页占位书名不写入，也不逐本请求', empty.status === 'unverified' && calls.length === 1)

const diff = CHANNEL_BY_ID.get('gachabase:zzz:diff')
const changes = url('zzz', '/changelog')
routes.set(changes, page('zzz', { revisions: [{ revision: { version: '1.0.1' } }] }))
await harvest([diff])
const snapshot = record(diff, '__index')
routes.set(changes, page('zzz', { revisions: [] }))
const [broken] = await harvest([diff])
check('缺失版本记录的单文件不能覆盖旧快照', broken.status === 'failed' && meta(diff).records === 1 &&
  record(diff, '__index') === snapshot)

finish()
