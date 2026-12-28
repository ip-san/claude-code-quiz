/**
 * Electron Main Process
 *
 * 【このファイルの役割】
 * - BrowserWindow の作成と管理
 * - IPC ハンドラーの定義（Renderer プロセスとの通信）
 * - セキュリティ設定
 *
 * 【アーキテクチャ】
 * Main Process (このファイル) <-- IPC --> Preload Script <-- contextBridge --> Renderer Process
 *
 * 【セキュリティ方針】
 * Electron のセキュリティベストプラクティスに従い、以下を実装：
 * - nodeIntegration: false（Renderer で Node.js API を直接使用不可）
 * - contextIsolation: true（Preload と Renderer のコンテキストを分離）
 * - sandbox: true（Renderer プロセスをサンドボックス化）
 * - HTTPS のみ外部 URL を開く
 * - 新規ウィンドウの作成を禁止
 */

import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  Notification as ElectronNotification,
  ipcMain,
  nativeImage,
  net,
  shell,
} from 'electron'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { readFile, stat, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { classifyCliError } from '../src/infrastructure/recommend/classifyError'
import { mergeReasons } from '../src/infrastructure/recommend/mergeReasons'
import { findPlatformAssetUrl } from '../src/lib/findPlatformAssetUrl'
import { isNewerVersion } from '../src/lib/isNewerVersion'
import { electronLocale as loc } from './locale'
import { analyzeUsageFromContents, getCachedRecommendData } from './recommend-handlers'

/**
 * 【ハードウェアアクセラレーション無効化】
 *
 * GPU 関連の問題を回避するため。
 * 特に仮想環境や特定の GPU ドライバーでクラッシュすることがある。
 * クイズアプリでは高度なグラフィックス処理は不要なため、無効化しても問題ない。
 */
app.disableHardwareAcceleration()

let mainWindow: BrowserWindow | null = null

/**
 * Main プロセスのエラーを Renderer に転送して GA4 で観測する
 *
 * Main プロセスは Node.js なので window.dataLayer に直接書けない。
 * webContents.send() で Renderer に渡し、そちらの trackError() に流す。
 * Renderer 起動前のエラーは取りこぼすが、それは元々 silent だった分。
 */
function forwardMainErrorToRenderer(error: unknown, source: string): void {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`[main:${source}]`, error)
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('main-process-error', { message, source })
  }
}

process.on('uncaughtException', (error) => {
  forwardMainErrorToRenderer(error, 'main_uncaught_exception')
})

process.on('unhandledRejection', (reason) => {
  forwardMainErrorToRenderer(reason, 'main_unhandled_rejection')
})

/**
 * 開発/本番環境の判定
 *
 * 【判定ロジック】
 * - NODE_ENV が 'production' でない、または
 * - app.isPackaged が false（ビルドされていない状態）
 * の場合は開発モードとみなす
 */
// app.isPackaged が最も信頼性の高い判定方法
const isDev = !app.isPackaged

// パッケージ版 Electron は shell の PATH を継承しないため、
// claude CLI 等のユーザーインストール済み CLI を見つけられない。
// 一般的なインストールパスを補完する。
if (!isDev) {
  const isWin = process.platform === 'win32'
  const sep = isWin ? ';' : ':'
  const home = homedir()
  const extraPaths = isWin
    ? [
        join(home, 'AppData', 'Local', 'Programs', 'claude-code'),
        join(home, 'AppData', 'Roaming', 'npm'),
        join(home, '.local', 'bin'),
        'C:\\Program Files\\ClaudeCode',
      ]
    : [
        '/usr/local/bin',
        '/opt/homebrew/bin',
        join(home, '.local', 'bin'),
        join(home, '.npm-global', 'bin'),
        '/Applications/cmux.app/Contents/Resources/bin',
      ]
  const currentPath = process.env.PATH ?? ''
  const missing = extraPaths.filter((p) => !currentPath.includes(p))
  if (missing.length > 0) {
    process.env.PATH = `${currentPath}${sep}${missing.join(sep)}`
  }
}

/**
 * ASAR unpack されたファイルへのパス。
 * パッケージ版では scripts/, .claude/skills/, src/data/ が app.asar.unpacked/ に展開される。
 * 開発時は通常のプロジェクトルートを返す。
 */
function getUnpackedPath(): string {
  if (isDev) return join(__dirname, '..')
  return app.getAppPath().replace('app.asar', 'app.asar.unpacked')
}

// Notification icon — macOS uses the app bundle icon automatically,
// so only set icon on Windows/Linux to avoid double-icon display.
const notificationIcon =
  process.platform === 'darwin'
    ? undefined
    : join(isDev ? join(__dirname, '..') : app.getAppPath(), 'build', 'icon.png')

// 開発時のみ: CSP 警告を抑制（webRequest で CSP ヘッダーを設定済みだが、
// Electron 内部の sandbox_bundle チェックが先に走るため警告が出る。
// 本番ビルドでは自動的に表示されない）
if (isDev) {
  process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true'
}

