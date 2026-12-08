/**
 * 本发行版不含默认之外的实时语音通道。
 *
 * 发行裁剪脚本（scripts/make-open-source-cut.mjs）把本文件换成空实现，
 * 用到它的地方因此一行不用改。
 */
import type { VoiceConfig } from './config-manager'
import type { OptionalVoiceChannel } from './realtime-session'

export function optionalVoiceChannel(_config: Pick<VoiceConfig, 'provider'>): OptionalVoiceChannel | null {
  return null
}
