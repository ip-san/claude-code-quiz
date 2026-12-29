/**
 * claude CLI に Haiku でプロンプトを渡し、標準出力を返す。
 *
 * コマンドは固定文字列にし、プロンプトは必ず標準入力で渡す。プロンプトにはユーザーの
 * 入力文が含まれるため、コマンドラインに埋め込むと `...` や $(...) がシェルに実行される
 * （JSON.stringify の二重引用符では防げない）。
 * シェル経由の起動は、Windows の claude.cmd を解決するために残している。
 */

const COMMAND = 'claude -p --model haiku --output-format json'

type ExecSync = (
  command: string,
  options: { input: string; timeout: number; encoding: 'utf8'; stdio: ['pipe', 'pipe', 'pipe'] }
) => string

export function askHaiku(execSync: ExecSync, prompt: string, timeout: number): string {
  return execSync(COMMAND, { input: prompt, timeout, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
}