function createWindow(): void {
  // アプリのルートパス（開発時は __dirname から、本番時は app.getAppPath() から）
  const appRoot = isDev ? join(__dirname, '..') : app.getAppPath()

  // アプリアイコンの設定（Windows は .ico、それ以外は .png）
  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png'
  const iconPath = join(appRoot, 'build', iconFile)
  const appIcon = nativeImage.createFromPath(iconPath)

  // macOS の Dock アイコンを設定
  if (process.platform === 'darwin' && app.dock && !appIcon.isEmpty()) {
    app.dock.setIcon(appIcon)
  }

  mainWindow = new BrowserWindow({
    width: 1000,
    height: 750,
    minWidth: 800,
    minHeight: 600,
    icon: appIcon.isEmpty() ? undefined : appIcon,
    webPreferences: {
      /**
       * 【重要】preload.cjs を指定
       *
       * .cjs 拡張子である理由は vite.config.ts のコメントを参照。
       * package.json の "type": "module" との競合を避けるため。
       */
      preload: join(appRoot, 'dist-electron', 'preload.cjs'),

      /**
       * 【セキュリティ設定】
       *
       * nodeIntegration: false
       *   - Renderer プロセスで require() や Node.js API を使用不可にする
       *   - XSS 攻撃があっても Node.js API にアクセスできない
       *
       * contextIsolation: true
       *   - Preload スクリプトと Renderer のグローバルオブジェクトを分離
       *   - window.electronAPI 経由でのみ通信可能
       *
       * sandbox: true
       *   - Renderer プロセスを Chromium のサンドボックス内で実行
       *   - ファイルシステムやプロセスへのアクセスを制限
       *
       * webSecurity: true
       *   - 同一オリジンポリシーを有効化
       *   - CORS 違反を防ぐ
       */
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
    backgroundColor: '#FAF9F5', // Claude ブランドカラー（クリーム系）
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    autoHideMenuBar: true, // Windows/Linux でメニューバーを自動非表示
    show: false, // 準備完了まで非表示（ちらつき防止）
  })

  // ウィンドウ準備完了後に表示（白い画面のちらつきを防ぐ）
  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  // CSP ヘッダーを設定（Electron Security Warning 対策）
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    const csp = isDev
      ? "default-src 'self'; script-src 'self' 'unsafe-inline' https://www.googletagmanager.com; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://localhost:* https://www.google-analytics.com https://analytics.google.com https://region1.google-analytics.com; img-src 'self' data: https://www.googletagmanager.com https://www.google-analytics.com"
      : "default-src 'self'; script-src 'self' https://www.googletagmanager.com; img-src 'self' https://www.googletagmanager.com https://www.google-analytics.com; connect-src 'self' https://www.google-analytics.com https://analytics.google.com https://region1.google-analytics.com; style-src 'self' 'unsafe-inline'"
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    })
  })

  // 開発/本番でロード元を切り替え
  if (isDev) {
    mainWindow.loadURL('http://localhost:5173')
    // DevTools を別ウィンドウで開く（デバッグ用）
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  } else {
    // 本番環境では app.getAppPath() を使用（ASAR でも正しく動作）
    mainWindow.loadFile(join(app.getAppPath(), 'dist', 'index.html'))
  }

  /**
   * 【セキュリティ】外部 URL へのナビゲーション防止
   *
   * 悪意のあるリンクで外部サイトに誘導されることを防ぐ。
   * 許可するのは開発サーバーとローカルファイルのみ。
   */
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('http://localhost:5173') && !url.startsWith('file://')) {
      event.preventDefault()
    }
  })

  /**
   * 【セキュリティ】新規ウィンドウ作成の禁止
   *
   * target="_blank" などで新しいウィンドウが開くことを防ぐ。
   * 外部リンクは shell.openExternal で既定ブラウザで開く。
   */
  mainWindow.webContents.setWindowOpenHandler(() => {
    return { action: 'deny' }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

// ============================================================
// IPC Handlers
// ============================================================
// Renderer プロセス（React アプリ）からの呼び出しを処理する
// Preload スクリプトの window.electronAPI 経由で呼び出される

/**
 * 外部 URL をシステムのデフォルトブラウザで開く
 *
 * 【セキュリティ】HTTPS のみ許可
 * HTTP や file:// プロトコルは拒否する。
 * これにより、悪意のあるローカルファイルへのアクセスを防ぐ。
 */
ipcMain.handle('open-external', async (_event, url: string): Promise<boolean> => {
  try {
    const parsedUrl = new URL(url)
    if (parsedUrl.protocol !== 'https:') {
      console.warn('Blocked non-HTTPS URL:', url)
      return false
    }
    await shell.openExternal(url)
    return true
  } catch {
    return false
  }
})

/**
 * クリップボードにテキストをコピー
 */
ipcMain.handle('copy-to-clipboard', async (_event, text: string): Promise<boolean> => {
  try {
    clipboard.writeText(text)
    return true
  } catch {
    return false
  }
})

/**
 * 学習進捗データのエクスポート
 *
 * ファイル名にはエクスポート日付を含める。
 */
ipcMain.handle('export-progress', async (_event, data: string): Promise<{ success: boolean; error?: string }> => {
  try {
    if (!mainWindow) {
      return { success: false, error: 'Window not available' }
    }

    const result = await dialog.showSaveDialog(mainWindow, {
      title: loc.export.progressTitle,
      defaultPath: `quiz-progress-${new Date().toISOString().split('T')[0]}.json`,
      filters: [{ name: 'JSON Files', extensions: ['json'] }],
    })

    if (result.canceled || !result.filePath) {
      return { success: false, error: 'cancelled' }
    }

    await writeFile(result.filePath, data, 'utf-8')
    return { success: true }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }
  }
})

/**
 * CSV ファイルのエクスポート
 *
 * BOM 付き UTF-8 で書き出すことで、Excel での日本語文字化けを防ぐ。
 */
ipcMain.handle(
  'export-csv',
  async (_event, data: string, defaultFilename: string): Promise<{ success: boolean; error?: string }> => {
    try {
      if (!mainWindow) {
        return { success: false, error: 'Window not available' }
      }

      const result = await dialog.showSaveDialog(mainWindow, {
        title: loc.export.csvTitle,
        defaultPath: defaultFilename,
        filters: [{ name: 'CSV Files', extensions: ['csv'] }],
      })

      if (result.canceled || !result.filePath) {
        return { success: false, error: 'cancelled' }
      }

      // BOM 付き UTF-8 で Excel 互換性を確保
      const bom = '\uFEFF'
      await writeFile(result.filePath, bom + data, 'utf-8')
      return { success: true }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  }
)

/**
 * 学習進捗データのインポート
 */
ipcMain.handle('import-progress', async (): Promise<{ success: boolean; data?: string; error?: string }> => {
  try {
    if (!mainWindow) {
      return { success: false, error: 'Window not available' }
    }

    const result = await dialog.showOpenDialog(mainWindow, {
      title: loc.export.importTitle,
      filters: [{ name: 'JSON Files', extensions: ['json'] }],
      properties: ['openFile'],
    })

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, error: 'cancelled' }
    }

    const filePath = result.filePaths[0]

    // ファイルサイズチェック（最大1MB）- 進捗データは小さいはず
    const MAX_PROGRESS_FILE_SIZE = 1 * 1024 * 1024 // 1MB
    const fileStats = await stat(filePath)
    if (fileStats.size > MAX_PROGRESS_FILE_SIZE) {
      return {
        success: false,
        error: loc.export.fileTooLarge(Math.round((fileStats.size / 1024) * 10) / 10),
      }
    }

    const content = await readFile(filePath, 'utf-8')

    return { success: true, data: content }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }
  }
})

