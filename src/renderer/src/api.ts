import type { WorkbenchMethod, WorkbenchRequest, WorkbenchResult } from '@shared/contracts'
import { getTransport } from './transport'
import { TransportError } from './transport/http-transport'

/** 统一错误文案：去掉桌面端 IPC 包装的前缀。网页端传输层的错误保留它的种类标记，
 *  离线补传要靠它区分「网络没通，该重试」与「服务端明确拒绝，不该重试」 */
export function normalizeInvokeError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  const cleaned = message.replace(/^Error invoking remote method '[^']+': Error:\s*/, '')
  return error instanceof TransportError
    ? new TransportError(cleaned, error.kind, error.status, error.code)
    : new Error(cleaned)
}

export function invoke<M extends WorkbenchMethod>(
  request: Extract<WorkbenchRequest, { method: M }>
): Promise<WorkbenchResult<M>>
export function invoke<T>(request: WorkbenchRequest): Promise<T>
export async function invoke<T>(request: WorkbenchRequest): Promise<T> {
  try {
    return await getTransport().invoke<T>(request)
  } catch (error) {
    throw normalizeInvokeError(error)
  }
}

export function formatDate(value?: string): string {
  if (!value) return '暂无'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      }).format(date)
}

export function formatFullDate(value?: string): string {
  if (!value) return '暂无'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      }).format(date)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}
