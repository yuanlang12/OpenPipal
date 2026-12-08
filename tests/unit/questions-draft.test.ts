import { describe, expect, it } from 'vitest'
import { clearQuestionsDraft, questionsDraftFor, saveQuestionsDraft } from '../../src/renderer/src/chat/questionsDraft'

const answered = (value: string) => ({ values: { tone: value }, otherText: {}, images: {}, files: {} })

describe('问卷草稿：页面卸掉重挂，先前点的不丢', () => {
  it('同一份问卷重新打开（面板关了又开）拿回原来的答案', () => {
    questionsDraftFor('c1', 'questions-1')
    saveQuestionsDraft('c1', answered('活泼'))
    expect(questionsDraftFor('c1', 'questions-1').values).toEqual({ tone: '活泼' })
  })

  it('题目还在生成时点的选项，定稿（拿到编号）后还在；之后按编号认', () => {
    questionsDraftFor('c2', null)
    saveQuestionsDraft('c2', answered('沉稳'))
    expect(questionsDraftFor('c2', null).values).toEqual({ tone: '沉稳' })
    expect(questionsDraftFor('c2', 'questions-2').values).toEqual({ tone: '沉稳' })
    expect(questionsDraftFor('c2', 'questions-2').values).toEqual({ tone: '沉稳' })
  })

  it('换了一份问卷（新编号，或又开始生成新的一份）从头开始', () => {
    questionsDraftFor('c3', 'questions-3')
    saveQuestionsDraft('c3', answered('活泼'))
    expect(questionsDraftFor('c3', 'questions-4').values).toEqual({})
    saveQuestionsDraft('c3', answered('沉稳'))
    expect(questionsDraftFor('c3', null).values).toEqual({})
  })

  it('各条对话互不相干；交卷后清掉', () => {
    questionsDraftFor('c4', 'questions-5')
    saveQuestionsDraft('c4', answered('活泼'))
    expect(questionsDraftFor('c5', 'questions-5').values).toEqual({})
    clearQuestionsDraft('c4')
    expect(questionsDraftFor('c4', 'questions-5').values).toEqual({})
  })
})
