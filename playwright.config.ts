import { resolve } from 'path'
import { defineConfig, devices } from '@playwright/test'

/**
 * E2E 怎么跑得快（2026-11-29 实测，这台机器 4 个性能核 + 6 个能效核）：
 *
 * 1. 页面由一份**现打的静态包**提供，不再由 vite 开发服务器逐个模块现编现给——开发服务器是单线程，
 *    并行一开每条用例的开页时间翻倍。静态包和开发服务器是同一份 vite 配置、同样的开发模式
 *    （import.meta.env.DEV 为真，挂在它后面的测试钩子照旧在），打一次约 6 秒。
 *    每次 `npx playwright test` 都重打——不会测到上一次的代码，也不用再手动先起 5174。
 * 2. 文件之间并行、文件内部照旧一条条来（同一个文件里的真机用例共用端口和数据目录）。
 *    6 个 worker：2 → 4 → 6 → 8 → 10 实测墙钟 44 → 28 → 24 → 23 → 24 秒，6 以后只是互相抢核。
 *
 * 想对着开发服务器边改边跑单个文件：自己起一个，再用 E2E_BASE_URL 指过去（这时不打静态包）。
 * 多个 worktree 同时跑：用 E2E_PORT 各占一个端口——占住默认端口的可能是别的仓库副本，
 * 跑出来的绿是别人代码的绿，比红更危险（所以下面 reuseExistingServer 关着，端口被占直接报错）。
 */
const port = Number(process.env.E2E_PORT) || 5174
const externalBaseURL = process.env.E2E_BASE_URL
const staticDir = resolve(__dirname, '.e2e-renderer')
const vite = `npx vite %s --config src/renderer/vite.config.ts src/renderer --outDir ${JSON.stringify(staticDir)}`

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: Number(process.env.E2E_WORKERS) || 6,
  reporter: [
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
    ['list'] // 控制台实时输出
  ],
  webServer: externalBaseURL ? undefined : {
    command: [
      vite.replace('%s', 'build --mode development --emptyOutDir --minify false --logLevel error'),
      vite.replace('%s', `preview --port ${port} --strictPort`)
    ].join(' && '),
    env: { NODE_ENV: 'development' },
    url: `http://localhost:${port}`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'ignore',
    stderr: 'pipe'
  },
  use: {
    baseURL: externalBaseURL || `http://localhost:${port}`,
    trace: 'on-first-retry',
    screenshot: 'on',
    video: 'retain-on-failure',
    actionTimeout: 15000,
    navigationTimeout: 30000,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 420, height: 700 }, // 模拟 OpenPipal 侧栏窗口尺寸
      },
    },
  ],
})
