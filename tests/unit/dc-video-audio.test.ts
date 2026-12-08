/**
 * mp4 导出的声音（AudioSprite → 画布 data-openpipal-audio → ffmpeg 混音）：
 *   · 没有声音时 ffmpeg 参数与加声音之前逐个相同；
 *   · 声明 → 参数的拼法（多条、起始时间、音量、淡入淡出、offset、剪辑表）；
 *   · 素材只认本会话 uploads/ 里的音频文件（绝对路径、../、子文件夹、网址、软链、非音频一律拒，报中文）；
 *   · 本机装了 ffmpeg 时把拼出来的参数真跑一遍，量两段音各自从第几秒响起。
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync, spawnSync } from 'child_process'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-video-audio-'))
process.env.HOME = TMP

const {
  buildMp4FfmpegArgs,
  buildAudioFilter,
  parseAudioDecl,
  audioUploadName,
  stageAudioInputs,
  probeAudioInputs,
  AudioExportError
} = await import('../../src/main/dc-video-export')

const CONV = 'conv-video-audio'
const UPLOADS = path.join(TMP, '.openpipal', 'conversations', 'artifacts', CONV, 'uploads')
fs.mkdirSync(UPLOADS, { recursive: true })

/** 16-bit 单声道 PCM WAV：频率 freq、时长 secs */
function wav(freq: number, secs: number, rate = 8000): Buffer {
  const n = Math.round(secs * rate)
  const data = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 12000), i * 2)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}

/** 抓 AudioExportError 的 key 与文案 */
function failure(fn: () => unknown): { key: string; text: string } {
  try {
    fn()
  } catch (err: any) {
    expect(err).toBeInstanceOf(AudioExportError)
    return { key: err.payload.errorKey.split('.').pop(), text: err.message }
  }
  throw new Error('应当抛 AudioExportError')
}

const track = (over: Record<string, unknown> = {}) => ({
  src: 'uploads/a.wav', start: 0, end: 6, volume: 1, fadeIn: 0, fadeOut: 0, offset: 0, ...over
})

const PLAN = { fps: 30, framePattern: '/f/frame%05d.png', scaleW: 1280, scaleH: 720, outPath: '/o/x.mp4', durationSec: 6 }

describe('buildMp4FfmpegArgs · 没有声音', () => {
  // 加声音之前 dc-video-export.ts 里那份字面量参数，逐个照抄
  const BEFORE = ['-y', '-framerate', '30', '-i', '/f/frame%05d.png', '-vf', 'scale=1280:720', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '/o/x.mp4']

  it('没声明声音：参数与改动前逐个相同', () => {
    expect(buildMp4FfmpegArgs(PLAN)).toEqual(BEFORE)
    expect(buildMp4FfmpegArgs({ ...PLAN, audio: null })).toEqual(BEFORE)
  })

  it('声明了但没有一条能出声（全落在片尾）：同样走纯视频那条路', () => {
    const decl = { duration: 6, edl: null, tracks: [track({ start: 6, end: 6 })] }
    expect(buildMp4FfmpegArgs({ ...PLAN, audio: { inputs: ['/w/audio-0.wav'], decl } })).toEqual(BEFORE)
  })
})

