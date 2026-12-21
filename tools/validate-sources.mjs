#!/usr/bin/env node
/**
 * 源监控：按范围完整重抓一遍，只记录每个频道的条数，并按统一口径给结论。
 *
 * 用法：
 *   node tools/validate-sources.mjs --scope runtime   # 每日：nanoka 全量 + 玉璃终局（= #图鉴更新 同口径）
 *   node tools/validate-sources.mjs --scope all       # 每周：全引擎 records-only（跳过 TextMap 大文件）
 *
 * 判定只有三条：
 *   🔴 退出码非 0 / 有频道 failed / 频道没写进台账 → exit 1
 *   🟡 有频道未验证或 0 条 → 仍 exit 0，只在摘要里标出来
 *   🟢 其余正常，条数照表记录（`absent` = 上游 404，属正常状态，单列不判红）
 *
 * 产物一律写临时目录（不落仓库、不进 git）；CI 里额外写 step summary 与 markdown 供建 issue。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(rootDir, 'src/cli.mjs')

/** 解析参数 */
function parseArgs (argv) {
  const args = { scope: 'runtime', dataDir: '', json: false, timeoutMs: 30 * 60 * 1000 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--scope') args.scope = argv[++i]
    else if (arg === '--data-dir') args.dataDir = argv[++i]
    else if (arg === '--json') args.json = true
    else if (arg === '--timeout-minutes') args.timeoutMs = Number(argv[++i]) * 60 * 1000
    else if (arg === '--help' || arg === '-h') {
      console.log('用法：node tools/validate-sources.mjs [--scope runtime|all] [--data-dir <dir>] [--json] [--timeout-minutes N]')
      process.exit(0)
    }
  }
  if (!['runtime', 'all'].includes(args.scope)) throw new Error(`未知 scope：${args.scope}`)
  return args
}

/** 消费方（Atlas-Plugin）停抓的频道：gi 深渊/危战，插件没有消费路径 */
export const CONSUMER_SKIP_IDS = new Set(['nanoka:gi:tower', 'nanoka:gi:leyline'])

/** 消费方的前瞻源：月亮网深渊/剧诗、强度研究院危战（超前层内容） */
export const CONSUMER_PREVIEW_IDS = ['lunaris:gi:tower', 'lunaris:gi:rolecombat', 'gensri:gi:stygian']

/** 消费方的口径辅助页：剧诗成长曲线、月亮网危战期表（5.7~6.4 期名兜底） */
export const CONSUMER_UTILITY_IDS = ['alioth:gi:grow-curves', 'lunaris:gi:leyline']

/**
 * 消费方运行期频道（= Atlas-Plugin `model/AtlasUpdater.js` 的 `runtimeChannelIds()`）
 *
 * 引擎不替消费者选源，但 `--scope runtime` 监控的就是消费方真正抓的那一批；
 * 两边口径必须一致——Atlas 的 `submodule-independence` 套件会拿本函数做对账。
 * @param {object[]} channels
 * @param {string[]} endgameIds
 * @returns {object[]}
 */
export function pickRuntimeChannels (channels, endgameIds) {
  return (Array.isArray(channels) ? channels : []).filter((channel) => {
    if (!channel?.id || CONSUMER_SKIP_IDS.has(channel.id)) return false
    if (channel.source === 'nanoka') return true
    if (channel.source === 'alioth' && (endgameIds || []).includes(channel.id)) return true
    return CONSUMER_PREVIEW_IDS.includes(channel.id) || CONSUMER_UTILITY_IDS.includes(channel.id)
  })
}

/**
 * 按范围挑频道
 * runtime = 消费方运行期口径（与 Atlas 的 `runtimeChannelIds()` 一致）；all = 全部频道，跳过 TextMap
 * @param {{scope: string}} args
 * @returns {Promise<object[]>}
 */
async function selectChannels ({ scope }) {
  const registry = await import(new URL('../src/sources/registry.mjs', import.meta.url).href)
  const { ALL_CHANNELS, ENDGAME_CHANNEL_IDS } = registry
  if (scope === 'all') return ALL_CHANNELS.filter((channel) => channel.kind !== 'text')
  return pickRuntimeChannels(ALL_CHANNELS, ENDGAME_CHANNEL_IDS)
}

