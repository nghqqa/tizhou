import { writeFileSync } from 'node:fs'
import { dialog } from 'electron'
import {
  libraryExportFileName,
  renderQuestionLibraryHtml,
  renderQuestionLibraryMarkdown,
  renderQuestionLibraryPdfHtml
} from '../services/library-export'
import { renderHtmlToPdfBuffer } from '../services/pdf-export'
import { renderReportMarkdown, reportFileName } from '../services/report-markdown'
import type { IpcContext, IpcHandlerMap } from './types'

// 桌面宿主专属路由：依赖 Electron 对话框、主窗口与本地文件系统，只能在 Electron 主进程加载；
// Node 服务器绝不可导入本文件（服务器端这些方法按 RPC 策略一律拒绝）。
type DesktopHandlerKeys =
  | 'vault.choose'
  | 'vault.asset'
  | 'knowledgeBuilder.source.choose'
  | 'questions.library.export'
  | 'reports.exportMarkdown'
  | 'reports.exportObsidian'

export function createDesktopHandlers(ctx: IpcContext): Pick<IpcHandlerMap, DesktopHandlerKeys> {
  const { vaults, knowledgeBuilder, integrations } = ctx
  return {
    'vault.choose': async () => {
      const win = ctx.getMainWindow()
      const options = {
        title: '选择 Markdown 知识库目录',
        properties: ['openDirectory'] as Array<'openDirectory'>
      }
      const selected = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options)
      return selected.canceled ? undefined : selected.filePaths[0]
    },
    'vault.asset': async (params) => {
      try {
        // 公共题库配图可能还在后台补齐：缺图时由导入器按需联网取这一张，取到即返回
        return await vaults.readAssetDataUrlAsync(params.sourceFilePath, params.assetPath)
      } catch {
        // 暂存产物（任务 raw 目录）不在知识库内——回退到任务目录校验读取
        return knowledgeBuilder.readJobAssetDataUrl(params.sourceFilePath, params.assetPath)
      }
    },
    'knowledgeBuilder.source.choose': async () => {
      const win = ctx.getMainWindow()
      const options = {
        title: '选择未整理的知识库原料目录',
        properties: ['openDirectory'] as Array<'openDirectory'>
      }
      const selected = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options)
      return selected.canceled ? undefined : selected.filePaths[0]
    },
    'questions.library.export': async (params) => {
      const items = ctx.database.listQuestionLibrary({
        tab: params.tab,
        category: params.category,
        wrongCause: params.wrongCause,
        query: params.query,
        minWrongCount: params.minWrongCount,
        limit: 500
      })
      if (!items.length) throw new Error('当前筛选下没有可导出的题目')
      const isPdf = params.format === 'pdf'
      const isHtml = params.format === 'html'
      const win = ctx.getMainWindow()
      const options = {
        title: isPdf
          ? '导出 A4 试卷 PDF'
          : isHtml
            ? '导出可打印题单 (HTML)'
            : '导出题单 (Markdown)',
        defaultPath: libraryExportFileName(params),
        filters: isPdf
          ? [{ name: 'A4 试卷 PDF', extensions: ['pdf'] }]
          : isHtml
            ? [{ name: 'HTML 打印版', extensions: ['html'] }]
            : [{ name: 'Markdown', extensions: ['md'] }]
      }
      const selected = win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options)
      if (selected.canceled || !selected.filePath) return undefined
      // 桌面端把题图读成 data URL 内嵌进导出内容；网页端由渲染层传入服务端 HTTP 地址，渲染器两者都认
      const resolveAssetUrl = (sourceFilePath: string, assetPath: string): string | null => {
        try {
          return sourceFilePath ? ctx.vaults.readAssetDataUrl(sourceFilePath, assetPath) : null
        } catch {
          return null
        }
      }
      if (isPdf) {
        const html = renderQuestionLibraryPdfHtml(items, params, { resolveAssetUrl })
        const pdfBuffer = await renderHtmlToPdfBuffer(html)
        writeFileSync(selected.filePath, pdfBuffer)
        return selected.filePath
      }
      const output = isHtml
        ? renderQuestionLibraryHtml(items, params, new Date(), resolveAssetUrl)
        : renderQuestionLibraryMarkdown(items, params)
      writeFileSync(selected.filePath, output, 'utf8')
      return selected.filePath
    },
    'reports.exportMarkdown': async (params) => {
      const report = ctx.database.getReport(params.range)
      const win = ctx.getMainWindow()
      const options = {
        title: '导出学习报告',
        defaultPath: reportFileName(params.range),
        filters: [{ name: 'Markdown', extensions: ['md'] }]
      }
      const selected = win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options)
      if (selected.canceled || !selected.filePath) return undefined
      writeFileSync(selected.filePath, renderReportMarkdown(report), 'utf8')
      return selected.filePath
    },
    'reports.exportObsidian': (params) =>
      integrations.exportReportToVault(ctx.database.getReport(params.range))
  }
}
