import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * 单测的临时目录都建在这一趟自己的文件夹里，跑完整个删掉。
 * 很多用例 mkdtemp 之后不收：2026-12-06 系统临时目录里攒了 18217 个 openpipal-* 文件夹、2.3G（最早的是一个月前的）。
 * 子进程启动时继承 TMPDIR，所以用例里的 os.tmpdir() 都落在这里；被强行中断的那一趟留下的，下一趟开头清掉。
 */
const PREFIX = 'openpipal-vitest-'
const STALE_MS = 6 * 60 * 60 * 1000

export default function setup(): () => void {
  const base = fs.realpathSync(os.tmpdir())
  for (const name of fs.readdirSync(base)) {
    if (!name.startsWith(PREFIX)) continue
    const dir = path.join(base, name)
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs > STALE_MS) fs.rmSync(dir, { recursive: true, force: true })
    } catch { /* 别的进程正在删，或已经没了 */ }
  }
  const root = fs.mkdtempSync(path.join(base, PREFIX))
  process.env.TMPDIR = root
  return () => fs.rmSync(root, { recursive: true, force: true })
}
