import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { mod, checker, freshDir } from './_helper.mjs'

const { buildImageCandidates, collectRecordImageRefs, derivedImageRefs } = await import(mod('src/images/refs.mjs'))
const { localPathForUrl } = await import(mod('src/images/store.mjs'))
const { harvestChannelImages } = await import(mod('src/images/harvest.mjs'))
const { readPageImages, pickEntryImage } = await import(mod('src/images/index.mjs'))
const { recordDir } = await import(mod('src/core/paths.mjs'))
const { exportAll } = await import(mod('src/export/index.mjs'))
const { check, finish } = checker()
const source = 'gachabase'
const icons = {
  gi: 'https://cdn.gachabase.net/gi/assets/01bd1655584d890ceffd290891f24380.png',
  hsr: 'https://cdn.gachabase.net/hsr/assets/9418d6a3a92a32b09501bbd72f8f3571.png',
  zzz: 'https://cdn.gachabase.net/zzz/assets/3c9765a8e32d9ac058fa66c467970b02.png'
}
const extra = 'https://cdn.gachabase.net/hsr/assets/314f0d5742db61c712404382e83885cc.png'
const skill = 'https://cdn.gachabase.net/hsr/assets/5efb23d2d0de3125ccf56c22af83ab2e.png'
const audio = extra.replace('.png', '.ogg')
const record = {
  refs: { assets: { 1: { url: extra }, 2: { url: icons.hsr } } },
  detail: { refs: { assets: { 1: { url: extra }, 3: { url: skill }, 4: { url: audio } } } },
  icon: icons.hsr
}

async function run (name, test) {
  try { await test(); check(name, true) }
  catch (error) { check(name, false, error.message) }
}

await run('三游戏仅采用页面提供的原始图片地址，角色不派生额外图片', () => {
  for (const [game, url] of Object.entries(icons)) {
    assert.deepEqual(buildImageCandidates(game, source, 'character', url, 1, 'icon'), [url])
    assert.deepEqual(derivedImageRefs(game, source, 'character', 1, { icon: url }), [])
    assert.equal(localPathForUrl(url, 'image/png'), `images/${game}/assets/${path.basename(url)}`)
  }
})

await run('拒绝资源名、跨游戏、外站、静态导航、音频和无效图片地址', () => {
  for (const value of [
    'UI_AvatarIcon_Ayaka', '15778524524027300889', '<IconMap:Icon_Normal>', icons.gi, audio,
    extra.replace('https:', 'http:'), extra.replace('.net/', '.net.example/'),
    extra.replace('/assets/', '/static/'), extra.replace('/assets/', '/assets/../'),
    extra.replace('314f0d', 'invalid'), extra + '?size=1'
  ]) assert.deepEqual(buildImageCandidates('hsr', source, 'character', value, 1, 'icon'), [], value)
  assert.deepEqual(collectRecordImageRefs({
    gameId: 'zzz', source, pageKey: 'character', recordId: 1,
    record: { icon: '<IconMap:Icon_Normal>', refs: { assets: { 1: null } }, unrelated: icons.zzz }
  }), [])
  const avatarHosts = new Set(['static.nanoka.cc', 'api.lunaris.moe', 'img.alioth.wiki'])
  for (const name of ['nanoka', 'alioth', 'lunaris', 'gensri']) {
    const urls = buildImageCandidates('gi', name, 'character', 'UI_AvatarIcon_Ayaka', 1, 'icon')
    assert.ok(urls.length > 0, name)
    for (const url of urls) assert.ok(avatarHosts.has(new URL(url).hostname), url)
  }
})

await run('更新日志可直接使用顶层 assets，跳过非图片', () => {
  const refs = collectRecordImageRefs({
    gameId: 'hsr', source, pageKey: 'changelog', recordId: 'v1',
    record: { assets: { abc: { url: extra }, def: { url: audio } } }
  })
  assert.deepEqual(refs.map(ref => [ref.fieldPath, ref.candidates]), [['assets.abc.url', [extra]]])
})

await run('目录与详情按 URL 去重，主图优先导出，第二轮复用落盘文件', async () => {
  const dataDir = freshDir('gachabase-images')
  const channel = { id: 'gachabase:hsr:character', game: 'hsr', source, page: 'character', kind: 'page' }
  const dir = recordDir(dataDir, channel)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, '1001.json'), JSON.stringify(record))
  const entry = { ...channel, ids: ['1001'], status: 'ok', labels: { 1001: { name: '三月七' } } }
  fs.writeFileSync(path.join(dataDir, 'manifest.json'), JSON.stringify({ channels: { [channel.id]: entry } }))
  const calls = []
  const fetchImpl = async url => {
    calls.push(url)
    return { ok: true, status: 200, contentType: 'image/png', buffer: Buffer.from(url) }
  }
  await harvestChannelImages(channel, { dataDir, fetchImpl })
  assert.deepEqual(calls.sort(), [icons.hsr, extra, skill].sort())
  const page = await readPageImages(dataDir, { gameId: 'hsr', source, page: 'character' })
  assert.deepEqual(page[1001].map(ref => [ref.fieldPath, ref.remoteUrl]), [
    ['icon', icons.hsr], ['refs.assets.1.url', extra], ['detail.refs.assets.3.url', skill]
  ])
  const { index } = await exportAll(dataDir)
  const saved = index.games.hsr.sources.gachabase.pages.character.entries[1001]
  assert.equal(saved.imageCount, 3)
  assert.equal(fs.readFileSync(path.join(dataDir, saved.icon), 'utf8'), icons.hsr)
  const again = await harvestChannelImages(channel, { dataDir, fetchImpl })
  assert.equal(again.stats.reused, 3)
  assert.equal(calls.length, 3)
})
await run('缺少主图时仅统计材料等附图，其他源保留既有选图行为', () => {
  const ref = { source, fieldPath: 'detail.refs.assets.3.url', localPath: 'images/gi/assets/material.png' }
  assert.deepEqual(pickEntryImage([ref]), { imageCount: 1 })
  assert.deepEqual(pickEntryImage([{ ...ref, source: 'nanoka' }]), { imageCount: 1, icon: ref.localPath })
})
finish()
