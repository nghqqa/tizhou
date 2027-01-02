import { describe, expect, it } from 'vitest'
import type { Question } from '../src/shared/contracts'
import { XINGCE_MODULE_ORDER } from '../src/shared/study-constants'
import {
  MODULE_ORDER_CODEC,
  appendShenlunExcerpts,
  buildExamMaterialKey,
  computeNextExamAnswer,
  createInitialExamRunUiState,
  examRunUiReducer,
  findExamSiblingIndices,
  isSameExamMaterialGroup
} from '../src/renderer/src/pages/exam/exam-run-state'

function makeQuestion(overrides: Partial<Question> = {}): Question {
  return {
    id: 'q-1',
    subject: 'xingce',
    category: '资料分析',
    type: 'single',
    difficulty: 3,
    stem: '测试题干',
    options: [
      { key: 'A', text: '选项A' },
      { key: 'B', text: '选项B' }
    ],
    answer: ['A'],
    explanation: '解析',
    source: 'test',
    contentHash: 'hash-1',
    tags: [],
    ...overrides
  }
}

describe('exam-run-state 纯状态机与不变量', () => {
  it('MODULE_ORDER_CODEC 自动兼容旧版五大模块存档并补齐政治理论', () => {
    const legacy = JSON.stringify(['言语理解', '判断推理', '资料分析', '数量关系', '常识判断'])
    const parsed = MODULE_ORDER_CODEC.parse(legacy)
    expect(parsed.indexOf('政治理论')).toBe(parsed.indexOf('常识判断') - 1)
    expect(MODULE_ORDER_CODEC.parse('not-json')).toEqual([...XINGCE_MODULE_ORDER])
  })

  it('同材料组判定要求模块一致、归一化材料一致且 groupId 不冲突', () => {
    const q1 = makeQuestion({ id: 'q1', material: '材料一\r\n段落', groupId: 'g1' })
    const q2 = makeQuestion({ id: 'q2', material: '材料一\n段落 ', groupId: 'g1' })
    const q3 = makeQuestion({ id: 'q3', material: '材料一\n段落', groupId: 'g2' })
    const q4 = makeQuestion({ id: 'q4', category: '言语理解', material: '材料一\n段落' })

    expect(isSameExamMaterialGroup(q1, q2)).toBe(true)
    expect(isSameExamMaterialGroup(q1, q3)).toBe(false)
    expect(isSameExamMaterialGroup(q1, q4)).toBe(false)

    const siblings = findExamSiblingIndices([q1, q2, q3], q2)
    expect(siblings).toEqual([0, 1])
    expect(buildExamMaterialKey('exam-1', [q1, q2, q3], q2, siblings)).toBe('exam-exam-1-mat-q1')
  })

  it('切题时同材料组保留材料抽屉，跨材料组自动收起并重置申论资料分块 Tab', () => {
    const q1 = makeQuestion({ id: 'q1', material: '材料一', groupId: 'g1' })
    const q2 = makeQuestion({ id: 'q2', material: '材料一', groupId: 'g1' })
    const q3 = makeQuestion({ id: 'q3', material: '材料二', groupId: 'g2', type: 'essay' })

    let state = createInitialExamRunUiState()
    state = examRunUiReducer(state, { type: 'SET_MATERIAL_OPEN', open: true })
    state = examRunUiReducer(state, { type: 'SET_SHENLUN_MATERIAL_TAB', tab: 2 })

    // 同材料组切题：保留 materialOpen，但重置 shenlunMaterialTab
    state = examRunUiReducer(state, {
      type: 'SELECT_QUESTION',
      nextIndex: 1,
      prevQuestion: q1,
      nextQuestion: q2,
      nextEssayText: ''
    })
    expect(state.index).toBe(1)
    expect(state.materialOpen).toBe(true)
    expect(state.shenlunMaterialTab).toBe('all')

    // 跨材料组切题：收起 materialOpen，加载目标主观题草稿
    state = examRunUiReducer(state, {
      type: 'SELECT_QUESTION',
      nextIndex: 2,
      prevQuestion: q2,
      nextQuestion: q3,
      nextEssayText: '已有申论草稿'
    })
    expect(state.index).toBe(2)
    expect(state.materialOpen).toBe(false)
    expect(state.essayText).toBe('已有申论草稿')
  })

  it('已选中的选项禁止进入划除态；重新选中已划除选项会清除划除标记', () => {
    let state = createInitialExamRunUiState()
    state = examRunUiReducer(state, {
      type: 'TOGGLE_ELIMINATE',
      questionId: 'q1',
      key: 'A',
      currentAnswer: ['A']
    })
    expect(state.eliminatedByQuestion.q1).toBeUndefined()

    state = examRunUiReducer(state, {
      type: 'TOGGLE_ELIMINATE',
      questionId: 'q1',
      key: 'B',
      currentAnswer: ['A']
    })
    expect(state.eliminatedByQuestion.q1).toEqual(['B'])

    state = examRunUiReducer(state, {
      type: 'CLEAR_ELIMINATED_KEY',
      questionId: 'q1',
      key: 'B'
    })
    expect(state.eliminatedByQuestion.q1).toEqual([])
  })

  it('单选/多选答案计算与申论高亮摘录去重拼接正确', () => {
    expect(computeNextExamAnswer('single', ['A'], 'B')).toEqual(['B'])
    expect(computeNextExamAnswer('multiple', ['A'], 'B')).toEqual(['A', 'B'])
    expect(computeNextExamAnswer('multiple', ['A', 'B'], 'A')).toEqual(['B'])

    const first = appendShenlunExcerpts('', ['要点一', '要点一', '  要点二  '])
    expect(first).toEqual({ nextText: '· 要点一\n· 要点二', changed: true })
    const second = appendShenlunExcerpts(first.nextText, ['要点二'])
    expect(second).toEqual({ nextText: first.nextText, changed: false })
  })

  it('交卷保存失败时原子置位 saveBlocked、写入错误并关闭确认弹窗', () => {
    let state = createInitialExamRunUiState()
    state = examRunUiReducer(state, { type: 'SET_CONFIRM_OPEN', open: true })
    state = examRunUiReducer(state, {
      type: 'BLOCK_FINISH_ON_SAVE_FAILURE',
      error: '答案保存失败'
    })
    expect(state.confirmOpen).toBe(false)
    expect(state.saveBlocked).toBe(true)
    expect(state.error).toBe('答案保存失败')
  })
})