// ============================================================
// Usage Analysis (Electron-only feature)
// ============================================================

interface UsageAnalysis {
  tools: Record<string, number>
  topics: { topic: string; hits: number }[]
  categoryScores: Record<string, number>
  recommendedIds: string[]
  sessionCount: number
  promptSamples: string[]
}

const CATEGORY_KEYWORDS: Record<string, string[]> = {
  memory: ['CLAUDE.md', 'claude.md', 'memory', 'MEMORY.md', '/memory', '/init', 'rules/', '@import'],
  skills: ['skill', 'SKILL.md', '/batch', '/loop', '/schedule', 'context: fork', 'frontmatter'],
  tools: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'WebFetch', 'tool_use'],
  commands: [
    '/compact',
    '/clear',
    '/resume',
    '/model',
    '/context',
    '/branch',
    '/voice',
    '/rewind',
    'claude -p',
    '--bare',
  ],
  extensions: ['MCP', 'mcp', 'hook', 'Hook', 'plugin', 'subagent', 'Agent', 'Chrome', 'Slack'],
  session: ['コンテキスト', 'token', 'compact', 'checkpoint', 'resume', 'session', 'fork', 'worktree', 'effort'],
  keyboard: ['Ctrl+', 'Shift+', 'Alt+', 'Esc', 'Tab', 'shortcut', 'vim', 'keybind'],
  bestpractices: ['plan mode', 'Plan', 'verify', 'test', 'review', 'IMPORTANT', 'best practice'],
}

const tk = loc.topicKeywords
const TOPIC_KEYWORDS: Record<string, string[]> = {
  [tk.claudeMd]: ['CLAUDE.md', '/init', 'ルール', '指示'],
  [tk.contextManagement]: ['コンテキスト', '/compact', '/clear', 'context', '圧縮'],
  MCP: ['MCP', 'mcp', 'ツール連携', 'stdio'],
  Hooks: ['hook', 'Hook', 'フック', 'PreToolUse', 'PostToolUse'],
  [tk.subagent]: ['subagent', 'サブエージェント', 'Agent', 'worktree', '並列'],
  Skills: ['skill', 'SKILL.md', 'スキル', 'frontmatter'],
  [tk.debug]: ['debug', 'デバッグ', 'エラー', 'error', 'バグ'],
  [tk.test]: ['test', 'テスト', 'vitest', 'playwright'],
  [tk.cicd]: ['CI', 'GitHub Actions', 'deploy', 'デプロイ'],
  [tk.security]: ['security', 'セキュリティ', 'permission', 'sandbox'],
  [tk.cost]: ['cost', 'コスト', '料金', 'effort'],
}

ipcMain.handle('analyze-usage', async (_event, daysBack: number): Promise<UsageAnalysis | null> => {
  try {
    const projectsDir = join(homedir(), '.claude', 'projects')
    const cutoff = Date.now() - daysBack * 24 * 60 * 60 * 1000

    // Find recent session files across all projects
    const sessionFiles: string[] = []
    for (const projDir of readdirSync(projectsDir)) {
      const projPath = join(projectsDir, projDir)
      try {
        for (const f of readdirSync(projPath)) {
          if (!f.endsWith('.jsonl')) continue
          const fPath = join(projPath, f)
          if (statSync(fPath).mtimeMs > cutoff) sessionFiles.push(fPath)
        }
      } catch {
        /* skip */
      }
    }

    if (sessionFiles.length === 0) return null

    // Read all session file contents
    const contents = sessionFiles.map((f) => readFileSync(f, 'utf8'))
    const result = analyzeUsageFromContents(contents, CATEGORY_KEYWORDS, TOPIC_KEYWORDS)

    return {
      ...result,
      recommendedIds: [], // Renderer will compute based on quiz data
    }
  } catch {
    return null
  }
})

// ============================================================
// AI-powered Recommendation (runs /recommend skill via Claude CLI)
// ============================================================

import type { ChildProcess } from 'child_process'

let recommendProc: ChildProcess | null = null

const errorMessages: Record<string, string> = {
  cli_not_found: loc.recommend.cliNotFound,
  auth_required: loc.recommend.authRequired,
  model_unavailable: loc.recommend.modelUnavailable,
  timeout: loc.recommend.timeout,
}

/** Pre-flight check: verify Claude CLI is installed, authenticated, and has model access */
ipcMain.handle('check-recommend-ready', async (): Promise<{ ready: boolean; error?: string }> => {
  try {
    const { execSync } = await import('child_process')
    // 1. Check CLI exists
    try {
      execSync('claude --version', { timeout: 5000, stdio: 'pipe' })
    } catch (e) {
      const errType = classifyCliError(e instanceof Error ? e.message : '')
      return { ready: false, error: errorMessages[errType] ?? loc.recommend.cliNotFound }
    }
    // 2. Check auth + model access with a minimal prompt
    try {
      execSync('claude -p "ping" --model haiku --output-format text', {
        timeout: 15_000,
        stdio: 'pipe',
        encoding: 'utf8',
      })
    } catch (e) {
      const errType = classifyCliError(e instanceof Error ? e.message : '')
      if (errType !== 'unknown') {
        return { ready: false, error: errorMessages[errType] }
      }
      // Unknown errors (network, etc.) — still allow attempt
    }
    return { ready: true }
  } catch {
    return { ready: false, error: loc.recommend.cliNotFound }
  }
})

