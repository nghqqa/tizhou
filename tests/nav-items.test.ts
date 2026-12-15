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
/** 只在提供账号同步的端（网页端 / App 端）出现的导航项 */
const WEB_ONLY_LABELS = ['账号与云同步']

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
    expect(webLabels).toEqual([...desktopWithoutGated, ...WEB_ONLY_LABELS])
  })

  it('账号与云同步只在支持账号同步的端出现：网页端与 App 端有，桌面端没有', () => {
    expect(flattenLabels('web')).toContain('账号与云同步')
    expect(flattenLabels('capacitor')).toContain('账号与云同步')
    expect(flattenLabels('desktop')).not.toContain('账号与云同步')
  })

  it('桌面端每个分组的标题与原始定义一致且顺序不变', () => {
    const desktopGroups = filterNavGroups(getDefaultCapabilities('desktop'))
    expect(desktopGroups.map((group) => group.label)).toEqual(groups.map((group) => group.label))
    expect(desktopGroups).toHaveLength(groups.length)
  })

  it('网页端在服务端报告 0 文档分桶时仅显示有文档的分类，全空时隐藏整组', () => {
    const onlyShenlun = filterNavGroups(getDefaultCapabilities('web'), {
      '/knowledge/xingce': 0,
      '/thinking/xingce': 0,
      '/knowledge/shenlun': 172,
      '/thinking/shenlun': 18,
      '/patterns': 0
    })
    const knowledgeGroup = onlyShenlun.find((group) => group.label === '知识')
    expect(knowledgeGroup?.items.map((item) => item.label)).toEqual(['申论知识', '申论方法'])

    const allEmpty = filterNavGroups(getDefaultCapabilities('web'), {
      '/knowledge/xingce': 0,
      '/thinking/xingce': 0,
      '/knowledge/shenlun': 0,
      '/thinking/shenlun': 0,
      '/patterns': 0
    })
    expect(allEmpty.some((group) => group.label === '知识')).toBe(false)
  })
})