/** 跑一次 CLI 完整抓取 */
function runScrape ({ channels, dataDir, timeoutMs }) {
  const startedAt = Date.now()
  const child = spawnSync(process.execPath, [
    cli, '--channels', channels.map((channel) => channel.id).join(','), '--mode', 'full', '--data-dir', dataDir
  ], { cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs })
  return {
    exit: child.status ?? 1,
    seconds: Math.round((Date.now() - startedAt) / 1000),
    interrupted: Boolean(child.error || child.signal)
  }
}

/** 读台账里的频道结果 */
function readManifest (dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'manifest.json'), 'utf8'))
  } catch {
    return null
  }
}

// 周报会直接发布为公开 Issue。只输出已知的错误分类，不透传响应正文或 URL。
function reasonOf (entry) {
  const error = String(entry.error || '')
  const http = error.match(/\bHTTP (?:HTTP )?([1-5]\d{2})\b/)
  if (entry.status === 'ok' && error) return http ? '部分条目失败 HTTP ' + http[1] : '部分条目失败'
  if (http) return 'HTTP ' + http[1]
  if (error.includes('timeout')) return '请求超时'
  if (error.includes('fetch failed')) return '网络请求失败'
  if (error.startsWith('chs 目录没有可验证的中文名称')) return '目录缺少可核实的简中名称'
  if (error === '未验证 ID 来源') return error
  if (entry.status === 'failed') return '抓取或解析失败'
  return ''
}

/** 台账在失败、缺席和未验证时会保留旧数据，旧条数不能计为本次采集量。 */
export function buildRows (channels, manifest) {
  const recorded = manifest?.channels || {}
  return channels.map(({ id }) => {
    const entry = recorded[id]
    if (!entry?.status) return { id, status: 'missing', records: 0, reason: '缺少频道结果' }
    const retained = ['failed', 'absent', 'unverified'].includes(entry.status)
    return {
      id,
      status: entry.status,
      records: retained ? 0 : Number(entry.records || 0),
      reason: reasonOf(entry),
      // 条目级错误只记录第一条，不能据此判断整份目录都被拒绝。
      ...(entry.status === 'failed' && entry.error === '目录失败 HTTP 403' && { catalogDenied: true })
    }
  })
}

/** CLI 非零退出、失败和缺失优先判红。上游明确返回 404 的 absent 单列。 */
export function verdictOf ({ exit, rows }) {
  const broken = rows.filter((row) => row.status === 'missing' || row.status === 'failed')
  const absent = rows.filter((row) => row.status === 'absent')
  const unverified = rows.filter((row) => row.status === 'unverified')
  const empty = rows.filter((row) => ['ok', 'skipped'].includes(row.status) && row.records === 0)
  const detail = { broken, empty, absent, unverified }
  if (exit !== 0 || broken.length) return { ...detail, level: 'red' }
  return { ...detail, level: unverified.length || empty.length ? 'yellow' : 'green' }
}

/** 只有明确拒绝访问时，和 fetchText 一样不重试。缺条目、CLI 异常或混合故障仍按原策略处理。 */
export function shouldRetry ({ exit, interrupted }, rows) {
  if (exit === 0) return false
  if (interrupted || rows.some(row => row.status === 'ok' && row.reason)) return true
  const { broken } = verdictOf({ exit, rows })
  return exit !== 1 || !broken.length || broken.some(row => !row.catalogDenied)
}