ipcMain.handle('run-recommend-skill', async (): Promise<{ success: boolean; error?: string }> => {
  try {
    // Kill any existing recommend process (prevents duplicate runs on reload)
    if (recommendProc && !recommendProc.killed) {
      recommendProc.kill()
      recommendProc = null
    }

    // Use unpacked path so claude CLI can read .claude/skills/ and scripts/
    const projectDir = getUnpackedPath()

    // Clear previous reasons.json before running new skill (will be regenerated)
    try {
      const { unlink } = await import('fs/promises')
      await unlink(join(homedir(), '.claude-quiz-recommend', 'reasons.json'))
    } catch {
      // File may not exist
    }

    // Run claude CLI with the recommend skill
    // Try Opus first for deeper reasoning, fall back to Sonnet if unavailable
    const { spawn } = await import('child_process')
    const models = ['opus', 'sonnet']

    let skillStdout = ''

    const runWithModel = (model: string) =>
      new Promise<void>((resolve, reject) => {
        const proc = spawn('claude', ['-p', '/recommend', '--model', model], {
          cwd: projectDir,
          timeout: 300_000, // 5 minutes — skill needs time for AI analysis
          env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        recommendProc = proc
        let stdout = ''
        let stderr = ''
        proc.stdout?.on('data', (d: Buffer) => {
          stdout += d.toString()
        })
        proc.stderr?.on('data', (d: Buffer) => {
          stderr += d.toString()
        })
        proc.on('close', (code) => {
          if (proc === recommendProc) recommendProc = null
          if (code === 0) {
            skillStdout = stdout || stderr // claude -p may output to stderr
            resolve()
          } else if (code === 143 || code === null) reject(new Error(loc.recommend.timeout))
          else reject(new Error(stderr || `claude exited with code ${code}`))
        })
        proc.on('error', (err) => {
          if (proc === recommendProc) recommendProc = null
          reject(err)
        })
      })

    // Try Opus, fall back to Sonnet on failure
    try {
      await runWithModel(models[0])
    } catch (opusError) {
      const msg = opusError instanceof Error ? opusError.message : ''
      // Only fall back if Opus failed due to model availability, not timeout/cancel
      if (msg.includes(loc.recommend.timeout) || msg.includes('ENOENT') || msg.includes('not found')) throw opusError
      await runWithModel(models[1])
    }

    // Post-process: merge reasons from separate file or stdout into output
    // mergeReasons is statically imported at the top of the file
    const storeDir = join(homedir(), '.claude-quiz-recommend')
    const resultPath = join(storeDir, 'latest-recommend.json')
    const reasonsPath = join(storeDir, 'reasons.json')
    try {
      const result = JSON.parse(readFileSync(resultPath, 'utf8'))
      let reasonsJson: string | null = null
      try {
        reasonsJson = readFileSync(reasonsPath, 'utf8')
      } catch {
        // reasons.json not found
      }
      const { merged, source, result: mergedResult } = mergeReasons(result, reasonsJson, skillStdout)
      if (merged) {
        writeFileSync(resultPath, JSON.stringify(mergedResult, null, 2))
        console.log(`[recommend] Merged reasons from ${source}`)
      } else if (!result.reasons || Object.keys(result.reasons).length === 0) {
        // Lightweight retry: generate only reasons for existing IDs (rate limited: 1/hour)
        const retryKey = join(storeDir, '.retry-timestamp')
        let shouldRetry = true
        try {
          const lastRetry = Number(readFileSync(retryKey, 'utf8'))
          if (Date.now() - lastRetry < 3600_000) shouldRetry = false
        } catch {
          // No previous retry
        }
        if (!shouldRetry) {
          console.log('[recommend] Lightweight retry skipped (rate limited)')
          return { success: true, error: 'missing_reasons' }
        }
        try {
          writeFileSync(retryKey, String(Date.now()))
        } catch {
          /* non-critical */
        }
        console.log('[recommend] No reasons found, attempting lightweight retry...')
        try {
          const ids = result.ids as string[]
          const prompt = `以下のクイズ問題IDに対して、ユーザーの利用履歴(~/.claude-quiz-recommend/compressed-input.json)を読み、各問題を推薦する理由を生成してください。結果を~/.claude-quiz-recommend/reasons.jsonに書いてください。形式: {"reasons":{"ID":"理由"},"coachingMessage":"1行メッセージ"}\n\nIDs: ${ids.join(', ')}`
          const { spawn: spawnRetry } = await import('child_process')
          await new Promise<void>((resolve, reject) => {
            const proc = spawnRetry('claude', ['-p', prompt, '--model', 'haiku'], {
              cwd: projectDir,
              timeout: 60_000,
              env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
              stdio: 'ignore',
            })
            proc.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`exit ${c}`))))
            proc.on('error', reject)
          })
          // Read the generated reasons
          try {
            const retryReasons = readFileSync(reasonsPath, 'utf8')
            const retryMerge = mergeReasons(result, retryReasons, '')
            if (retryMerge.merged) {
              writeFileSync(resultPath, JSON.stringify(retryMerge.result, null, 2))
              console.log(`[recommend] Lightweight retry succeeded (${retryMerge.result.ids.length} reasons)`)
            } else {
              return { success: true, error: 'missing_reasons' }
            }
          } catch {
            return { success: true, error: 'missing_reasons' }
          }
        } catch (retryErr) {
          console.warn('[recommend] Lightweight retry failed:', retryErr)
          return { success: true, error: 'missing_reasons' }
        }
      }
    } catch (e) {
      console.error('[recommend] Post-process error:', e)
    }

    return { success: true }
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Unknown error'
    const errType = classifyCliError(msg)
    return { success: false, error: errorMessages[errType] ?? msg }
  }
})

