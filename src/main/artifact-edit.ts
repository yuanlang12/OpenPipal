/**
 * edit_artifact 的替换逻辑（纯函数，零 electron 依赖，供单测直接验证）。
 *
 * 一次调用可以改好几处（edits）。以前一次只能改一处：改 38 处就是 38 个模型来回，
 * 2026-11-21 实测一轮做视频的任务里光这些来回就占了十来分钟。
 *
 * 规则：
 *   - 按顺序依次替换，后一处看到的是前几处改完之后的内容；
 *   - 每一处的 old_string 都要在「当时的内容」里唯一命中；
 *   - 对不上的那几处跳过并逐条报回去，其余照常生效——模型只需重发没对上的，不用整批重来。
 */

export interface ArtifactEdit {
  old_string: string
  new_string: string
}

export interface ArtifactEditFailure {
  /** 这一处在清单里排第几（从 0 起） */
  index: number
  /** missing = 内容里找不到；ambiguous = 出现了不止一次 */
  reason: 'missing' | 'ambiguous'
  old_string: string
}

/** 把模型给的参数收成「要改的几处」：顶层的 old_string + new_string（只改一处时的简写）在前，edits 数组在后。 */
export function collectArtifactEdits(params: { edits?: unknown; old_string?: unknown; new_string?: unknown }): ArtifactEdit[] {
  const edits: ArtifactEdit[] = []
  const push = (candidate: unknown): void => {
    const { old_string, new_string } = (candidate ?? {}) as Record<string, unknown>
    if (typeof old_string === 'string' && typeof new_string === 'string') edits.push({ old_string, new_string })
  }
  push(params)
  if (Array.isArray(params.edits)) params.edits.forEach(push)
  return edits
}

export function applyArtifactEdits(content: string, edits: ArtifactEdit[]): { content: string; applied: number; failed: ArtifactEditFailure[] } {
  let next = content
  let applied = 0
  const failed: ArtifactEditFailure[] = []
  edits.forEach((edit, index) => {
    const first = next.indexOf(edit.old_string)
    if (first === -1) {
      failed.push({ index, reason: 'missing', old_string: edit.old_string })
      return
    }
    if (next.indexOf(edit.old_string, first + edit.old_string.length) !== -1) {
      failed.push({ index, reason: 'ambiguous', old_string: edit.old_string })
      return
    }
    // 按位置拼接，不用 String.replace：它会把 new_string 里的 $& $' $` $$ 当成替换记号
    // （实测：new_string 里一句 price + '$' + n，就把替换点之后的全文又插进来一遍）
    next = next.slice(0, first) + edit.new_string + next.slice(first + edit.old_string.length)
    applied += 1
  })
  return { content: next, applied, failed }
}

const MISSING = 'old_string 在当前内容中不存在（注意逐字一致，包括空白）'
const AMBIGUOUS = 'old_string 出现了不止一次，不唯一——带上更多前后文再试'
const READ_FIRST = '可先用 read_artifact 读取当前内容，复制精确片段后重试。'

/** 没对上的那几处，说给模型听。只改一处时沿用原来的那两句；多处时逐条写明是第几处、开头是什么。 */
export function describeArtifactEditFailures(failed: ArtifactEditFailure[], total: number): string {
  if (failed.length === 0) return ''
  if (total === 1) return failed[0].reason === 'missing' ? `${MISSING}。${READ_FIRST}` : `${AMBIGUOUS}。`
  const lines = failed.map(({ index, reason, old_string }) => {
    const head = old_string.replace(/\s+/g, ' ').trim()
    return `第 ${index + 1} 处（${head.length > 40 ? `${head.slice(0, 40)}…` : head}）：${reason === 'missing' ? MISSING : AMBIGUOUS}`
  })
  return `${lines.join('\n')}\n${failed.some(f => f.reason === 'missing') ? READ_FIRST : ''}`.trimEnd()
}
