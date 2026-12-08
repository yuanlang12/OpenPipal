/**
 * 云电脑（v1 服务商 E2B Desktop）。
 * 目前只有设置页的「测试连接」：真开一台云电脑、截一张图、马上删掉，回报开机和截图耗时。
 * SDK 懒加载 —— 没点过测试的会话一行都不加载。
 */
import { getCloudComputerConfig } from './config-manager'

export type CloudComputerTestResult =
  | { ok: true; bootMs: number; screenshotMs: number }
  | { ok: false; errorKey: string; errorParams?: Record<string, string> }

/** 测试机的寿命上限：删除请求万一失败，E2B 到点也会自己回收，不会一直计费。 */
const TEST_SANDBOX_TIMEOUT_MS = 3 * 60_000

/** 错误文案里可能带请求细节，回给界面前抹掉 key 并截短。 */
function errorDetail(err: unknown, apiKey: string): string {
  const message = err instanceof Error ? err.message : String(err)
  return message.split(apiKey).join('***').slice(0, 200)
}

/**
 * apiKey 可传设置页里还没保存的临时值；不传则用已保存的配置。
 * 返回只有成败、耗时与 errorKey —— key 无论如何不回显。
 */
export async function testCloudComputerConnection(apiKey?: string): Promise<CloudComputerTestResult> {
  const key = (apiKey || '').trim() || getCloudComputerConfig().apiKey
  if (!key) return { ok: false, errorKey: 'settings.cloudComputer.errors.missingApiKey' }

  const { Sandbox, AuthenticationError, RateLimitError, TimeoutError } = await import('@e2b/desktop')
  let sandbox: Awaited<ReturnType<typeof Sandbox.create>> | undefined
  try {
    const bootStart = Date.now()
    sandbox = await Sandbox.create({ apiKey: key, timeoutMs: TEST_SANDBOX_TIMEOUT_MS })
    const bootMs = Date.now() - bootStart

    const shotStart = Date.now()
    const shot = await sandbox.screenshot()
    const screenshotMs = Date.now() - shotStart
    if (!shot.length) return { ok: false, errorKey: 'settings.cloudComputer.errors.emptyScreenshot' }

    return { ok: true, bootMs, screenshotMs }
  } catch (err) {
    console.warn('[cloud-computer] 测试连接失败:', errorDetail(err, key))
    if (err instanceof AuthenticationError) return { ok: false, errorKey: 'settings.cloudComputer.errors.auth' }
    if (err instanceof RateLimitError) return { ok: false, errorKey: 'settings.cloudComputer.errors.rateLimited' }
    if (err instanceof TimeoutError) return { ok: false, errorKey: 'settings.cloudComputer.errors.timeout' }
    return {
      ok: false,
      errorKey: 'settings.cloudComputer.errors.requestFailed',
      errorParams: { detail: errorDetail(err, key) }
    }
  } finally {
    if (sandbox) {
      await sandbox.kill().catch((err: unknown) => {
        console.warn('[cloud-computer] 删除测试云电脑失败，到时限会自动回收:', errorDetail(err, key))
      })
    }
  }
}
