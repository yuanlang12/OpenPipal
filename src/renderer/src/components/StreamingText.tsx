import { Markdown } from './shared/Markdown'

interface StreamingTextProps {
  content: string
}

/** 正在流出来的回答。光标由样式接在最后一段文字末尾（global.css 的 .op-streaming），不单独占一行。 */
export function StreamingText({ content }: StreamingTextProps) {
  return (
    <div className="prose-light sw-chat-prose op-streaming">
      <Markdown content={content} />
    </div>
  )
}
