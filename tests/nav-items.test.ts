import { describe, expect, it } from 'vitest'
import { getDefaultCapabilities } from '../src/shared/platform'
import { filterNavGroups, groups } from '../src/renderer/src/nav-items'

const flattenLabels = (target: Parameters<typeof getDefaultCapabilities>[0]): string[] =>
  filterNavGroups(getDefaultCapabilities(target)).flatMap((group) =>
    group.items.map((item) => item.label)
  )

const DESKTOP_LABELS = [
  '今日工作台',
  '专项练习',
  '错题复习',
  '模拟考试',
  '知识库工坊',
  '行测知识',
  '行测方法',
  '申论知识',
  '申论方法',
  '规律中心',
  '申论作答',
  '学习报告',
  'AI 助教',
  'AI 变式训练',
  '能力诊断',
  '学习环境',
  '模型设置',
  '应用设置'
]

describe('filterNavGroups', () => {
  it('桌面端导航项完整且顺序固定', () => {
    expect(flattenLabels('desktop')).toEqual(DESKTOP_LABELS)
  })

  it('网页端隐藏知识库工坊与学习环境，其余项相对顺序不变', () => {
    const webLabels = flattenLabels('web')
    expect(webLabels).not.toContain('知识库工坊')
    expect(webLabels).not.toContain('学习环境')
    const desktopWithoutGated = DESKTOP_LABELS.filter(
      (label) => label !== '知识库工坊' && label !== '学习环境'
    )
    expect(webLabels).toEqual(desktopWithoutGated)
  })

  it('桌面端每个分组的标题与原始定义一致且顺序不变', () => {
    const desktopGroups = filterNavGroups(getDefaultCapabilities('desktop'))
    expect(desktopGroups.map((group) => group.label)).toEqual(groups.map((group) => group.label))
    expect(desktopGroups).toHaveLength(groups.length)
  })
})