ipcMain.handle('is-recommend-running', (): boolean => {
  return recommendProc !== null && !recommendProc.killed
})

ipcMain.handle('cancel-recommend', (): boolean => {
  if (recommendProc && !recommendProc.killed) {
    recommendProc.kill()
    recommendProc = null
    return true
  }
  return false
})

ipcMain.handle('clear-recommend-cache', async (): Promise<void> => {
  const { unlink } = await import('fs/promises')
  const storeDir = join(homedir(), '.claude-quiz-recommend')
  // Clear intermediate + final results so full pipeline re-runs
  // reasons.json is preserved — it survives cache clears so the next loadFromCache can still use it
  const filesToClear = ['latest-recommend.json', 'compressed-input.json', 'classified-prompts.json']
  await Promise.allSettled(filesToClear.map((f) => unlink(join(storeDir, f))))
})

ipcMain.handle(
  'export-learner-profile',
  async (
    _event,
    data: {
      patternHistory: unknown[]
      categoryProgress: Record<string, { accuracy: number; attemptedQuestions: number }>
      totalAttempts: number
      totalXp: number
      streakDays: number
    }
  ): Promise<void> => {
    try {
      const { writeFile, mkdir } = await import('fs/promises')
      const storeDir = join(homedir(), '.claude-quiz-recommend')
      await mkdir(storeDir, { recursive: true })
      await writeFile(join(storeDir, 'learner-profile.json'), JSON.stringify(data, null, 2))
    } catch {
      // Non-critical — skill works without it
    }
  }
)

ipcMain.handle(
  'run-opus-analysis',
  async (
    _event,
    trigger: 'initial' | 'monthly' | 'stagnation' | 'breakthrough' | 'mastery',
    context: string
  ): Promise<{ success: boolean; result?: string; error?: string }> => {
    try {
      const prompts: Record<string, string> = {
        initial: `あなたは学習コーチです。以下はユーザーの Claude Code 利用データと学習履歴です。

${context}

以下をJSON形式で回答してください:
{
  "learnerType": "ユーザーのAI活用タイプ（15文字以内）",
  "strengths": ["得意な分野1", "得意な分野2"],
  "gaps": ["不足している知識1", "不足している知識2"],
  "recommendedPath": ["最初に学ぶべきカテゴリ", "次に学ぶべきカテゴリ"],
  "coachingNote": "パーソナライズされた一言アドバイス"
}`,
        monthly: `あなたは月次レビューを行う学習コーチです。以下はユーザーの1ヶ月間の成長データです。

${context}

以下をJSON形式で回答してください:
{
  "progressSummary": "1ヶ月の成長要約（2文以内）",
  "adjustedPath": ["来月重点的に学ぶべきカテゴリ1", "カテゴリ2"],
  "coachingNote": "来月に向けた具体的なアドバイス（1文）"
}`,
        stagnation: `あなたは停滞を打破する学習コーチです。ユーザーは同じ非効率パターンが3回連続で検出されています。

${context}

以下をJSON形式で回答してください:
{
  "rootCause": "停滞の根本原因（1文）",
  "intervention": "具体的な介入提案（シナリオID or 問題IDを含む）",
  "motivationalNote": "ユーザーへの励まし（1文）"
}`,
        breakthrough: `あなたは学習分析の専門家です。ユーザーの実務パフォーマンスが急成長しました。以下のデータから因果関係を分析してください。

${context}

以下をJSON形式で回答してください:
{
  "causalAnalysis": "何が成長の原因か（クイズ学習と実務改善の因果関係を具体的に、2文以内）",
  "transferSuggestion": "この学習パターンを他のカテゴリにも応用する提案（1文）",
  "coachingNote": "ユーザーへの称賛と次のステップ（1文）"
}`,
        mastery: `あなたは学習コーチです。ユーザーがあるカテゴリを制覇（正答率90%超）しました。

${context}

以下をJSON形式で回答してください:
{
  "crossCategoryInsight": "このカテゴリの知識が他のカテゴリとどう関連するか（1文）",
  "nextChallenge": "次に挑戦すべきカテゴリとその理由（1文）",
  "suggestedQuestionIds": ["関連する別カテゴリの問題ID1", "問題ID2", "問題ID3"],
  "coachingNote": "制覇の称賛と次の目標（1文）"
}`,
      }

      const prompt = prompts[trigger]
      const { spawn } = await import('child_process')

      // Try Opus first, fall back to Sonnet if Opus is unavailable (e.g. plan doesn't include Opus)
      const models = ['opus', 'sonnet']
      let result = ''
      let usedModel = ''

      for (const model of models) {
        try {
          result = await new Promise<string>((resolve, reject) => {
            let stdout = ''
            const proc = spawn('claude', ['-p', prompt, '--model', model, '--output-format', 'text'], {
              cwd: getUnpackedPath(),
              timeout: 120_000,
              stdio: ['ignore', 'pipe', 'pipe'],
            })
            proc.stdout?.on('data', (d: Buffer) => {
              stdout += d.toString()
            })
            proc.on('close', (code) => {
              if (code === 0) resolve(stdout)
              else reject(new Error(`${model} exited with code ${code}`))
            })
            proc.on('error', reject)
          })
          usedModel = model
          break
        } catch {
          if (model === 'sonnet') throw new Error('Both opus and sonnet failed')
          // Opus failed — try Sonnet
        }
      }

      // Save result
      const { writeFile, mkdir } = await import('fs/promises')
      const storeDir = join(homedir(), '.claude-quiz-recommend')
      await mkdir(storeDir, { recursive: true })
      const outputFile =
        trigger === 'initial'
          ? 'learner-type.json'
          : `${usedModel}-${trigger}-${new Date().toISOString().slice(0, 10)}.json`
      const parsed = tryParseJSON(result)
      await writeFile(
        join(storeDir, outputFile),
        JSON.stringify({ ...parsed, trigger, model: usedModel, analyzedAt: new Date().toISOString() }, null, 2)
      )

      return { success: true, result }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }
)

function tryParseJSON(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text)
  } catch {
    const match = text.match(/\{[\s\S]*\}/)
    if (match) {
      try {
        return JSON.parse(match[0])
      } catch {
        return { raw: text }
      }
    }
    return { raw: text }
  }
}

