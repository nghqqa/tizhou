// 桌面端「一键导入线上公共题库」真实 Electron UI 端到端验收：
// 启动本地 HTTP 静态源托管真实打包出的拆分发布目录（题库主体包 + 图片分包 + 单图快照）→ 启动 Electron →
// 工作台点击「一键导入公共题库」 → 验证侧栏题库切换与题数更新 → 设置页展示只读公共库状态与配图后台补齐完成 → 带图题目正常出图。
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, onTestFailed } from 'vitest'
import { buildBank } from '../src/server/build-bank'
import { packPublicBank } from '../src/server/pack-public-bank'
import { createFixtureVault } from '../tests/support/server-bank-fixture'
import { closeApp, dumpE2EArtifacts, launchApp, removeTempDataDir, type AppHandle } from './helpers'

describe('桌面端一键导入公共题库（Electron E2E）', () => {
  const temps: string[] = []
  let app: AppHandle | undefined
  let failed = false

  afterAll(async () => {
    const dataDir = app?.dataDir
    if (app) {
      await closeApp(app).catch(() => {})
      app = undefined
    }
    if (dataDir && !failed) {
      await removeTempDataDir(dataDir).catch(() => {})
    }
    while (temps.length > 0) {
      const dir = temps.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('在内置 8 题工作台点击一键导入后完成下载解包入库并可查看题图与只读公共库状态', async () => {
    onTestFailed(async () => {
      failed = true
      await dumpE2EArtifacts(app?.page, 'public-bank-import-e2e')
    })

    const fixture = createFixtureVault()
    const bankOut = mkdtempSync(join(tmpdir(), 'tizhou-cat-e2e-'))
    const releaseDir = mkdtempSync(join(tmpdir(), 'tizhou-rel-e2e-'))
    temps.push(fixture.dir, bankOut, releaseDir)

    const report = buildBank({
      vaultPath: fixture.root,
      outDir: bankOut,
      bankId: 'bank-e2e-public',
      log: () => {}
    })
    const packed = await packPublicBank({
      bankDir: bankOut,
      outDir: releaseDir,
      displayName: '题舟公共真题库（E2E）',
      log: () => {}
    })

    // 把发布目录整体托管成静态源（清单、主体包、图片分包、单图快照目录），走真实的拆分发布路径
    const server = createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/')
      if (!urlPath.startsWith('/downloads/')) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      try {
        const buf = readFileSync(
          join(releaseDir, ...urlPath.slice('/downloads/'.length).split('/'))
        )
        res.writeHead(200, { 'Content-Length': String(buf.length) })
        res.end(buf)
      } catch {
        res.writeHead(404)
        res.end('not found')
      }
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const port = (server.address() as AddressInfo).port
    const manifestUrl = `http://127.0.0.1:${port}/downloads/tizhou-public-bank.json`

    try {
      app = await launchApp({ publicBankUrl: manifestUrl })
      const { page } = app

      // 初始为内置 8 题示例，工作台展示桌面端一键导入横幅
      await page
        .getByTestId('desktop-public-bank-banner')
        .waitFor({ state: 'visible', timeout: 15_000 })
      const importBtn = page.getByTestId('dashboard-import-public-bank')
      await importBtn.waitFor({ state: 'visible' })
      await importBtn.click()

      // 等待事件驱动完成并自动切换侧栏活动题库
      await page
        .locator('.vault-summary')
        .getByText('题舟公共真题库（E2E）')
        .waitFor({ state: 'visible', timeout: 30_000 })
      expect(await page.locator('.vault-summary small').textContent()).toContain(
        `${report.questions} 题`
      )
      await page
        .getByTestId('desktop-public-bank-banner')
        .waitFor({ state: 'hidden', timeout: 10_000 })

      // 进入设置页核对公共题库卡片与「只读公共库」标记
      await page.getByRole('link', { name: '应用设置' }).click()
      const card = page.getByTestId('public-bank-card')
      await card.waitFor({ state: 'visible', timeout: 15_000 })
      expect(await card.textContent()).toContain(`已导入 ${report.questions} 题`)
      expect(await card.textContent()).toContain('已导入')
      await page.getByText('只读公共库').waitFor({ state: 'visible', timeout: 10_000 })
      expect(await page.getByRole('button', { name: '重新索引' }).isDisabled()).toBe(true)
      // 主体包导入后配图在后台补齐：设置页展示补齐进度，最终显示「配图已全部同步」
      const assetSync = page.getByTestId('public-bank-asset-sync')
      await assetSync.waitFor({ state: 'visible', timeout: 15_000 })
      await assetSync.getByText('配图已全部同步').waitFor({ state: 'visible', timeout: 30_000 })

      // 进入专项练习页核对按公共库索引的带图真题可以正常出图，且只读公共库禁用「勘误」
      await page.evaluate(() => {
        window.location.hash = '#/practice?questionId=bank-e2e-public%3Aq-image'
      })
      await page
        .locator('.options .option-button')
        .first()
        .waitFor({ state: 'visible', timeout: 15_000 })
      const img = page.locator('img[src^="data:image/png;base64,"]').first()
      await img.waitFor({ state: 'visible', timeout: 15_000 })
      expect(await img.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
      const editBtn = page.getByRole('button', { name: '勘误' })
      expect(await editBtn.isDisabled()).toBe(true)
      expect(await editBtn.getAttribute('title')).toContain('线上公共真题库为只读')
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }, 180_000)
})
