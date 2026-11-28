// Frontend smoke test: opens frontend/index.html in headless Edge/Chrome with a fake IPC
// (tests/smoke/fixture.js, fictional data), walks every page, view, dialog and settings tab,
// and fails on any uncaught error, console error or missing screen.
//
//   node tests/smoke.mjs              (set CHROME_PATH to pick a browser)
import {spawn} from 'node:child_process'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const page = pathToFileURL(resolve(here, '../frontend/index.html')).href
const fixture = readFileSync(join(here, 'smoke/fixture.js'), 'utf8')

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
  ]
  const found = candidates.find(p => p && existsSync(p))
  if (!found) throw new Error('No Chrome/Edge found; set CHROME_PATH.')
  return found
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const profile = mkdtempSync(join(tmpdir(), 'pb-smoke-'))
const port = 9400 + Math.floor(Math.random() * 400)
const browser = spawn(findBrowser(), ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--allow-file-access-from-files', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], {stdio: 'ignore'})

let ws, id = 0
const waiting = new Map()
const problems = []
let scenario = ''

async function connect() {
  let targets
  for (let i = 0; i < 100 && !targets; i++) {
    try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json() } catch { await sleep(200) }
  }
  if (!targets) throw new Error('browser did not start')
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl)
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail })
  ws.onmessage = e => {
    const m = JSON.parse(e.data)
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); return }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails
      problems.push(`[${scenario}] uncaught: ${d.exception?.description || d.text} (${d.url || ''}:${d.lineNumber})`)
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      problems.push(`[${scenario}] console.error: ${m.params.args.map(a => a.value ?? a.description).join(' ')}`)
    }
  }
}

function send(method, params = {}) {
  return new Promise(r => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({id: i, method, params})) })
}

/** Runs `fn` (a function source) in the page and returns its value; throws page errors. */
async function run(fn, ...args) {
  const r = await send('Runtime.evaluate', {expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true})
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'evaluate failed')
  return r.result?.result?.value
}

const checks = []
function check(ok, what) {
  checks.push(what)
  if (!ok) problems.push(`[${scenario}] ${what}`)
}

let injected
async function open(options) {
  if (injected) await send('Page.removeScriptToEvaluateOnNewDocument', {identifier: injected})
  const r = await send('Page.addScriptToEvaluateOnNewDocument', {source: `window.__SMOKE__=${JSON.stringify(options)};try{localStorage.clear()}catch{}\n${fixture}`})
  injected = r.result.identifier
  await send('Page.navigate', {url: page})
  await sleep(1200)
}

// In-page helpers, passed as source so they run inside the page.
const shown = sel => { const e = document.querySelector(sel); return !!e && !e.hidden && e.getClientRects().length > 0 }
const text = sel => document.querySelector(sel)?.textContent?.trim() || ''
const clickText = (sel, label) => { const b = [...document.querySelectorAll(sel)].find(x => x.textContent.trim().startsWith(label)); if (!b) return false; b.click(); return true }
const helpers = `const shown=${shown};const text=${text};const clickText=${clickText};`
const inPage = body => `async () => { ${helpers} ${body} }`

