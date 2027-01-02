import type { AttemptInput } from '@shared/contracts'

export interface OfflinePracticeOutcome {
  questionId: string
  correct: boolean
}

export interface OfflineProgressSnapshot {
  index: number
  outcomes: OfflinePracticeOutcome[]
  updatedAt: number
}

/** 先持久化作答，再推进本地进度：避免落库失败时 UI 与断点被提前推进而静默丢题。 */
export async function commitOfflinePracticeAttempt<T extends AttemptInput>(options: {
  attempt: T
  index: number
  questionCount: number
  outcomes: OfflinePracticeOutcome[]
  correct: boolean
  persistAttempt: (attempt: T) => Promise<void>
  saveProgress: (snapshot: OfflineProgressSnapshot) => void
  clearProgress: () => void
  now?: () => number
}): Promise<OfflinePracticeOutcome[]> {
  await options.persistAttempt(options.attempt)
  const nextOutcomes = [
    ...options.outcomes,
    { questionId: options.attempt.questionId, correct: options.correct }
  ]
  if (options.index + 1 >= options.questionCount) {
    options.clearProgress()
  } else {
    options.saveProgress({
      index: options.index + 1,
      outcomes: nextOutcomes,
      updatedAt: (options.now ?? Date.now)()
    })
  }
  return nextOutcomes
}
