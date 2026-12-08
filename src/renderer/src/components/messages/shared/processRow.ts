/**
 * 过程清单里"一步"的统一外形（工具 / 命令 / 交接 / 生成的文档共用）：
 * 左边一条细竖线，一行里依次是状态图标、名字、靠右的一句预览、指过去才出现的箭头；点开后内容挂在同一条竖线下面。
 * 以前这几种各长各的（带底色的卡、深色终端块、三个按钮的文件卡），同一张清单里像四个产品拼起来的。
 */
export const processRowCls =
  'w-full flex items-center gap-2 pl-3 pr-2 py-1.5 border-l border-border hover:bg-surface-50 dark:hover:bg-surface-100/50 rounded-r transition-colors text-left'

/** 同一个外形、但不能点的一行（只是一条记录：允许了什么、问了你什么）：没有悬停底色 */
export const processRowStaticCls = 'w-full flex items-center gap-2 pl-3 pr-2 py-1.5 border-l border-border text-left'

/** 点开后的内容：缩进一格，挂在标题行的竖线下面 */
export const processRowBodyCls = 'mt-1 ml-3 pl-3 pr-2 py-2 border-l border-border animate-fade-in'

/** 行里的名字 */
export const processRowLabelCls = 'text-chat-label font-medium text-surface-600 truncate'

/** 靠右的一句预览（结果的头几个字、大小、轮数） */
export const processRowPreviewCls = 'ml-auto text-chat-meta text-surface-400 truncate min-w-0 max-w-[45%]'

/** 箭头：平时隐身，指到这一行或键盘聚焦才出现；group 名由调用方给（group/tool、group/sub …） */
export const processRowChevronCls = 'w-3.5 h-3.5 text-surface-300 dark:text-surface-500 shrink-0 transition duration-200'