describe('buildMp4FfmpegArgs · 有声音', () => {
  it('两条声音：各自截取、淡入淡出、音量、延后到起始秒，再不压音量地混在一起，补齐到成片时长', () => {
    const decl = {
      duration: 6,
      edl: null,
      tracks: [
        track({ src: 'uploads/voice.wav', start: 1, end: 6 }),
        track({ src: 'uploads/music.mp3', start: 3.5, end: 5.5, volume: 0.5, fadeIn: 0.2, fadeOut: 0.5, offset: 0.25 })
      ]
    }
    const args = buildMp4FfmpegArgs({ ...PLAN, audio: { inputs: ['/w/audio-0.wav', '/w/audio-1.mp3'], decl } })
    expect(args).toEqual([
      '-y', '-framerate', '30', '-i', '/f/frame%05d.png',
      '-i', '/w/audio-0.wav', '-i', '/w/audio-1.mp3',
      '-filter_complex',
      '[1:a]asetpts=PTS-STARTPTS,atrim=start=0:duration=5,asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,adelay=1000|1000[a0];' +
      '[2:a]asetpts=PTS-STARTPTS,atrim=start=0.25:duration=2,asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,' +
      'afade=t=in:st=0:d=0.2,afade=t=out:st=1.5:d=0.5,volume=0.5,adelay=3500|3500[a1];' +
      '[a0][a1]amix=inputs=2:duration=longest:normalize=0[mix];' +
      '[mix]apad,atrim=end=6[aout]',
      '-map', '0:v', '-map', '[aout]',
      '-vf', 'scale=1280:720', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k',
      '-movflags', '+faststart', '/o/x.mp4'
    ])
  })

  it('一条声音、从 0 秒起、原音量：不多插 amix / volume / adelay', () => {
    expect(buildAudioFilter([track()], 6, null, 6)).toBe(
      '[1:a]asetpts=PTS-STARTPTS,atrim=start=0:duration=6,asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a0];' +
      '[a0]apad,atrim=end=6[aout]'
    )
  })

  it('落在片尾之后的那条跳过，但输入序号仍与声明一一对应', () => {
    const g = buildAudioFilter([track({ start: 6, end: 6 }), track({ start: 2, end: 4 })], 6, null, 6)!
    expect(g.startsWith('[2:a]')).toBe(true)
    expect(g).not.toContain('[1:a]')
    expect(g).toContain('[a1]apad,atrim=end=6[aout]')
  })

  it('剪辑过（改倍速 / 删段）：在源时间轴上混完，按片段切开变速、删掉的段不要，再接起来', () => {
    const edl = [{ s: 0, e: 2, speed: 1 }, { s: 2, e: 4, speed: 4 }, { s: 4, e: 5, speed: 0 }, { s: 5, e: 6, speed: 0.5 }]
    // 输出时长 = 2 + 0.5 + 0 + 2 = 4.5
    expect(buildAudioFilter([track({ start: 1, end: 6 })], 6, edl, 4.5)).toBe(
      '[1:a]asetpts=PTS-STARTPTS,atrim=start=0:duration=5,asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,adelay=1000|1000[a0];' +
      '[a0]apad,atrim=end=6,asplit=3[e0][e1][e2];' +
      '[e0]atrim=start=0:end=2,asetpts=PTS-STARTPTS[p0];' +
      '[e1]atrim=start=2:end=4,asetpts=PTS-STARTPTS,atempo=2,atempo=2[p1];' + // 单级 atempo 只收 0.5–2，4× 串两级
      '[e2]atrim=start=5:end=6,asetpts=PTS-STARTPTS,atempo=0.5[p2];' +
      '[p0][p1][p2]concat=n=3:v=0:a=1[cut];' +
      '[cut]apad,atrim=end=4.5[aout]'
    )
  })

  it('恒等剪辑表（全速 1）不切段', () => {
    expect(buildAudioFilter([track()], 6, [{ s: 0, e: 6, speed: 1 }], 6)).not.toContain('asplit')
  })
})

