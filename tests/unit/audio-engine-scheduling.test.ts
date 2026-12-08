/**
 * 语音回答的播放排程：每段一到就紧接上一段排在时间轴上，接缝处不留空白；
 * 断档后重新起播先留一点余量（VOICE_PLAYBACK_LEAD_MS）；插话时排着的段全部停掉。
 * 2026-11-06 实案：以前等上一段 onended 再起播下一段，MOSS 48k 小块一秒十几个接缝，
 * 真 App 录音每秒 9–11 处空白，听着是电流音、断断续续。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AudioEngine } from '../../src/renderer/src/services/audio-engine'
import { VOICE_PLAYBACK_LEAD_MS } from '../../src/shared/voice-playback'

const LEAD = VOICE_PLAYBACK_LEAD_MS / 1000

class FakeSource {
  buffer: { duration: number } | null = null
  onended: (() => void) | null = null
  startedAt: number | null = null
  stopped = false
  connect(): void {}
  start(when = 0): void { this.startedAt = when }
  stop(): void { this.stopped = true }
}

class FakeContext {
  static last: FakeContext
  currentTime = 0
  destination = {}
  sources: FakeSource[] = []
  constructor(readonly options: { sampleRate: number }) { FakeContext.last = this }
  createBuffer(_channels: number, length: number, rate: number) {
    return { duration: length / rate, copyToChannel: () => undefined }
  }
  createBufferSource(): FakeSource {
    const source = new FakeSource()
    this.sources.push(source)
    return source
  }
  close(): void {}
}

/** 48k、指定毫秒数的一段 PCM16（base64） */
function chunk(ms: number): string {
  return Buffer.alloc((48000 * ms / 1000) * 2, 1).toString('base64')
}

beforeEach(() => {
  vi.stubGlobal('AudioContext', FakeContext)
})

describe('AudioEngine 播放排程', () => {
  it('第一段先留余量，后面各段首尾相接、没有空隙', () => {
    const engine = new AudioEngine({ sampleRate: 16000, outputSampleRate: 48000 })
    engine.playAudio(chunk(100))
    const ctx = FakeContext.last
    ctx.currentTime = 0.03 // 第二段晚到 30ms
    engine.playAudio(chunk(50))
    engine.playAudio(chunk(100))
    const starts = ctx.sources.map((s) => s.startedAt!)
    expect(starts[0]).toBeCloseTo(LEAD, 6)
    expect(starts[1]).toBeCloseTo(LEAD + 0.1, 6)
    expect(starts[2]).toBeCloseTo(LEAD + 0.15, 6)
  })

  it('全部播完以后再来的段，重新留余量起播', () => {
    const engine = new AudioEngine({ sampleRate: 16000, outputSampleRate: 48000 })
    engine.playAudio(chunk(100))
    const ctx = FakeContext.last
    ctx.currentTime = LEAD + 0.1
    ctx.sources[0].onended!()
    ctx.currentTime = 1
    engine.playAudio(chunk(100))
    expect(ctx.sources[1].startedAt).toBeCloseTo(1 + LEAD, 6)
  })

  it('插话时排着的段全部停掉，返回实际播到的毫秒数', () => {
    const engine = new AudioEngine({ sampleRate: 16000, outputSampleRate: 48000 })
    engine.beginAudioTurn()
    engine.playAudio(chunk(100))
    engine.playAudio(chunk(100))
    engine.playAudio(chunk(100))
    const ctx = FakeContext.last
    ctx.currentTime = LEAD + 0.1 // 第一段播完了
    ctx.sources[0].onended!()
    ctx.currentTime = LEAD + 0.14 // 第二段播了 40ms
    expect(engine.getAudioProgress().playedMs).toBeCloseTo(140, 3)
    expect(engine.flushPlayback()).toBe(140)
    expect(ctx.sources.map((s) => s.stopped)).toEqual([false, true, true])
    expect(engine.getAudioProgress()).toEqual({ playedMs: 0, receivedMs: 0 })
  })

  it('还在起播余量里就被打断，算作一点没播', () => {
    const engine = new AudioEngine({ sampleRate: 16000, outputSampleRate: 48000 })
    engine.playAudio(chunk(100))
    FakeContext.last.currentTime = LEAD / 2
    expect(engine.flushPlayback()).toBe(0)
  })
})
