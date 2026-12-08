/**
 * 语音回答断档后重新起播时，播放器先攒多久再出声（毫秒），用来吸收网络抖动。
 * MOSS 下行每块 50–100ms，到达间隔 p90 约 146ms（2026-11-06 实测）；不留余量就是放一块、等一下、再放一块。
 *
 * 两处必须是同一个数：渲染端播放器（audio-engine）按它排程；主进程替 MOSS 推算「哪段真播完了」
 * （moss-live-session 的 PlaybackAckClock）也按它算，否则回执会比用户真正听到的早。
 */
export const VOICE_PLAYBACK_LEAD_MS = 100
