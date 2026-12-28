import { execSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { askHaiku } from './askHaiku'

describe('askHaiku', () => {
  it('passes the prompt through stdin and keeps the command constant', () => {
    const exec = vi.fn(() => 'ok')

    expect(askHaiku(exec, 'こんにちは "$(id)"', 1000)).toBe('ok')
    expect(exec).toHaveBeenCalledWith(
      'claude -p --model haiku --output-format json',
      expect.objectContaining({ input: 'こんにちは "$(id)"', timeout: 1000 })
    )
  })

  // 実際のシェルで、偽の claude（標準入力をそのまま返す）を使って確かめる
  describe.skipIf(process.platform === 'win32')('with a real shell', () => {
    let dir: string

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'ask-haiku-'))
      writeFileSync(join(dir, 'claude'), '#!/bin/sh\ncat\n')
      chmodSync(join(dir, 'claude'), 0o755)
      vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH}`)
    })

    afterEach(() => {
      vi.unstubAllEnvs()
      rmSync(dir, { recursive: true, force: true })
    })

    it('does not execute shell syntax contained in the prompt', () => {
      const marker = join(dir, 'executed')
      const prompt = `\`touch ${marker}\` $(touch ${marker}) "; touch ${marker}; echo "\n2行目 $HOME`

      expect(askHaiku(execSync, prompt, 5000)).toBe(prompt)
      expect(existsSync(marker)).toBe(false)
    })
  })
})
