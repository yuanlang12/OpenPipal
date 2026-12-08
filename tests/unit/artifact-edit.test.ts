/**
 * edit_artifact 一次改多处（src/main/artifact-edit.ts）。
 * 关心三件事：按顺序依次替换；没对上的跳过并逐条报回、其余照常生效；new_string 原样写入（不被当成替换记号）。
 */
import { describe, expect, it } from 'vitest'
import { applyArtifactEdits, collectArtifactEdits, describeArtifactEditFailures } from '../../src/main/artifact-edit'

const PAGE = [
  '<h1>家长会通知</h1>',
  '<p class="time">周五 18:30</p>',
  '<p class="room">教学楼 302</p>',
  '<li>议程</li>',
  '<li>议程</li>'
].join('\n')

describe('collectArtifactEdits', () => {
  it('edits 数组：这一轮要改的几处一次给全', () => {
    expect(collectArtifactEdits({ edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: '' }] }))
      .toEqual([{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: '' }])
  })

  it('顶层 old_string + new_string 仍然可用（只改一处时的简写），和 edits 同时给时排在前面', () => {
    expect(collectArtifactEdits({ old_string: 'a', new_string: 'b' })).toEqual([{ old_string: 'a', new_string: 'b' }])
    expect(collectArtifactEdits({ old_string: 'a', new_string: 'b', edits: [{ old_string: 'c', new_string: 'd' }] }).map(e => e.old_string))
      .toEqual(['a', 'c'])
  })

  it('缺一半的不算一处：只给 old_string 不会被当成「删掉这段」', () => {
    expect(collectArtifactEdits({ old_string: 'a' })).toEqual([])
    expect(collectArtifactEdits({ edits: [{ old_string: 'a' }, 'x', null] })).toEqual([])
    expect(collectArtifactEdits({})).toEqual([])
  })
})

describe('applyArtifactEdits', () => {
  it('几处一次改完', () => {
    const result = applyArtifactEdits(PAGE, [
      { old_string: '周五 18:30', new_string: '周六 9:00' },
      { old_string: '教学楼 302', new_string: '报告厅' }
    ])
    expect(result.applied).toBe(2)
    expect(result.failed).toEqual([])
    expect(result.content).toContain('周六 9:00')
    expect(result.content).toContain('报告厅')
  })

  it('按顺序依次替换：后一处看到的是前一处改完之后的内容', () => {
    const result = applyArtifactEdits(PAGE, [
      { old_string: '<h1>家长会通知</h1>', new_string: '<h1>家长会通知</h1>\n<h2>三年级二班</h2>' },
      { old_string: '<h2>三年级二班</h2>', new_string: '<h2>三年级（2）班</h2>' }
    ])
    expect(result.applied).toBe(2)
    expect(result.content).toContain('<h2>三年级（2）班</h2>')
  })

  it('没对上的跳过并报回，其余照常生效', () => {
    const result = applyArtifactEdits(PAGE, [
      { old_string: '周五 18:30', new_string: '周六 9:00' },
      { old_string: '这句话不在稿子里', new_string: 'x' },
      { old_string: '<li>议程</li>', new_string: '<li>答疑</li>' },
      { old_string: '教学楼 302', new_string: '报告厅' }
    ])
    expect(result.applied).toBe(2)
    expect(result.failed.map(f => [f.index, f.reason])).toEqual([[1, 'missing'], [2, 'ambiguous']])
    expect(result.content).toContain('周六 9:00')
    expect(result.content).toContain('报告厅')
    expect(result.content.match(/<li>议程<\/li>/g)).toHaveLength(2)
  })

  it('一处都没对上：内容原样', () => {
    const result = applyArtifactEdits(PAGE, [{ old_string: '不存在', new_string: 'x' }])
    expect(result.applied).toBe(0)
    expect(result.content).toBe(PAGE)
  })

  it("new_string 原样写入：里面的 $' $& $$ 不是替换记号", () => {
    const source = 'const label = OLD;\nconst tail = 1'
    const result = applyArtifactEdits(source, [{ old_string: 'OLD', new_string: "price + '$' + n + '$&' + '$$'" }])
    expect(result.content).toBe("const label = price + '$' + n + '$&' + '$$';\nconst tail = 1")
  })
})

describe('describeArtifactEditFailures', () => {
  it('只改一处时沿用原来的两句', () => {
    expect(describeArtifactEditFailures([{ index: 0, reason: 'missing', old_string: 'x' }], 1))
      .toBe('old_string 在当前内容中不存在（注意逐字一致，包括空白）。可先用 read_artifact 读取当前内容，复制精确片段后重试。')
    expect(describeArtifactEditFailures([{ index: 0, reason: 'ambiguous', old_string: 'x' }], 1))
      .toBe('old_string 出现了不止一次，不唯一——带上更多前后文再试。')
  })

  it('多处时逐条写明第几处、开头是什么', () => {
    const text = describeArtifactEditFailures([
      { index: 1, reason: 'missing', old_string: '这句话\n  不在稿子里' },
      { index: 2, reason: 'ambiguous', old_string: '<li>议程</li>' }
    ], 4)
    expect(text).toContain('第 2 处（这句话 不在稿子里）：old_string 在当前内容中不存在')
    expect(text).toContain('第 3 处（<li>议程</li>）：old_string 出现了不止一次')
    expect(text).toContain('read_artifact')
  })

  it('没有失败就没有话', () => {
    expect(describeArtifactEditFailures([], 3)).toBe('')
  })
})
