/**
 * 本发行版不含默认之外的实时语音通道。
 *
 * 发行裁剪脚本（scripts/make-open-source-cut.mjs）把本文件换成空实现，
 * 用到它的地方因此一行不用改。
 */
export interface OptionalVoicePreset {
  name: { zh: string; en: string }
  keyPlaceholder: { zh: string; en: string }
  baseUrl: string
  modelPlaceholder: string
}

export const OPTIONAL_VOICE_PRESETS: Record<string, OptionalVoicePreset> = {}
