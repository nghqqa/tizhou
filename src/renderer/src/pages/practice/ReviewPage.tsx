import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Button, Tab, TabList } from '@fluentui/react-components'
import type { ReviewItem } from '@shared/contracts'
import { invoke } from '../../api'
import { LoadingState, PageHeader, Section } from '../../components/ui'
import { useMobileShell } from '../../hooks/useShellMode'
import { QuestionLibraryView } from './QuestionLibraryView'
import { Trainer } from './Trainer'

export function ReviewPage(): React.JSX.Element {
  const [due, setDue] = useState<ReviewItem[]>()
  const [mobileReviewStarted, setMobileReviewStarted] = useState(false)
  const [searchParams, setSearchParams] = useSearchParams()
  const mobile = useMobileShell()
  const rawTab = searchParams.get('tab')
  const tab: 'due' | 'wrong' | 'favorite' | 'notes' =
    rawTab === 'wrong' || rawTab === 'favorite' || rawTab === 'notes' ? rawTab : 'due'
  const refreshDue = useCallback(() => {
    void invoke<ReviewItem[]>({ method: 'review.due', params: { limit: 500 } })
      .then(setDue)
      .catch(() => {})
  }, [])
  useEffect(() => {
    refreshDue()
  }, [refreshDue, tab])
  return (
    <div className="page page-wide">
      <PageHeader
        eyebrow="训练 · 错题复习"
        title="错题复习"
        description={
          due
            ? `${due.length} 道题已到期。支持今日间隔复习，以及按错题本、收藏夹与笔记库全景检索复盘。`
            : '正在读取复习队列。'
        }
      />
      <TabList
        className="review-tabs"
        selectedValue={tab}
        onTabSelect={(_, data) => {
          const next = String(data.value)
          setMobileReviewStarted(false)
          if (next === 'due') setSearchParams({}, { replace: true })
          else setSearchParams({ tab: next }, { replace: true })
        }}
      >
        <Tab value="due">今日到期复习{due ? ` (${due.length})` : ''}</Tab>
        <Tab value="wrong">错题本</Tab>
        <Tab value="favorite">我的收藏</Tab>
        <Tab value="notes">我的笔记</Tab>
      </TabList>
      {tab === 'due' ? (
        mobile && !mobileReviewStarted ? (
          !due ? (
            <LoadingState label="正在读取复习队列" />
          ) : due.length > 0 ? (
            <Section className="mobile-review-entry">
              <p className="mobile-review-entry-copy">
                今天有 <strong>{due.length}</strong>{' '}
                道到期错题待巩固，按艾宾浩斯阶梯记忆曲线依次复盘。
              </p>
              <Button
                appearance="primary"
                data-testid="mobile-start-review"
                onClick={() => setMobileReviewStarted(true)}
              >
                开始今日复习（{due.length} 题）
              </Button>
            </Section>
          ) : (
            <Trainer
              review
              onReviewMutated={refreshDue}
              onExit={() => setMobileReviewStarted(false)}
            />
          )
        ) : (
          <Trainer
            review
            onReviewMutated={refreshDue}
            onExit={mobile ? () => setMobileReviewStarted(false) : undefined}
          />
        )
      ) : (
        <QuestionLibraryView key={tab} tab={tab} />
      )}
    </div>
  )
}