async function main() {
  await connect()
  await send('Runtime.enable')
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', {width: 1280, height: 860, deviceScaleFactor: 1, mobile: false})

  scenario = 'welcome'
  await open({noVault: true})
  check(await run(inPage(`return shown('#welcome') && !shown('#shell')`)), 'welcome screen shows when no folder is open')

  scenario = 'pick user'
  await open({askOnStart: true})
  check(await run(inPage(`return document.querySelectorAll('#user-pick .user-card').length`)) === 3, 'start-up user picker lists 3 users')
  await run(inPage(`document.querySelectorAll('#user-pick .user-card')[1].click(); await new Promise(r => setTimeout(r, 600));`))
  check(await run(inPage(`return shown('#shell') && text('#user-name') === '雅婷'`)), 'picking a user opens their folder')

  scenario = 'main'
  await open({update: true})
  check(await run(inPage(`return shown('#shell') && text('#user-name') === '志明'`)), 'last folder opens on start')
  const views = {overview: '家庭保障總覽', policies: '保單清單', claims: '理賠', notes: '筆記', ai: ''}
  for (const [view, heading] of Object.entries(views)) {
    scenario = `page ${view}`
    const t = await run(inPage(`document.querySelector('[data-view=${view}]').click(); await new Promise(r => setTimeout(r, 400)); return document.querySelector('#main')?.innerText || ''`))
    check(t.length > 20 && t.includes(heading), `${view} page renders`)
  }

  scenario = 'policy views'
  await run(inPage(`document.querySelector('[data-view=policies]').click()`))
  for (const [label, sel] of [['大卡', '.policy-card'], ['小卡', '.mini-card'], ['清單', '.policy-table']]) {
    const ok = await run(inPage(`clickText('.segmented button', ${JSON.stringify(label)}); await new Promise(r => setTimeout(r, 300)); return document.querySelectorAll(${JSON.stringify(sel)}).length > 0`))
    check(ok, `${label} view shows ${sel}`)
  }

  scenario = 'policy drawer'
  const drawer = await run(inPage(`clickText('.segmented button', '小卡'); await new Promise(r => setTimeout(r, 200));
    const card = [...document.querySelectorAll('.mini-card')].find(c => c.textContent.includes('六年期')); card.click();
    await new Promise(r => setTimeout(r, 800));
    return {body: text('#drawer-body').length, chart: !!document.querySelector('.value-chart')}`))
  check(drawer.body > 20, 'policy drawer shows details')
  check(drawer.chart, 'policy value chart renders')

  scenario = 'new policy'
  check(await run(inPage(`document.querySelector('[data-view=policies]').click(); await new Promise(r => setTimeout(r, 200));
    clickText('button', '＋ 新增保單'); await new Promise(r => setTimeout(r, 300));
    const d = document.querySelector('#record-dialog'); const open = d.open; d.close(); return open`)), 'new policy dialog opens')

  scenario = 'notes'
  check(await run(inPage(`document.querySelector('[data-view=notes]').click(); await new Promise(r => setTimeout(r, 300));
    document.querySelector('.note-open')?.click(); await new Promise(r => setTimeout(r, 400));
    return !!document.querySelector('.note-area, .note-preview, .md-preview')`)), 'a note opens')

  scenario = 'ai'
  check(await run(inPage(`document.querySelector('[data-view=ai]').click(); await new Promise(r => setTimeout(r, 300));
    document.querySelector('.chat-open')?.click(); await new Promise(r => setTimeout(r, 400));
    return (document.querySelector('#main')?.innerText || '').includes('150 萬')`)), 'saved AI chat opens')
  check(await run(inPage(`document.querySelector('[data-view=policies]').click(); await new Promise(r => setTimeout(r, 200));
    clickText('.segmented button', '大卡'); await new Promise(r => setTimeout(r, 200));
    document.querySelector('.ask-ai').click(); await new Promise(r => setTimeout(r, 400));
    document.querySelector('.quick-q').click(); await new Promise(r => setTimeout(r, 600));
    const d = document.querySelector('#consent-dialog'); const open = d.open; if (open) d.close(); return open`)), 'asking AI shows the consent dialog first')

  scenario = 'settings'
  const tabs = await run(inPage(`document.querySelector('#open-settings').click(); await new Promise(r => setTimeout(r, 300));
    const out = [];
    for (const b of document.querySelectorAll('#settings-tabs button')) {
      b.click(); await new Promise(r => setTimeout(r, 350));
      out.push([b.textContent.trim(), (document.querySelector('#settings-pane')?.innerText || '').length]);
    }
    document.querySelector('#settings-dialog').close(); return out`))
  check(tabs.length >= 8, `settings has all tabs (${tabs.length})`)
  for (const [name, len] of tabs) check(len > 10, `settings tab「${name}」renders`)

  scenario = 'help'
  check(await run(inPage(`document.querySelector('#open-help').click(); await new Promise(r => setTimeout(r, 300));
    const d = document.querySelector('#settings-dialog'); const ok = d.open && (document.querySelector('#settings-pane')?.innerText || '').length > 50; d.close(); return ok`)), 'help opens')

  scenario = 'update notice'
  await sleep(4200) // the start-up update check waits 4 s
  check(await run(inPage(`return shown('#update-btn') && text('#update-btn').includes('9.9.10')`)), 'new version button appears')
  check(await run(inPage(`document.querySelector('#update-btn').click(); await new Promise(r => setTimeout(r, 400));
    return (document.querySelector('#settings-pane')?.innerText || '').includes('下載並更新')`)), 'update box offers install')

  scenario = 'user menu'
  check(await run(inPage(`document.querySelector('#settings-dialog').close(); document.querySelector('#user-switch').click(); await new Promise(r => setTimeout(r, 300));
    return document.querySelectorAll('.ctx-item').length >= 3`)), 'user menu lists users')

  scenario = 'dark theme'
  await send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: 'dark'}]})
  await open({})
  check(await run(inPage(`return getComputedStyle(document.body).backgroundColor !== 'rgb(250, 249, 245)'`)), 'dark theme applies')
}

let failed = false
try {
  await main()
} catch (e) {
  problems.push(`[${scenario}] ${e.message}`)
} finally {
  try { ws?.close() } catch {}
  browser.kill()
  await sleep(300)
  try { rmSync(profile, {recursive: true, force: true}) } catch {}
}
failed = problems.length > 0
console.log(`${checks.length} checks, ${problems.length} problems`)
for (const p of problems) console.log('  ✗ ' + p)
process.exit(failed ? 1 : 0)