describe('parseAudioDecl · 画布上的声音清单', () => {
  it('没有属性 / 一条都没有 → null（走纯视频的路）', () => {
    expect(parseAudioDecl(null)).toBe(null)
    expect(parseAudioDecl('')).toBe(null)
    expect(parseAudioDecl(JSON.stringify({ duration: 6, tracks: [] }))).toBe(null)
  })

  it('运行时写出的形状原样读回；编辑表可有可无', () => {
    const doc = { duration: 6, tracks: [track({ start: 1.5, volume: 0.3 })] }
    expect(parseAudioDecl(JSON.stringify(doc))).toEqual({ duration: 6, edl: null, tracks: [track({ start: 1.5, volume: 0.3 })] })
    const edl = [{ s: 0, e: 3, speed: 2 }, { s: 3, e: 6, speed: 1 }]
    expect(parseAudioDecl(JSON.stringify({ ...doc, edl }))?.edl).toEqual(edl)
  })

  it('读不懂就报错，不静默出一条没声音的片子', () => {
    const bad = [
      '{not json',
      JSON.stringify({ tracks: [track()] }), // 缺 duration
      JSON.stringify({ duration: 6, tracks: [{ src: 'uploads/a.wav', start: 0 }] }), // 缺字段
      JSON.stringify({ duration: 6, tracks: [track({ volume: 'loud' })] }),
      JSON.stringify({ duration: 6, tracks: [track()], edl: [{ s: 2, e: 1, speed: 1 }] })
    ]
    for (const raw of bad) {
      const f = failure(() => parseAudioDecl(raw))
      expect(f.key, raw).toBe('audioDeclUnreadable')
      expect(f.text).toMatch(/读不出动画里声明的声音/)
    }
  })
})

describe('audioUploadName · 只认本会话 uploads/ 里的音频', () => {
  it('uploads/<文件名>（可带 ./，中文、空格照收）', () => {
    expect(audioUploadName('uploads/voice.mp3')).toBe('voice.mp3')
    expect(audioUploadName('./uploads/配音 第一段.M4A')).toBe('配音 第一段.M4A')
    for (const ext of ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac']) {
      expect(audioUploadName(`uploads/x.${ext}`)).toBe(`x.${ext}`)
    }
  })

  it('绝对路径、../、子文件夹、网址、隐藏文件 → 路径不对', () => {
    for (const src of [
      '/Users/x/Music/a.mp3', '~/a.mp3', '../uploads/a.mp3', 'uploads/../a.mp3', 'uploads/../../etc/a.mp3',
      'uploads/sub/a.mp3', 'uploads\\a.mp3', 'file:///Users/x/a.mp3', 'https://example.com/a.mp3',
      'data:audio/mpeg;base64,AAAA', 'uploads/.a.mp3', 'uploads/', 'a.mp3', ''
    ]) {
      const f = failure(() => audioUploadName(src))
      expect(f.key, src).toBe('audioBadSrc')
      expect(f.text).toContain('只能写 uploads/文件名')
    }
  })

  it('扩展名不是音频 → 不是能用的音频格式（视频文件也不收）', () => {
    for (const src of ['uploads/a.txt', 'uploads/a.mp4', 'uploads/a.mov', 'uploads/a', 'uploads/a.png']) {
      const f = failure(() => audioUploadName(src))
      expect(f.key, src).toBe('audioNotAudio')
      expect(f.text).toContain(src)
    }
  })
})

describe('stageAudioInputs · 从本会话 uploads/ 拷进临时目录', () => {
  const work = fs.mkdtempSync(path.join(TMP, 'work-'))
  const tone = wav(440, 0.5)
  fs.writeFileSync(path.join(UPLOADS, 'tone.wav'), tone)
  const outside = path.join(TMP, 'outside.wav')
  fs.writeFileSync(outside, tone)
  fs.symlinkSync(outside, path.join(UPLOADS, 'link.wav'))

  it('每条声音一份拷贝，与声明一一对应，字节相同', () => {
    const files = stageAudioInputs([track({ src: 'uploads/tone.wav' }), track({ src: './uploads/tone.wav' })], CONV, work)
    expect(files).toEqual([path.join(work, 'audio-0.wav'), path.join(work, 'audio-1.wav')])
    for (const f of files) expect(fs.readFileSync(f).equals(tone)).toBe(true)
  })

  it('文件不在 / 是软链（指向素材目录外）→ 找不到，说清楚是哪个', () => {
    for (const src of ['uploads/gone.wav', 'uploads/link.wav']) {
      const f = failure(() => stageAudioInputs([track({ src })], CONV, work))
      expect(f.key, src).toBe('audioMissing')
      expect(f.text).toContain(src)
    }
  })

  it('路径不对的在读盘之前就拦下；找不到会话 → 没法读素材', () => {
    expect(failure(() => stageAudioInputs([track({ src: outside })], CONV, work)).key).toBe('audioBadSrc')
    expect(failure(() => stageAudioInputs([track({ src: 'uploads/tone.wav' })], undefined, work)).key).toBe('audioNoSession')
    expect(failure(() => stageAudioInputs([track({ src: 'uploads/tone.wav' })], '../evil', work)).key).toBe('audioMissing')
  })
})