ipcMain.handle('show-notification', (_event: unknown, title: string, body: string): void => {
  if (ElectronNotification.isSupported()) {
    new ElectronNotification({ title, body, icon: notificationIcon, silent: false }).show()
  }
  // System beep as fallback (macOS notification center may suppress Electron notifications)
  shell.beep()
})

// ============================================================
// Update Check (GitHub Releases)
// ============================================================

const GITHUB_REPO = 'ip-san/claude-code-quiz'
const GITHUB_API_LATEST = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`

let cachedUpdateCheck: UpdateCheckResult | null = null
let cachedUpdateCheckedAt = 0

// isNewerVersion は src/lib/isNewerVersion.ts に抽出済み

interface UpdateCheckResult {
  hasUpdate: boolean
  latestVersion: string | null
  releaseUrl: string | null
  downloadUrl: string | null
  forceUpdate: boolean
}

// findPlatformAssetUrl は src/lib/findPlatformAssetUrl.ts に抽出済み

ipcMain.handle('check-for-update', async (): Promise<UpdateCheckResult | null> => {
  const CACHE_TTL = 24 * 60 * 60 * 1000
  const currentVersion = app.getVersion()

  if (cachedUpdateCheck && Date.now() - cachedUpdateCheckedAt < CACHE_TTL) {
    return {
      ...cachedUpdateCheck,
      hasUpdate: cachedUpdateCheck.latestVersion
        ? isNewerVersion(cachedUpdateCheck.latestVersion, currentVersion)
        : false,
    }
  }

  try {
    const response = await net.fetch(GITHUB_API_LATEST, {
      headers: { 'User-Agent': `claude-code-quiz/${currentVersion}` },
    })
    if (!response.ok) return null

    const data = (await response.json()) as {
      tag_name: string
      html_url: string
      body?: string
      assets?: Array<{ name: string; browser_download_url: string }>
    }

    const downloadUrl = findPlatformAssetUrl(data.assets ?? [], process.platform, process.arch)
    // リリースノートに <!-- force-update --> マーカーがあれば強制更新
    const forceUpdate = !!data.body?.includes('<!-- force-update -->')

    cachedUpdateCheck = {
      hasUpdate: isNewerVersion(data.tag_name, currentVersion),
      latestVersion: data.tag_name,
      releaseUrl: data.html_url,
      downloadUrl,
      forceUpdate,
    }
    cachedUpdateCheckedAt = Date.now()

    return cachedUpdateCheck
  } catch {
    return null
  }
})

// ============================================================
// Hook Setup (global ~/.claude/settings.json)
// ============================================================

ipcMain.handle('setup-global-hooks', async (_event, remove: boolean): Promise<{ success: boolean; error?: string }> => {
  try {
    const claudeDir = join(homedir(), '.claude')
    const settingsPath = join(claudeDir, 'settings.json')
    const scriptPath = join(getUnpackedPath(), 'scripts', 'collect-session.mjs')
    const MARKER = 'claude-quiz-recommend'

    // Ensure .claude dir exists
    const { mkdirSync: mkdir } = await import('fs')
    mkdir(claudeDir, { recursive: true })

    let settings: Record<string, unknown> = {}
    if (existsSync(settingsPath)) {
      settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
    }

    const hooks = (settings.hooks ?? {}) as Record<string, unknown[]>

    const filterOurs = (arr: unknown[]) =>
      (arr ?? [])
        .map((entry: unknown) => {
          const e = entry as { hooks?: { _marker?: string }[] }
          if (e.hooks) {
            e.hooks = e.hooks.filter((h) => h._marker !== MARKER)
            return e.hooks.length > 0 ? e : null
          }
          return entry
        })
        .filter(Boolean)

    // Remove existing
    if (hooks.SessionStart) hooks.SessionStart = filterOurs(hooks.SessionStart)
    if (hooks.SessionEnd) hooks.SessionEnd = filterOurs(hooks.SessionEnd)

    if (!remove) {
      // Add hooks
      const startHook = {
        type: 'command',
        command: `node ${scriptPath} --scan-all-today`,
        timeout: 30,
        async: true,
        _marker: MARKER,
      }
      const endHook = { type: 'command', command: `node ${scriptPath}`, timeout: 30, async: true, _marker: MARKER }

      if (!hooks.SessionStart) hooks.SessionStart = []
      hooks.SessionStart.push({ hooks: [startHook] })
      if (!hooks.SessionEnd) hooks.SessionEnd = []
      hooks.SessionEnd.push({ hooks: [endHook] })
    }

    // Clean up empty arrays
    for (const key of Object.keys(hooks)) {
      if (Array.isArray(hooks[key]) && hooks[key].length === 0) delete hooks[key]
    }
    settings.hooks = Object.keys(hooks).length > 0 ? hooks : undefined
    if (!settings.hooks) delete settings.hooks

    const { writeFileSync: writeSync } = await import('fs')
    writeSync(settingsPath, JSON.stringify(settings, null, 2) + '\n')

    return { success: true }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
  }
})

ipcMain.handle('check-global-hooks', async (): Promise<boolean> => {
  try {
    const settingsPath = join(homedir(), '.claude', 'settings.json')
    const content = readFileSync(settingsPath, 'utf8')
    return content.includes('claude-quiz-recommend')
  } catch {
    return false
  }
})

// ============================================================
// Haiku Classification Results (from SessionEnd hook pipeline)
// ============================================================

ipcMain.handle(
  'get-classified-prompts',
  async (): Promise<{
    classifications: { id: number; intent: string; category: string; struggle: string; tip: string | null }[]
    summary: {
      intentClusters: { intent: string; promptIds: number[]; dominantStruggle: string; tip: string | null }[]
      categoryDistribution: Record<string, number>
      overallStruggles: { none: number; mild: number; strong: number }
    }
  } | null> => {
    try {
      const filePath = join(homedir(), '.claude-quiz-recommend', 'classified-prompts.json')
      const content = readFileSync(filePath, 'utf8')
      const data = JSON.parse(content)
      return { classifications: data.classifications ?? [], summary: data.summary ?? {} }
    } catch {
      return null
    }
  }
)

// ============================================================
// Haiku-powered Question Ranking (fallback when Sonnet cache unavailable)
// ============================================================

ipcMain.handle(
  'rank-questions-with-haiku',
  async (
    _event,
    args: { questions: { id: string; question: string; category: string }[]; userContext: string }
  ): Promise<string[] | null> => {
    const { questions, userContext } = args
    if (questions.length === 0) return null

    const prompt = `ユーザーの作業文脈と問題リストを見て、このユーザーにとって学習価値が高い順に問題IDを並べてください。
