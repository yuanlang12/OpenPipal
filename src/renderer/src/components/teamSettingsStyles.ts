/** 团队设置页里几种控件的样子（TeamInspector 和它里面的 TeamCloudRows 共用，免得两边各抄一份、暗色下对不上） */

/** 右侧下拉：两个下拉一样宽、左边缘对齐；名字太长时收起状态里截掉，展开看得全 */
export const SETTINGS_SELECT = 'w-48 min-w-0 max-w-[60%] shrink-0 rounded-md border border-surface-200 bg-surface-0 dark:bg-surface-50 px-2.5 py-1 text-sw-sm text-surface-700 focus:outline-none focus:border-brand-500 disabled:opacity-50'

/** 行尾的小按钮（暂停、归档、搬到云端电脑…） */
export const SETTINGS_BUTTON = 'shrink-0 px-3 py-1 rounded-md border border-surface-200 text-sw-sm text-surface-700 hover:bg-surface-50 disabled:opacity-40 transition-colors'

/** 文字按钮（编辑、保存、复制…） */
export const SETTINGS_TEXT_BUTTON = 'text-sw-sm text-brand-500 hover:text-brand-600 disabled:opacity-50'

/** 「取消」 */
export const SETTINGS_CANCEL = 'text-sw-sm text-surface-400 hover:text-surface-600'
