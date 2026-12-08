import { test, expect, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchIsolatedElectron } from './helpers'

/**
 * 语音回答「真的播出来」是什么样：真 App、真麦克风通道、真播放器。
 * - 麦克风：Chromium 的假设备，喂 say 合成的中文（前后补静音）；
 * - 服务：设置里选着的那家（linkRealConfig：App 自己读本机配置，脚本不打开它）；
 * - 录音：在播放那条音频图的出口挂一个旁路，把 AI 说话声的每个采样原样录下来（「思考中」提示音不录，
 *   它在用户插话后渐入，会被误当成没停播——2026-11-06 排查过）。
 * 量的是「卡顿」：语音中间突然掉成 0、又突然回来的短空白（0.5–50ms）——
 * 那是播放器两段之间没接上留下的，人耳听着就是电流音、断断续续。
 * 打断场景另外看：用户插话后扬声器是否立刻安静、是否回答了新问题。
 *   npx electron-vite build && OPENPIPAL_VOICE_PLAYBACK_LIVE=1 [OPENPIPAL_VOICE_SCENARIO=bargein] npx playwright test voice-playback-live
 * 录音和统计落 tests/artifacts/voice-playback-live/（OPENPIPAL_VOICE_OUT 可改，OPENPIPAL_VOICE_TAG 区分前后两次）。
 */
const ON = process.env.OPENPIPAL_VOICE_PLAYBACK_LIVE === '1'
const OUT = process.env.OPENPIPAL_VOICE_OUT || join(process.cwd(), 'tests', 'artifacts', 'voice-playback-live')
const TAG = process.env.OPENPIPAL_VOICE_TAG || 'run'
/** say 的 [[slnc 毫秒]] 插静音：开头等会话连上，结尾让麦克风一直在送（服务端要求静音也持续送） */
const SCENARIOS: Record<string, string> = {
  answer: '[[slnc 2000]]你好，请用三四句话介绍一下你自己，说得慢一点。[[slnc 30000]]',
  bargein: '[[slnc 2000]]给我讲一个关于小猫的长故事，讲得越详细越好。[[slnc 9000]]停一下，换个问题，一加一等于几？[[slnc 25000]]'
}
const SCENARIO = process.env.OPENPIPAL_VOICE_SCENARIO || 'answer'

function wav(samples: Int16Array, rate: number): Buffer {
  const body = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + body.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(body.length, 40)
  return Buffer.concat([h, body])
}

/** 在扬声器出口挂旁路：凡是接到 destination 的节点，同时接到一个只录不放的 ScriptProcessor；顺带记下语音事件 */
async function tapSpeaker(page: Page): Promise<void> {
  await page.evaluate(() => {
    const rec = { chunks: [] as Float32Array[], at: [] as number[], rms: [] as number[], rate: 0 }
    const taps = new WeakMap<BaseAudioContext, ScriptProcessorNode>()
    const connect = AudioNode.prototype.connect as (this: AudioNode, ...a: unknown[]) => unknown
    ;(AudioNode.prototype as unknown as { connect: unknown }).connect = function (this: AudioNode, dest: unknown, ...rest: unknown[]) {
      const result = connect.call(this, dest, ...rest)
      // 只录 AI 的说话声（直接接 destination 的 AudioBufferSource）；「思考中」提示音经 GainNode 接入，不算
      if (dest instanceof AudioDestinationNode && this instanceof AudioBufferSourceNode) {
        const ctx = dest.context
        let tap = taps.get(ctx)
        if (!tap) {
          tap = ctx.createScriptProcessor(4096, 1, 1)
          tap.onaudioprocess = (e) => {
            const block = new Float32Array(e.inputBuffer.getChannelData(0))
            rec.rate = ctx.sampleRate
            rec.at.push(performance.now())
            rec.rms.push(Math.sqrt(block.reduce((a, v) => a + v * v, 0) / block.length))
            rec.chunks.push(block)
          }
          connect.call(tap, ctx.destination)
          taps.set(ctx, tap)
        }
        connect.call(this, tap)
      }
      return result
    }
    const ev: Array<{ at: number; type: string; transcript?: string }> = []
    const w = window as unknown as {
      __rec: typeof rec
      __ev: typeof ev
      api: { onRealtimeEvent(cb: (e: { type: string; transcript?: string }) => void): void }
    }
    w.__rec = rec
    w.__ev = ev
    w.api.onRealtimeEvent((e) => ev.push({ at: performance.now(), type: e.type, transcript: e.transcript }))
  })
}

/** 语音中间的短空白：前后都在出声，中间 0.5–50ms 一下掉成精确的 0 */
function dropouts(x: Int16Array, rate: number): { count: number; speechSec: number; perSec: number } {
  const loud = (i: number) => Math.abs(x[i]) > 300
  let count = 0
  let speech = 0
  for (let i = 0; i < x.length; i++) if (loud(i)) speech++
  for (let i = 1; i < x.length; i++) {
    if (x[i] !== 0 || x[i - 1] === 0) continue
    let j = i
    while (j < x.length && x[j] === 0) j++
    const len = j - i
    if (len >= rate * 0.0005 && len <= rate * 0.05 && loud(i - 1) && j < x.length && loud(j)) count++
    i = j
  }
  const speechSec = speech / rate
  return { count, speechSec: Math.round(speechSec * 10) / 10, perSec: speechSec ? Math.round((count / speechSec) * 10) / 10 : 0 }
}

