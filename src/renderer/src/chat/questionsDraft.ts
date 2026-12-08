/**
 * 问卷答到一半的内容，按对话存在内存里（不落盘）。
 *
 * 问卷页会被卸掉重挂：题目从「生成中」到「定稿」换了一个标签页、用户把面板关了又打开、
 * 窄窗里回对话看一眼再回来——已经点的选项不能丢。交卷，或者换了一份问卷，才清。
 *
 * 纯模块，不读 store；单测在 tests/unit/questions-draft.test.ts。
 */
import type { FileAttachmentData } from '../types'

export interface QuestionsDraft {
  /** 你动过的答案（按题 id） */
  values: Record<string, unknown>
  /** 「其他」里自己填的字（按题 id） */
  otherText: Record<string, string>
  /** 题内上传位里的图片 / 文件（按题 id） */
  images: Record<string, string[]>
  files: Record<string, FileAttachmentData[]>
}

/** artifactId 为 null = 题目还在生成（那时还没有编号） */
const drafts = new Map<string, { artifactId: string | null; draft: QuestionsDraft }>()

const emptyDraft = (): QuestionsDraft => ({ values: {}, otherText: {}, images: {}, files: {} })

/**
 * 取这条对话当前这份问卷的草稿；不是同一份就从头开始。
 * 同一份 = 编号相同，或者先前「生成中」的那份现在定稿了（刚拿到编号）。
 */
export function questionsDraftFor(conversationId: string, artifactId: string | null): QuestionsDraft {
  const held = drafts.get(conversationId)
  if (held && (held.artifactId === artifactId || held.artifactId === null)) {
    held.artifactId = artifactId
    return held.draft
  }
  const draft = emptyDraft()
  drafts.set(conversationId, { artifactId, draft })
  return draft
}

export function saveQuestionsDraft(conversationId: string, draft: QuestionsDraft): void {
  const held = drafts.get(conversationId)
  if (held) held.draft = draft
}

export function clearQuestionsDraft(conversationId: string): void {
  drafts.delete(conversationId)
}
