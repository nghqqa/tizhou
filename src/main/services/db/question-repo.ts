// 题库与知识库仓储统一门面：按读写职责拆分至 vault-repo、question-query-repo、paper-repo 与 vault-caches，
// 保持既有导入路径 100% 向后兼容。
export { clearVaultQueryCaches } from './vault-caches'
export {
  clearActiveVaultWarnings,
  getActiveVault,
  getVaultById,
  importCatalogVault,
  listQuestionSignatures,
  listVaultQuestionIndexMeta,
  listVaultQuestions,
  listVaultSnapshots,
  listVaults,
  normalizeActiveVaultRegions,
  replaceVaultContent,
  rollbackVaultSnapshot,
  switchVault,
  upsertSingleQuestion,
  upsertVault
} from './vault-repo'
export {
  listPaperProgressMatrix,
  listPapers,
  listShenlunPapers,
  listShenlunQuestionsByPaper
} from './paper-repo'
export {
  findSimilarQuestions,
  getQuestion,
  getQuestionFacets,
  getQuestionsByIds,
  getQuestionsUserMeta,
  listCategories,
  listDocuments,
  listQuestionLibrary,
  listQuestionPoolMeta,
  listQuestionPoolRefs,
  listQuestionSummaries,
  listQuestions,
  listQuestionsByPaper,
  listQuestionsForPool,
  setWrongQuestionCause
} from './question-query-repo'