const FFMPEG = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((p) => fs.existsSync(p))

describe.skipIf(!FFMPEG)('本机 ffmpeg 真跑（没装 ffmpeg 就跳过）', () => {
  const work = fs.mkdtempSync(path.join(TMP, 'ff-'))

  it('改名成 .mp3 的文本：截帧之前就报「不是真正的音频文件」', async () => {
    const fake = path.join(work, 'fake.mp3')
    fs.writeFileSync(fake, 'this is not audio\n')
    const real = path.join(work, 'real.wav')
    fs.writeFileSync(real, wav(440, 0.3))
    await expect(probeAudioInputs(FFMPEG!, [real], [track({ src: 'uploads/real.wav' })])).resolves.toBeUndefined()
    await expect(probeAudioInputs(FFMPEG!, [real, fake], [track({ src: 'uploads/real.wav' }), track({ src: 'uploads/fake.mp3' })]))
      .rejects.toMatchObject({ payload: { errorKey: 'artifacts.shell.export.errors.audioUnreadable' } })
  })

  it('拼出来的参数 ffmpeg 收得下：两段音各自从声明的那一秒响起，成片时长对', () => {
    // 3 秒 / 10fps 的纯色帧序列 + 300Hz 从 0.5s 起、2400Hz 从 1.5s 起（两个频率隔得够远，带通互不串音）
    execFileSync(FFMPEG!, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:r=10:d=3', path.join(work, 'frame%05d.png')])
    fs.writeFileSync(path.join(work, 'a.wav'), wav(300, 1))
    fs.writeFileSync(path.join(work, 'b.wav'), wav(2400, 1))
    const out = path.join(work, 'out.mp4')
    const decl = { duration: 3, edl: null, tracks: [track({ start: 0.5, end: 3 }), track({ src: 'uploads/b.wav', start: 1.5, end: 3, volume: 0.5 })] }
    execFileSync(FFMPEG!, buildMp4FfmpegArgs({
      fps: 10, framePattern: path.join(work, 'frame%05d.png'), scaleW: 64, scaleH: 48, outPath: out, durationSec: 3,
      audio: { inputs: [path.join(work, 'a.wav'), path.join(work, 'b.wav')], decl }
    }), { stdio: 'pipe' })
    const ffprobe = FFMPEG!.replace(/ffmpeg$/, 'ffprobe')
    const streams = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'json', out], { encoding: 'utf8' })).streams
    expect(streams.map((s: any) => s.codec_type).sort()).toEqual(['audio', 'video'])
    for (const s of streams) expect(Math.abs(Number(s.duration) - 3)).toBeLessThan(0.05)
    // 每个频段第一次不再安静的时刻 = 这段音的起点（silencedetect 的结果写在 stderr）
    const onset = (freq: number): number => {
      const r = spawnSync(FFMPEG!, ['-hide_banner', '-nostats', '-i', out, '-af', `bandpass=f=${freq}:width_type=q:w=10,silencedetect=noise=-30dB:d=0.1`, '-f', 'null', '-'], { encoding: 'utf8' })
      const m = /silence_end: ([0-9.]+)/.exec(String(r.stderr))
      return m ? Number(m[1]) : NaN
    }
    expect(Math.abs(onset(300) - 0.5)).toBeLessThan(0.05)
    expect(Math.abs(onset(2400) - 1.5)).toBeLessThan(0.05)
  })
})