既に知っていそうな基礎的な内容は後ろに、まだ知らなそうな実践的な内容を前に。

## ユーザーの作業文脈
${userContext}

## 問題リスト
${JSON.stringify(questions.map((q) => ({ id: q.id, q: q.question.slice(0, 60) })))}

IDのみのJSON配列で返してください。説明不要。`

    try {
      const { execSync } = await import('child_process')
      const result = execSync(`claude -p ${JSON.stringify(prompt)} --model haiku --output-format json`, {
        timeout: 30_000,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let text = result
      try {
        const wrapper = JSON.parse(result)
        text = typeof wrapper === 'string' ? wrapper : wrapper.result || JSON.stringify(wrapper)
      } catch {
        /* raw text */
      }
      text = text.replace(/```json\s*/g, '').replace(/```\s*/g, '')
      const match = text.match(/\[[\s\S]*\]/)
      if (match) return JSON.parse(match[0])
      return null
    } catch {
      return null
    }
  }
)

// ============================================================
// Cached Recommendations (from SessionEnd hook)
// ============================================================

ipcMain.handle('get-cached-recommend', async () => {
  const storeDir = join(homedir(), '.claude-quiz-recommend')
  return getCachedRecommendData(storeDir, { readFileSync: (p, e) => readFileSync(p, e) })
})

// ============================================================
// Real-time Session Monitoring (proactive struggle detection)
// ============================================================

import { type FSWatcher, watch } from 'fs'

let sessionWatcher: FSWatcher | null = null
let lastAnalyzedSize = 0
let monitoringDebounce: ReturnType<typeof setTimeout> | null = null
const MONITOR_SETTINGS_FILE = join(homedir(), '.claude-quiz-recommend', 'monitor-settings.json')

function isMonitoringEnabled(): boolean {
  try {
    const settings = JSON.parse(readFileSync(MONITOR_SETTINGS_FILE, 'utf8'))
    return settings.enabled === true
  } catch {
    return false
  }
}

function findActiveSession(): string | null {
  const projectsDir = join(homedir(), '.claude', 'projects')
  const fiveMinAgo = Date.now() - 5 * 60 * 1000
  let newest = { path: '', mtime: 0 }

  try {
    for (const projDir of readdirSync(projectsDir)) {
      const projPath = join(projectsDir, projDir)
      try {
        for (const f of readdirSync(projPath)) {
          if (!f.endsWith('.jsonl')) continue
          const fPath = join(projPath, f)
          const mtime = statSync(fPath).mtimeMs
          if (mtime > fiveMinAgo && mtime > newest.mtime) {
            newest = { path: fPath, mtime }
          }
        }
      } catch {
        /* skip */
      }
    }
  } catch {
    /* skip */
  }

  return newest.path || null
}

async function analyzeActiveSession(filePath: string): Promise<void> {
  try {
    const currentSize = statSync(filePath).size
    if (currentSize === lastAnalyzedSize) return
    lastAnalyzedSize = currentSize

    // Count recent struggle indicators from the last portion of the file
    const content = readFileSync(filePath, 'utf8')
    const lines = content.split('\n').filter(Boolean).slice(-20)

    let userMessages = 0
    let errorCount = 0
    let sameTopicRepeat = 0
    const recentTexts: string[] = []

    for (const line of lines) {
      try {
        const j = JSON.parse(line)
        if (j.type === 'user' && j.message?.content) {
          const text =
            typeof j.message.content === 'string'
              ? j.message.content
              : j.message.content
                  .filter((c: { type: string }) => c.type === 'text')
                  .map((c: { text: string }) => c.text)
                  .join(' ')
          if (text.length > 10) {
            userMessages++
            recentTexts.push(text.slice(0, 50))
          }
        }
        // Count tool errors in assistant responses
        if (j.message?.role === 'assistant' && Array.isArray(j.message?.content)) {
          for (const c of j.message.content) {
            if (c.type === 'tool_result' && c.is_error) errorCount++
          }
        }
      } catch {
        /* skip */
      }
    }

    // Detect same-topic repetition in recent user messages
    if (recentTexts.length >= 3) {
      const last3 = recentTexts.slice(-3)
      // Simple check: if 2+ of last 3 messages share 50%+ of words
      const words = last3.map((t) => new Set(t.toLowerCase().split(/\s+/)))
      const overlap01 = [...words[0]].filter((w) => words[1].has(w)).length
      const overlap12 = [...words[1]].filter((w) => words[2].has(w)).length
      if (overlap01 >= Math.min(words[0].size, words[1].size) * 0.5) sameTopicRepeat++
      if (overlap12 >= Math.min(words[1].size, words[2].size) * 0.5) sameTopicRepeat++
    }

    // Trigger micro-recommendation if struggle detected
    const isStruggling = errorCount >= 2 || sameTopicRepeat >= 2 || (userMessages >= 8 && errorCount >= 1)

    if (isStruggling && ElectronNotification.isSupported()) {
      // Build context from recent user messages for Haiku
      const context = recentTexts.slice(-5).join('\n')

      // Try Haiku to identify what they're struggling with + find matching question
      let questionId: string | null = null
      let questionText = ''
      let tip = ''
      // Declared outside the try: the notification below reads it even when Haiku is unavailable
      let parsed: { struggle?: string; category?: string; tip?: string; notifyTitle?: string; notifyBody?: string } = {}

      try {
        const { execSync } = await import('child_process')
        const haikuPrompt = `ユーザーが Claude Code で苦戦しています。以下の直近のプロンプトから:
1. 何に困っているか（10文字以内）
2. 関連する Claude Code の機能カテゴリ: memory|skills|tools|commands|extensions|session|keyboard|bestpractices
3. 具体的な改善提案（15文字以内）
4. 通知タイトル（20文字以内、親しみやすく）
5. 通知本文（40文字以内、クイズで学べることを示唆）

プロンプト:
${context}

JSON形式で返してください: {"struggle":"...","category":"...","tip":"...","notifyTitle":"...","notifyBody":"..."}`

        const raw = execSync(`claude -p ${JSON.stringify(haikuPrompt)} --model haiku --output-format json`, {
          timeout: 15_000,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        try {
          const wrapper = JSON.parse(raw)
          const text = typeof wrapper === 'string' ? wrapper : wrapper.result || JSON.stringify(wrapper)
          const match = text
            .replace(/```json\s*/g, '')
            .replace(/```\s*/g, '')
            .match(/\{[\s\S]*\}/)
          if (match) parsed = JSON.parse(match[0])
        } catch {
          /* parse failed */
        }

        tip = parsed.tip || ''
        const category = parsed.category || ''

        // Find matching question from quiz data
        if (category) {
          const quizPath = join(getUnpackedPath(), 'src', 'data', 'quizzes.json')
          try {
            const quizData = JSON.parse(readFileSync(quizPath, 'utf8'))
            const candidates = quizData.quizzes
              .filter(
                (q: { category: string; difficulty: string }) => q.category === category && q.difficulty !== 'advanced'
              )
              .sort(() => Math.random() - 0.5)
              .slice(0, 1)
            if (candidates.length > 0) {
              questionId = candidates[0].id
              questionText = candidates[0].question.slice(0, 60)
            }
          } catch {
            /* quiz file not found */
          }
        }
      } catch {
        // Haiku unavailable — fall back to generic notification
      }

      // Build notification — prefer AI-generated text, fall back to generic
      const title = parsed.notifyTitle || (questionText ? loc.microQuiz.titleWithQuestion : loc.microQuiz.titleGeneric)
      const body = parsed.notifyBody
        ? `${parsed.notifyBody}${tip ? `\n💡 ${tip}` : ''}`
        : questionText
          ? `${questionText}...${tip ? `\n💡 ${tip}` : ''}`
          : loc.microQuiz.bodyFallback

      const notification = new ElectronNotification({ title, body, icon: notificationIcon, silent: true })
      notification.on('click', () => {
        const win = BrowserWindow.getAllWindows()[0]
        if (win) {
          win.show()
          win.focus()
          // Send specific question ID if available, otherwise open recommend section
          if (questionId) {
            win.webContents.send('start-micro-quiz', { questionId, tip })
          } else {
            win.webContents.send('open-recommend')
          }
        }
      })
      notification.show()
      // Don't notify again for 30 minutes
      stopSessionMonitor()
      setTimeout(
        () => {
          if (isMonitoringEnabled()) startSessionMonitor()
        },
        30 * 60 * 1000
      )
    }
  } catch {
    /* non-critical */
  }
}

function startSessionMonitor(): void {
  if (sessionWatcher) return

  const projectsDir = join(homedir(), '.claude', 'projects')
  try {
    sessionWatcher = watch(projectsDir, { recursive: true }, (_event, filename) => {
      if (!filename?.endsWith('.jsonl')) return
      // Debounce: wait 10s after last change before analyzing
      if (monitoringDebounce) clearTimeout(monitoringDebounce)
      monitoringDebounce = setTimeout(() => {
        const active = findActiveSession()
        if (active) analyzeActiveSession(active)
      }, 10_000)
    })
  } catch {
    /* watch not supported or permission denied */
  }
}

function stopSessionMonitor(): void {
  if (sessionWatcher) {
    sessionWatcher.close()
    sessionWatcher = null
  }
  if (monitoringDebounce) {
    clearTimeout(monitoringDebounce)
    monitoringDebounce = null
  }
  lastAnalyzedSize = 0
}

// IPC: Toggle monitoring
ipcMain.handle('set-realtime-monitoring', async (_event, enabled: boolean): Promise<void> => {
  const { mkdir } = await import('fs/promises')
  await mkdir(join(homedir(), '.claude-quiz-recommend'), { recursive: true })
  await writeFile(MONITOR_SETTINGS_FILE, JSON.stringify({ enabled }, null, 2))
  if (enabled) startSessionMonitor()
  else stopSessionMonitor()
})

ipcMain.handle('get-realtime-monitoring', (): boolean => {
  return isMonitoringEnabled()
})

// ============================================================
// App Lifecycle
// ============================================================

app.whenReady().then(() => {
  createWindow()
  // Start monitoring if enabled
  if (isMonitoringEnabled()) startSessionMonitor()
})

/**
 * 【macOS 対応】
 * macOS ではウィンドウを閉じてもアプリは終了しない（Dock に残る）。
 * Windows/Linux では全ウィンドウを閉じるとアプリを終了する。
 */
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

/**
 * 【macOS 対応】
 * Dock アイコンクリック時にウィンドウがなければ再作成する。
 */
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  }
})

/**
 * 【セキュリティ】全 WebContents に対するナビゲーション制限
 *
 * 新しく作成される WebContents（iframe 等）にも制限を適用する。
 */
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event, navigationUrl) => {
    const parsedUrl = new URL(navigationUrl)
    if (parsedUrl.protocol !== 'file:' && parsedUrl.origin !== 'http://localhost:5173') {
      event.preventDefault()
    }
  })
})
