/**
 * パッケージ済みデスクトップ版の起動確認。
 *
 * release/ の展開済みアプリを空のデータフォルダで起動し、画面と preload API が
 * 読み込まれることを確かめる。利用者のデータには触れない。
 *
 * 使い方: node e2e/desktop-smoke.mjs（先に bun run build）
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from '@playwright/test'

const PORT = 9378
const mac = 'Claude Code Quiz.app/Contents/MacOS/Claude Code Quiz'
const candidates = {
  darwin: [`mac-arm64/${mac}`, `mac/${mac}`],
  win32: ['win-unpacked/Claude Code Quiz.exe'],
  linux: ['linux-unpacked/claude-code-quiz'],
}[process.platform]
const binary = candidates?.map((p) => join('release', p)).find(existsSync)
if (!binary) throw new Error(`No packaged app found for ${process.platform} in release/`)

const app = spawn(
  binary,
  [
    `--user-data-dir=${mkdtempSync(join(tmpdir(), 'quiz-smoke-'))}`,
    `--remote-debugging-port=${PORT}`,
    // CI の Linux には Electron の setuid sandbox が無い
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
  ],
  { stdio: 'inherit' }
)

try {
  let browser
  for (let i = 0; i < 60 && !browser; i++) {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => undefined)
    if (!browser) await sleep(500)
  }
  if (!browser) throw new Error('The app did not start within 30 seconds')

  const context = browser.contexts()[0]
  const page = context.pages()[0] ?? (await context.waitForEvent('page', { timeout: 15_000 }))
  await page.locator('button').first().waitFor({ timeout: 15_000 })
  const apiCount = await page.evaluate(() => Object.keys(window.electronAPI ?? {}).length)
  if (apiCount === 0) throw new Error('The preload API is missing')
  console.log(`OK: ${binary} started (${apiCount} preload APIs)`)
} finally {
  app.kill()
}
process.exit(0)
