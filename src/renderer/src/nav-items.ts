import type { ComponentType } from 'react'
import {
  BookOpenTextIcon,
  BrainIcon,
  BooksIcon,
  ChartLineUpIcon,
  CheckSquareOffsetIcon,
  ClipboardTextIcon,
  CompassIcon,
  ExamIcon,
  GearIcon,
  HouseIcon,
  LightbulbFilamentIcon,
  NotePencilIcon,
  RobotIcon,
  SlidersHorizontalIcon,
  SparkleIcon,
  SquaresFourIcon,
  StethoscopeIcon,
  TargetIcon,
  UserCircleIcon
} from '@phosphor-icons/react'
import { isEmptyDocumentBucket, type DocumentBuckets } from '@shared/contracts'
import type { PlatformCapabilities } from '@shared/platform'

export type IconComponent = ComponentType<{
  size?: number
  weight?: 'regular' | 'fill' | 'bold'
  'aria-hidden'?: boolean
}>

export interface NavItem {
  label: string
  path: string
  icon: IconComponent
  /** 能力标记：缺该能力的端不显示这一项（桌面专属项网页端隐藏，账号同步项桌面端隐藏） */
  capability?: 'knowledgeBuilder' | 'localVault' | 'accountSync'
}

export const groups: Array<{ label: string; items: NavItem[] }> = [
  { label: '总览', items: [{ label: '今日工作台', path: '/', icon: HouseIcon }] },
  {
    label: '训练',
    items: [
      { label: '专项练习', path: '/practice', icon: TargetIcon },
      { label: '错题复习', path: '/review', icon: CheckSquareOffsetIcon },
      { label: '模拟考试', path: '/exam', icon: ExamIcon }
    ]
  },
  {
    label: '知识',
    items: [
      {
        label: '知识库工坊',
        path: '/knowledge-builder',
        icon: BookOpenTextIcon,
        capability: 'knowledgeBuilder'
      },
      { label: '行测知识', path: '/knowledge/xingce', icon: BooksIcon },
      { label: '行测方法', path: '/thinking/xingce', icon: LightbulbFilamentIcon },
      { label: '申论知识', path: '/knowledge/shenlun', icon: ClipboardTextIcon },
      { label: '申论方法', path: '/thinking/shenlun', icon: BrainIcon },
      { label: '规律中心', path: '/patterns', icon: SquaresFourIcon }
    ]
  },
  {
    label: '提升',
    items: [
      { label: '申论作答', path: '/shenlun-solution', icon: NotePencilIcon },
      { label: '学习报告', path: '/reports', icon: ChartLineUpIcon },
      { label: 'AI 助教', path: '/ai', icon: RobotIcon },
      { label: 'AI 变式训练', path: '/ai-training', icon: SparkleIcon },
      { label: '能力诊断', path: '/diagnosis', icon: StethoscopeIcon }
    ]
  },
  {
    label: '系统',
    items: [
      { label: '学习环境', path: '/environment', icon: CompassIcon, capability: 'localVault' },
      { label: '模型设置', path: '/model-settings', icon: SlidersHorizontalIcon },
      { label: '应用设置', path: '/settings', icon: GearIcon },
      { label: '账号与云同步', path: '/account', icon: UserCircleIcon, capability: 'accountSync' }
    ]
  }
]

/** 按当前端能力与线上文档分桶状态过滤导航：移除缺能力项与 0 文档入口，清空的组整组丢弃 */
export function filterNavGroups(
  capabilities: PlatformCapabilities,
  documentBuckets?: DocumentBuckets
): Array<{ label: string; items: NavItem[] }> {
  return groups
    .map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          (!item.capability || capabilities[item.capability]) &&
          !isEmptyDocumentBucket(item.path, documentBuckets)
      )
    }))
    .filter((group) => group.items.length > 0)
}