/** markdown 摘要（step summary / issue 正文共用） */
export function renderMarkdown ({ scope, result, rows, verdict, dataDir }) {
  const icon = { red: '🔴', yellow: '🟡', green: '🟢' }[verdict.level]
  const lines = [
    `${icon} **源监控（${scope}）** — 频道 ${rows.length}，条数合计 ${rows.reduce((sum, row) => sum + row.records, 0).toLocaleString()}，` +
      `CLI exit ${result.exit}，耗时 ${result.seconds}s`,
    '',
    `- 数据目录：\`${dataDir}\``,
    `- 完整重抓（\`--mode full\`，不带详情与图片）`
  ]
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env
  if (GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID) {
    const attempt = GITHUB_RUN_ATTEMPT ? '/attempts/' + GITHUB_RUN_ATTEMPT : ''
    lines.push(`- [本次运行](${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}${attempt})`)
  }
  if (verdict.broken.length) {
    lines.push(`- 异常频道：${verdict.broken.map(row => `\`${row.id}\`(${row.reason})`).join('、')}`)
    if (verdict.broken.some(row => row.catalogDenied)) {
      lines.push('- HTTP 403 表示该运行环境的请求被拒绝，尚未取得目录。请核对来源站的访问许可。')
    }
  }
  if (verdict.absent.length) lines.push(`- 上游 404（按 \`absent\` 记录，保留旧数据）：${verdict.absent.map((row) => `\`${row.id}\``).join('、')}`)
  if (verdict.unverified.length) lines.push(`- 未验证（保留旧数据）：${verdict.unverified.map((row) => `\`${row.id}\``).join('、')}`)
  if (verdict.empty.length) lines.push(`- 0 条频道：${verdict.empty.map((row) => `\`${row.id}\``).join('、')}`)
  lines.push('', '| 频道 | 状态 | 本轮条数 | 说明 |', '| --- | --- | --- | --- |')
  for (const row of rows) lines.push(`| \`${row.id}\` | ${row.status} | ${row.records} | ${row.reason} |`)
  return lines.join('\n')
}

/** 入口：跑一次完整重抓并输出结论 */
async function main () {
  const args = parseArgs(process.argv.slice(2))
  const channels = await selectChannels(args)
  if (!channels.length) throw new Error('没有选中任何频道')

  const dataDir = args.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'hes-monitor-'))
  fs.mkdirSync(dataDir, { recursive: true })

  console.log(`[monitor] scope=${args.scope} 频道 ${channels.length} 个，产物目录 ${dataDir}`)
  let result = runScrape({ channels, dataDir, timeoutMs: args.timeoutMs })
  let rows = buildRows(channels, readManifest(dataDir))
  if (shouldRetry(result, rows)) {
    console.log(`[monitor] 首轮失败（exit ${result.exit}），30 秒后重试一次`)
    await new Promise((resolve) => setTimeout(resolve, 30000))
    result = runScrape({ channels, dataDir, timeoutMs: args.timeoutMs })
    rows = buildRows(channels, readManifest(dataDir))
  }
  const verdict = verdictOf({ exit: result.exit, rows })
  const markdown = renderMarkdown({ scope: args.scope, result, rows, verdict, dataDir })
  const summary = {
    scope: args.scope,
    channels: rows.length,
    records: rows.reduce((sum, row) => sum + row.records, 0),
    exit: result.exit,
    seconds: result.seconds,
    level: verdict.level,
    broken: verdict.broken.map((row) => row.id),
    empty: verdict.empty.map((row) => row.id),
    absent: verdict.absent.map((row) => row.id),
    unverified: verdict.unverified.map((row) => row.id),
    rows
  }

  const outFile = path.join(os.tmpdir(), 'hesperides-monitor.json')
  fs.writeFileSync(outFile, JSON.stringify(summary, null, 2))
  const mdFile = path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'hesperides-monitor.md')
  fs.writeFileSync(mdFile, markdown + '\n')

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n')
  }

  console.log(markdown)
  console.log(`\n[monitor] 结论：${verdict.level}，结果 JSON：${outFile}`)
  if (args.json) console.log(JSON.stringify(summary, null, 2))
  process.exit(verdict.level === 'red' ? 1 : 0)
}

// 只在直接执行时跑；被套件 import 时只取纯函数（verdictOf），不触发抓取
const entry = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main().catch((error) => {
    console.error(`[monitor] 失败：${error?.message || error}`)
    process.exit(1)
  })
}