test.describe('语音回答的实际播放（真 App）', () => {
  test.skip(!ON, '设 OPENPIPAL_VOICE_PLAYBACK_LIVE=1 才跑')

  test(`录下扬声器要放的声音，数卡顿（${SCENARIO}）`, async () => {
    test.setTimeout(180_000)
    mkdirSync(OUT, { recursive: true })
    const work = mkdtempSync(join(tmpdir(), 'voice-playback-'))
    const mic = join(work, 'mic.wav')
    execFileSync('say', ['-v', 'Eddy (中文（中国大陆）)', '-o', mic, '--file-format=WAVE', '--data-format=LEI16@16000', SCENARIOS[SCENARIO]])
    const { app, dispose } = await launchIsolatedElectron({
      linkRealConfig: true,
      extraArgs: [
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${mic}%noloop`,
        '--autoplay-policy=no-user-gesture-required', '--disable-features=AudioServiceSandbox'
      ],
      env: { OPENPIPAL_HTTP_PORT: '3140' }
    })
    const log: string[] = []
    app.process().stdout?.on('data', d => log.push(`[main] ${String(d).trimEnd()}`))
    app.process().stderr?.on('data', d => log.push(`[main:err] ${String(d).trimEnd()}`))
    try {
      const page = await app.firstWindow()
      page.on('console', m => log.push(`[renderer:${m.type()}] ${m.text()}`))
      await page.waitForLoadState('domcontentloaded')
      const cfg = await page.evaluate(() => (window as unknown as { api: { getRealtimeConfig(): Promise<{ provider: string; hasKey: boolean }> } }).api.getRealtimeConfig())
      test.skip(!cfg.hasKey, '设置里的语音服务没有 key')
      await tapSpeaker(page)
      await page.locator('[data-testid="voice-inline-start"]').first().click()
      await page.waitForTimeout(SCENARIO === 'bargein' ? 45_000 : 30_000)
      await page.locator('[data-testid="voice-inline-hangup"]').first().click().catch(() => undefined)

      // Int16Array 由 Playwright 原样传回
      const { samples, rate, at, rms, ev } = await page.evaluate(() => {
        const w = window as unknown as {
          __rec: { chunks: Float32Array[]; at: number[]; rms: number[]; rate: number }
          __ev: Array<{ at: number; type: string; transcript?: string }>
        }
        const rec = w.__rec
        const out = new Int16Array(rec.chunks.reduce((a, c) => a + c.length, 0))
        let o = 0
        for (const c of rec.chunks) for (let i = 0; i < c.length; i++) out[o++] = Math.max(-32768, Math.min(32767, Math.round(c[i] * 32767)))
        return { samples: out, rate: rec.rate, at: rec.at, rms: rec.rms, ev: w.__ev }
      })
      writeFileSync(join(OUT, `${TAG}-${SCENARIO}-${cfg.provider}-speaker.wav`), wav(samples, rate))
      const gaps = dropouts(samples, rate)

      // 打断：从「服务端说用户开口了」往后 0.25–0.8 秒，扬声器最大音量
      const firstAudio = ev.find(e => e.type === 'response.audio.delta')?.at ?? Infinity
      const stopAt = ev.find(e => e.type === 'input_audio_buffer.speech_started' && e.at > firstAudio)?.at ?? Infinity
      const rmsAfterInterrupt = Math.max(0, ...rms.filter((_, k) => at[k] > stopAt + 250 && at[k] < stopAt + 800))
      const answerAfterInterrupt = ev.filter(e => e.type === 'response.audio_transcript.done' && e.at > stopAt).map(e => e.transcript ?? '')

      const stats = SCENARIO === 'bargein'
        ? { provider: cfg.provider, scenario: SCENARIO, rate, ...gaps, interrupted: stopAt < Infinity, rmsAfterInterrupt, answerAfterInterrupt }
        : { provider: cfg.provider, scenario: SCENARIO, rate, ...gaps }
      writeFileSync(join(OUT, `${TAG}-${SCENARIO}-${cfg.provider}-stats.json`), JSON.stringify(stats, null, 2))
      console.log(`[voice-playback] ${TAG}`, JSON.stringify(stats))
      expect(gaps.speechSec, '扬声器上没录到回答').toBeGreaterThan(1)
      if (SCENARIO === 'bargein') {
        expect(stopAt < Infinity, '没等到插话').toBe(true)
        expect(rmsAfterInterrupt, '插话后扬声器没有停').toBeLessThan(0.01)
        expect(answerAfterInterrupt.some(t => /二|2|两/.test(t)), '插话后没回答新问题').toBe(true)
      }
    } finally {
      writeFileSync(join(OUT, `${TAG}-${SCENARIO}-log.txt`), log.filter(l => /realtime|voice|moss|audio|getusermedia|notallowed|error/i.test(l)).join('\n'))
      await dispose()
      rmSync(work, { recursive: true, force: true })
    }
  })
})
