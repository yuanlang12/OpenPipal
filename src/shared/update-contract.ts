/**
 * 版本检查的跨进程契约。
 *
 * 放 shared 是因为渲染层不能 import src/main（tsconfig.web 的边界，也是对的边界）。
 * 契约里**没有 URL**：下载地址在渲染层写死，远端字段永远变不成一个能点的链接。
 */
export type UpdateCheckResult =
  | { status: 'up-to-date'; current: string }
  | { status: 'update-available'; current: string; latest: string }
  | { status: 'unavailable' }

/**
 * 「有新版本」提醒的状态（存在 config.json 的 updateNotice 里）。
 *   auto      —— 用户在「关于」里关掉自动检查时是 false；没写过就是开着
 *   checkedAt —— 上次后台查成功的时间；一天最多查一次靠它
 *   latest    —— 查到的比当前新的版本号；已是最新时不留
 *   seen      —— 用户已经在「关于」里看到过的那个版本号；看过就不再在设置入口上亮
 */
export interface UpdateNoticeState {
  auto?: boolean
  checkedAt?: number
  latest?: string
  seen?: string
}

/** 界面拿到的：要不要亮（亮的是哪个版本）、自动检查开没开 */
export interface UpdateNotice {
  latest: string | null
  auto: boolean
}
