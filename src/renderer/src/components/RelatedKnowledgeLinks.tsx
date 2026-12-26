import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { BookOpenTextIcon } from '@phosphor-icons/react'
import type { KnowledgeDocument, Question } from '@shared/contracts'
import { invoke } from '../api'
import {
  documentKindLabel,
  matchRelatedDocuments,
  routeForDocument
} from '../services/knowledge-links'
import { useAppStore } from '../store'

let cachedVersion = ''
let cachedDocuments: KnowledgeDocument[] | null = null
let pendingLoad: Promise<KnowledgeDocument[]> | null = null

export function clearRelatedDocumentsCache(): void {
  cachedVersion = ''
  cachedDocuments = null
  pendingLoad = null
}

function loadAllDocuments(versionKey: string): Promise<KnowledgeDocument[]> {
  if (cachedDocuments && cachedVersion === versionKey) {
    return Promise.resolve(cachedDocuments)
  }
  if (pendingLoad && cachedVersion === versionKey) {
    return pendingLoad
  }
  cachedVersion = versionKey
  pendingLoad = invoke<KnowledgeDocument[]>({ method: 'documents.list', params: {} })
    .then((items) => {
      if (cachedVersion === versionKey) cachedDocuments = items
      return items
    })
    .catch(() => [])
    .finally(() => {
      if (cachedVersion === versionKey) pendingLoad = null
    })
  return pendingLoad
}

export function RelatedKnowledgeLinks({
  question,
  limit = 3
}: {
  question: Question
  limit?: number
}): React.JSX.Element | null {
  const navigate = useNavigate()
  const vaultVersion = useAppStore(
    (state) => `${state.data?.vault?.id ?? ''}:${state.data?.vault?.lastIndexedAt ?? ''}`
  )
  const [documents, setDocuments] = useState<KnowledgeDocument[]>(() =>
    cachedDocuments && cachedVersion === vaultVersion ? cachedDocuments : []
  )

  useEffect(() => {
    let cancelled = false
    void loadAllDocuments(vaultVersion).then((items) => {
      if (!cancelled) setDocuments(items)
    })
    return () => {
      cancelled = true
    }
  }, [vaultVersion])

  const related = useMemo(
    () => matchRelatedDocuments(question, documents, limit),
    [question, documents, limit]
  )

  if (!related.length) return null

  return (
    <div className="related-knowledge-bar" aria-label="关联知识与方法文档">
      <span className="related-knowledge-label">
        <BookOpenTextIcon size={14} aria-hidden />
        <span>关联考点</span>
      </span>
      <div className="related-knowledge-chips">
        {related.map((doc) => (
          <button
            key={doc.id}
            type="button"
            className="related-knowledge-chip"
            title={`查看${documentKindLabel(doc.kind)}文档：${doc.title}`}
            onClick={() => navigate(routeForDocument(doc))}
          >
            <span className="related-knowledge-kind">{documentKindLabel(doc.kind)}</span>
            <span>{doc.title}</span>
          </button>
        ))}
      </div>
    </div>
  )
}
