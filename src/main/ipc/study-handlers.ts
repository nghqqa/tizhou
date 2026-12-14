import type { BusinessContext, IpcHandlerMap } from './types'

type StudyHandlerKeys =
  | 'questions.get'
  | 'questions.userMeta'
  | 'wrongQuestion.setCause'
  | 'questions.library'
  | 'practice.select'
  | 'practice.session.start'
  | 'practice.session.active'
  | 'practice.session.results'
  | 'practice.session.update'
  | 'practice.session.complete'
  | 'questions.similar'
  | 'attempt.submit'
  | 'favorite.set'
  | 'favorite.get'
  | 'note.save'
  | 'note.get'
  | 'review.due'
  | 'review.rate'
  | 'review.enqueue'
  | 'snippets.list'
  | 'snippets.save'
  | 'snippets.delete'
  | 'draft.save'
  | 'draft.get'
  | 'constructed.evaluate'
  | 'constructed.saveSelfCheck'
  | 'constructed.history'

export function createStudyHandlers(ctx: BusinessContext): Pick<IpcHandlerMap, StudyHandlerKeys> {
  const { database, study, pushEvent } = ctx
  return {
    'questions.get': (params) => database.getQuestion(params.id),
    'questions.userMeta': (params) => database.getQuestionsUserMeta(params.questionIds),
    'wrongQuestion.setCause': (params) => {
      database.setWrongQuestionCause(params.questionId, params.wrongCause)
      return true
    },
    'questions.library': (params) => database.listQuestionLibrary(params),
    'practice.select': (params) => study.selectPractice(params),
    'practice.session.start': (params) => {
      const questions = study.selectPractice(params)
      return database.createPracticeSession(params, questions)
    },
    'practice.session.active': (params) => database.getActivePracticeSession(params.mode),
    'practice.session.results': (params) => database.getSessionAttempts(params.id),
    'practice.session.update': (params) => database.updatePracticeSession(params.id, params),
    'practice.session.complete': (params) =>
      database.completePracticeSession(params.id, params.abandoned),
    'questions.similar': (params) => database.findSimilarQuestions(params.id, params.limit),
    'attempt.submit': (params) => database.submitAttempt(params),
    'favorite.set': (params) => database.setFavorite(params.questionId, params.favorite),
    'favorite.get': (params) => database.isFavorite(params.questionId),
    'note.save': (params) => database.saveNote(params.questionId, params.content),
    'note.get': (params) => database.getNote(params.questionId),
    'review.due': (params) => database.getDueReviews(params?.limit),
    'review.rate': (params) => database.rateReviewAttempt(params),
    'review.enqueue': (params) =>
      database.enqueueReviewQuestions(params.questionIds, params.reason),
    'snippets.list': (params) => database.listStudySnippets(params),
    'snippets.save': (params) => database.saveStudySnippet(params),
    'snippets.delete': (params) => database.deleteStudySnippet(params.id),
    'draft.save': (params) => database.saveDraft(params),
    'draft.get': (params) => database.getDraft(params.id),
    'constructed.evaluate': (params) =>
      study.evaluateConstructed(
        params,
        params.requestId
          ? {
              onChunk: (delta) => {
                pushEvent({
                  channel: 'workbench:ai-stream',
                  payload: {
                    requestId: params.requestId!,
                    type: 'chunk',
                    delta
                  }
                })
              },
              onReset: () => {
                pushEvent({
                  channel: 'workbench:ai-stream',
                  payload: {
                    requestId: params.requestId!,
                    type: 'reset'
                  }
                })
              }
            }
          : undefined
      ),
    'constructed.saveSelfCheck': (params) => database.saveSelfCheckConstructed(params),
    'constructed.history': (params) => database.listConstructedAttempts(params)
  }
}
