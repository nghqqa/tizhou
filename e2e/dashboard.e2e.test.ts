// 今日工作台端到端验收：覆盖 5 种真实状态（验收主场景、首次使用、题库为空、无到期复习、今日目标已完成）、
// 入口合并、重复指标清理、点击跳转参数预填以及常用桌面视口下的无溢出/无空白列几何断言。
import { afterAll, describe, expect, it, onTestFailed } from 'vitest'
import type { Page } from 'playwright'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeApp, dumpE2EArtifacts, launchApp, removeTempDataDir, type AppHandle } from './helpers'

const SCREENSHOT_DIR = process.env.DASHBOARD_SCREENSHOT_DIR || ''

interface SeedOptions {
  /** 写入昨日作答（不计入今日完成，用于构造 0/30 且已识别薄弱科目） */
  yesterdayXingceAttempts?: { total: number; correct: number }
  yesterdayShenlunAttempts?: { total: number; correct: number }
  /** 写入今日作答（计入今日完成与今日投入） */
  todayXingceAttempts?: { total: number; correct: number }
  /** 到期复习数量（review_tasks.due_at <= now 且 mastered=0） */
  dueReviews?: number
  /** 设为 true 时切换到一个空目录知识库（0 题） */
  emptyBank?: boolean
  /** 主题（默认 light 以重点验收米白底 + 朱红强调色） */
  theme?: 'light' | 'dark'
  dailyTarget?: number
}

function isoAtOffset(daysOffset: number, minuteOffset = 0): string {
  const date = new Date()
  date.setDate(date.getDate() + daysOffset)
  date.setHours(10, 0, 0, 0)
  date.setMinutes(date.getMinutes() + minuteOffset)
  return date.toISOString()
}

function makeQuestionSnapshot(id: string, subject: 'xingce' | 'shenlun', category: string) {
  const hash = createHash('sha256').update(id).digest('hex')
  return {
    id,
    subject,
    category,
    type: subject === 'shenlun' ? 'essay' : 'single',
    stem: `工作台验收题 ${id}`,
    options:
      subject === 'shenlun'
        ? []
        : [
            { key: 'A', text: '选项A' },
            { key: 'B', text: '选项B' },
            { key: 'C', text: '选项C' },
            { key: 'D', text: '选项D' }
          ],
    answer: subject === 'shenlun' ? ['参考要点'] : ['A'],
    explanation: '验收解析。',
    difficulty: 2,
    source: '工作台 E2E 种子',
    tags: [],
    contentHash: hash
  }
}

async function launchDashboardScenario(options: SeedOptions): Promise<AppHandle> {
  const dataDir = mkdtempSync(join(tmpdir(), 'tizhou-e2e-dash-'))
  const bootstrap = await launchApp({ dataDir })
  await closeApp(bootstrap)
  await new Promise((resolve) => setTimeout(resolve, 1_200))

  const db = new DatabaseSync(join(dataDir, 'workbench.sqlite'))

  // 设置主题与每日目标
  const settingRow = db.prepare("SELECT value FROM settings WHERE key = 'app_settings'").get() as
    { value: string } | undefined
  const parsed = settingRow ? (JSON.parse(settingRow.value) as Record<string, unknown>) : {}
  parsed.theme = options.theme ?? 'light'
  if (options.dailyTarget !== undefined) parsed.dailyTarget = options.dailyTarget
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES ('app_settings', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(JSON.stringify(parsed), new Date().toISOString())

  if (options.emptyBank) {
    const emptyVaultDir = join(dataDir, 'empty-vault')
    mkdirSync(emptyVaultDir, { recursive: true })
    db.prepare('UPDATE vault_registry SET active = 0').run()
    const ts = new Date().toISOString()
    db.prepare(
      `INSERT INTO vault_registry (id, name, path, connected_at, last_indexed_at, question_count, document_count, warnings_json, is_builtin, active)
       VALUES ('e2e-empty-vault', '空题库目录', ?, ?, ?, 0, 0, '[]', 0, 1)`
    ).run(emptyVaultDir, ts, ts)
    db.close()
    return launchApp({ dataDir })
  }

  const vault = db.prepare('SELECT id FROM vault_registry WHERE active = 1 LIMIT 1').get() as {
    id: string
  }
  const insertQ = db.prepare(
    `INSERT OR REPLACE INTO questions (
      id, vault_id, subject, category, type, stem, options_json, answer_json,
      explanation, difficulty, source, tags_json, content_hash, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '验收解析。', 2, '工作台 E2E 种子', '[]', ?, ?)`
  )
  const insertAttempt = db.prepare(
    `INSERT INTO attempts (
      id, question_id, answer_json, correct, duration_seconds, mode,
      session_id, wrong_cause, question_snapshot_json, content_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, 'practice', NULL, ?, ?, ?, ?)`
  )
  const insertWrong = db.prepare(
    `INSERT OR REPLACE INTO wrong_questions (
      question_id, wrong_count, correct_streak, mastered, last_wrong_cause, first_wrong_at, last_attempt_at
    ) VALUES (?, 1, 0, 0, '思路偏差', ?, ?)`
  )
  const insertReview = db.prepare(
    `INSERT OR REPLACE INTO review_tasks (question_id, due_at, completed_at) VALUES (?, ?, NULL)`
  )

  const nowIso = new Date().toISOString()
  const xingcePool: string[] = []
  const shenlunPool: string[] = []
  for (let i = 1; i <= 32; i += 1) {
    const id = `dash-xc-${i}`
    const snap = makeQuestionSnapshot(id, 'xingce', i % 2 === 0 ? '资料分析' : '言语理解')
    insertQ.run(
      id,
      vault.id,
      'xingce',
      snap.category,
      'single',
      snap.stem,
      JSON.stringify(snap.options),
      JSON.stringify(snap.answer),
      snap.contentHash,
      nowIso
    )
    xingcePool.push(id)
  }
  for (let i = 1; i <= 6; i += 1) {
    const id = `dash-sl-${i}`
    const snap = makeQuestionSnapshot(id, 'shenlun', '归纳概括')
    insertQ.run(
      id,
      vault.id,
      'shenlun',
      snap.category,
      'essay',
      snap.stem,
      '[]',
      JSON.stringify(snap.answer),
      snap.contentHash,
      nowIso
    )
    shenlunPool.push(id)
  }
  const totalRow = db
    .prepare('SELECT COUNT(*) AS count FROM questions WHERE vault_id = ?')
    .get(vault.id) as { count: number }
  db.prepare('UPDATE vault_registry SET question_count = ? WHERE id = ?').run(
    totalRow.count,
    vault.id
  )

  let attemptSeq = 1
  const wrongIds: string[] = []
  const seedAttemptGroup = (
    pool: string[],
    subject: 'xingce' | 'shenlun',
    spec: { total: number; correct: number } | undefined,
    daysOffset: number
  ) => {
    if (!spec) return
    for (let i = 0; i < spec.total; i += 1) {
      const qid = pool[i % pool.length]!
      const isCorrect = i < spec.correct
      const snap = makeQuestionSnapshot(
        qid,
        subject,
        subject === 'xingce' ? '资料分析' : '归纳概括'
      )
      const at = isoAtOffset(daysOffset, i)
      insertAttempt.run(
        `dash-at-${attemptSeq++}`,
        qid,
        JSON.stringify([isCorrect ? 'A' : 'B']),
        isCorrect ? 1 : 0,
        50,
        isCorrect ? null : '思路偏差',
        JSON.stringify(snap),
        snap.contentHash,
        at
      )
      if (!isCorrect && !wrongIds.includes(qid)) wrongIds.push(qid)
    }
  }

  seedAttemptGroup(xingcePool, 'xingce', options.yesterdayXingceAttempts, -1)
  seedAttemptGroup(shenlunPool, 'shenlun', options.yesterdayShenlunAttempts, -1)
  seedAttemptGroup(xingcePool, 'xingce', options.todayXingceAttempts, 0)

  const dueCount = options.dueReviews ?? 0
  const dueAt = isoAtOffset(-1)
  for (let i = 0; i < dueCount; i += 1) {
    const qid = wrongIds[i] ?? xingcePool[i]!
    insertWrong.run(qid, dueAt, dueAt)
    insertReview.run(qid, dueAt)
  }

  db.close()
  return launchApp({ dataDir })
}

async function maybeCapture(page: Page, name: string): Promise<void> {
  if (!SCREENSHOT_DIR) return
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  await page.screenshot({ path: join(SCREENSHOT_DIR, `${name}.png`), fullPage: true })
}

async function assertDashboardGeometry(page: Page): Promise<void> {
  const report = await page.evaluate(() => {
    const issues: string[] = []
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      issues.push(
        `横向溢出: scrollWidth=${document.documentElement.scrollWidth}, innerWidth=${window.innerWidth}`
      )
    }
    const strip = document.querySelector('.stat-strip.dashboard-stats')
    if (!strip) {
      issues.push('缺少 .stat-strip.dashboard-stats')
    } else {
      const stripRect = strip.getBoundingClientRect()
      const items = [...strip.querySelectorAll('.stat-strip-item')]
      if (items.length !== 3) issues.push(`指标栏应为 3 项，实际 ${items.length}`)
      const rects = items.map((el) => el.getBoundingClientRect())
      const topSpread = Math.max(...rects.map((r) => r.top)) - Math.min(...rects.map((r) => r.top))
      if (topSpread > 1.5) issues.push(`3 项指标未排在同一行: topSpread=${topSpread.toFixed(1)}px`)
      const totalWidth = rects.reduce((sum, r) => sum + r.width, 0)
      if (stripRect.width - totalWidth > 10) {
        issues.push(
          `指标栏存在空白列: stripWidth=${stripRect.width.toFixed(1)}, itemsTotal=${totalWidth.toFixed(1)}`
        )
      }
    }
    for (const btn of document.querySelectorAll('.today-task-actions button')) {
      if (btn.scrollWidth > btn.clientWidth + 1) {
        issues.push(`按钮文本被裁剪: ${btn.textContent?.trim()}`)
      }
    }
    return issues
  })
  expect(report).toEqual([])
}

describe('今日工作台精简验收（五种状态 + 跳转预填 + 桌面布局）', () => {
  let app: AppHandle | undefined
  let failed = false

  async function closeAndClean(): Promise<void> {
    if (!app) return
    const dataDir = app.dataDir
    await closeApp(app)
    app = undefined
    if (failed) {
      console.error(`[dashboard-e2e] 保留失败数据目录: ${dataDir}`)
      failed = false
      return
    }
    await removeTempDataDir(dataDir)
  }

  afterAll(async () => {
    await closeAndClean()
  })

  it('验收主场景：0 / 30 题、推荐行测 12 题、到期复习 8 题，入口唯一、跳转预填正确且多分辨率无空白列', async () => {
    onTestFailed(async () => {
      failed = true
      await dumpE2EArtifacts(app?.page, 'dashboard-acceptance')
    })
    app = await launchDashboardScenario({
      yesterdayXingceAttempts: { total: 12, correct: 3 }, // 25% 正确率，12 次作答
      yesterdayShenlunAttempts: { total: 4, correct: 3 }, // 75% 正确率，作为其他科目保留训练入口
      dueReviews: 8,
      dailyTarget: 30,
      theme: 'light'
    })
    const { page } = app
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForSelector('.today-task')

    // 1. 页首已移除独立「开始训练」主按钮；工作台只有唯一推荐训练主按钮「练行测 12 题」
    expect(await page.locator('.dash-header-action').count()).toBe(0)
    expect(
      await page.locator('.dash-header').getByRole('button', { name: '开始训练' }).count()
    ).toBe(0)
    const primaryBtn = page.locator('.today-task').getByRole('button', { name: '练行测 12 题' })
    await primaryBtn.waitFor({ state: 'visible' })
    expect(await primaryBtn.count()).toBe(1)

    // 2. 推荐依据、预计耗时与推荐题量同源
    const taskDetail = await page.locator('.today-task-detail').textContent()
    expect(taskDetail).toBe('行测正确率 25%（共作答 12 次）· 本组约 10 分钟')

    // 3. 每日目标单独显示「今日已完成 0 / 30 题」并保留原生进度条；指标栏共 3 项无到期复习重复
    const statItems = page.locator('.stat-strip.dashboard-stats .stat-strip-item')
    expect(await statItems.count()).toBe(3)
    const goalText = (await statItems.nth(0).textContent()) ?? ''
    expect(goalText).toContain('今日已完成')
    expect(goalText).toContain('0 / 30 题')
    const progressEl = statItems.nth(0).locator('progress')
    expect(await progressEl.getAttribute('value')).toBe('0')
    expect(await progressEl.getAttribute('max')).toBe('30')
    expect(await page.locator('.stat-strip').getByText('到期复习').count()).toBe(0)

    // 4. 连续学习天数只在「训练节奏」出现一次
    const mainText = (await page.locator('main.workspace').textContent()) ?? ''
    const streakMatches = mainText.match(/连续(?:学习)?\s*\d+\s*天/g) ?? []
    expect(streakMatches).toHaveLength(1)
    const rhythmText = (await page.locator('.dashboard-grid > .section').nth(0).textContent()) ?? ''
    expect(rhythmText).toMatch(/连续\s*\d+\s*天/)

    // 5. 工作台内容区只有一个可点击的到期复习入口「复习 8 题」；「科目掌握」底部只保留「能力诊断」
    const reviewBtn = page.locator('main.workspace').getByRole('button', { name: '复习 8 题' })
    expect(await reviewBtn.count()).toBe(1)
    const masterySection = page.locator('.dashboard-grid > .section').nth(1)
    expect(await masterySection.getByRole('button', { name: /复习/ }).count()).toBe(0)
    expect(await masterySection.getByRole('button', { name: '能力诊断' }).count()).toBe(1)
    // 移除与推荐重复的行测「补强」按钮，保留其他科目（申论）的「训练」按钮
    expect(await masterySection.getByRole('button', { name: /补强/ }).count()).toBe(0)
    expect(await masterySection.getByRole('button', { name: '训练申论' }).count()).toBe(1)

    // 6. 速算热身保留为次要操作，侧栏「错题复习」仍为全局导航
    await page.locator('.today-task').getByRole('button', { name: '2 分钟速算热身' }).waitFor()
    await page.locator('aside').getByRole('link', { name: '错题复习' }).waitFor()

    // 7. 常用桌面视口（1440×900 / 1280×800 / 1024×720）几何检查 + 截图
    for (const [width, height] of [
      [1440, 900],
      [1280, 800],
      [1024, 720]
    ] as const) {
      await page.setViewportSize({ width, height })
      await page.waitForTimeout(200)
      await assertDashboardGeometry(page)
      await maybeCapture(page, `01-acceptance-light-${width}x${height}`)
    }
    await page.setViewportSize({ width: 1280, height: 800 })

    // 8. 点击「练行测 12 题」→ 进入行测自适应训练配置，预填 12 题
    await primaryBtn.click()
    await page.waitForURL(/\/practice/, { timeout: 15_000 })
    await page.getByText('训练配置').waitFor({ timeout: 15_000 })
    const countInput = page.locator('input[type="number"]').first()
    expect(await countInput.inputValue()).toBe('12')
    const selects = page.locator('.form-grid select')
    expect(await selects.nth(0).inputValue()).toBe('adaptive')
    expect(await selects.nth(1).inputValue()).toBe('xingce')
    await maybeCapture(page, '01b-practice-prefilled-12')

    // 9. 返回工作台，点击「复习 8 题」→ 进入错题复习
    await page.getByRole('link', { name: '今日工作台' }).click()
    await page.locator('.today-task').getByRole('button', { name: '复习 8 题' }).click()
    await page.waitForURL(/\/review/, { timeout: 15_000 })
    expect(page.url()).toContain('/review')

    // 10. 点击次要按钮「2 分钟速算热身」可正常打开并关闭弹窗
    await page.getByRole('link', { name: '今日工作台' }).click()
    await page.waitForSelector('.today-task')
    await page.locator('.today-task').getByRole('button', { name: '2 分钟速算热身' }).click()
    await page.getByText('2 分钟速算热身').nth(1).waitFor({ timeout: 10_000 })
    await page.keyboard.press('Escape')

    // 11. 通过侧栏真实切换深色主题，验证深色下布局与可读性
    await page.getByRole('button', { name: '切换到深色模式' }).click()
    await page.waitForTimeout(350)
    await assertDashboardGeometry(page)
    await maybeCapture(page, '01c-acceptance-dark-1280x800')

    await closeAndClean()
  })

  it('首次使用状态：推荐首组 10 题，无到期复习按钮，点击预填 10 题', async () => {
    onTestFailed(async () => {
      failed = true
      await dumpE2EArtifacts(app?.page, 'dashboard-first-use')
    })
    app = await launchDashboardScenario({ dailyTarget: 30, theme: 'light' })
    const { page } = app
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForSelector('.today-task')

    const startBtn = page.locator('.today-task').getByRole('button', { name: '开始首组 10 题' })
    await startBtn.waitFor({ state: 'visible' })
    expect(
      await page
        .locator('main.workspace')
        .getByRole('button', { name: /^复习 \d+ 题$/ })
        .count()
    ).toBe(0)
    await page.locator('.today-task').getByText('暂无到期复习').waitFor()
    await assertDashboardGeometry(page)
    await maybeCapture(page, '02-first-use-light-1280x800')

    await startBtn.click()
    await page.waitForURL(/\/practice/, { timeout: 15_000 })
    expect(await page.locator('input[type="number"]').first().inputValue()).toBe('10')

    await closeAndClean()
  })

  it('题库为空状态：展示导入题库与连接本地题库入口，点击可直达', async () => {
    onTestFailed(async () => {
      failed = true
      await dumpE2EArtifacts(app?.page, 'dashboard-empty-bank')
    })
    app = await launchDashboardScenario({ emptyBank: true, dailyTarget: 30, theme: 'light' })
    const { page } = app
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForSelector('.today-task')

    const importBtn = page.locator('.today-task').getByRole('button', { name: '导入题库' })
    const connectBtn = page.locator('.today-task').getByRole('button', { name: '连接本地题库' })
    await importBtn.waitFor({ state: 'visible' })
    await connectBtn.waitFor({ state: 'visible' })
    expect(await page.locator('.today-task').getByRole('button', { name: /^练/ }).count()).toBe(0)
    expect(
      await page
        .locator('main.workspace')
        .getByRole('button', { name: /^复习 \d+ 题$/ })
        .count()
    ).toBe(0)
    await assertDashboardGeometry(page)
    await maybeCapture(page, '03-empty-bank-light-1280x800')

    await importBtn.click()
    await page.waitForURL(/\/knowledge-builder/, { timeout: 15_000 })
    expect(page.url()).toContain('/knowledge-builder')

    await page.getByRole('link', { name: '今日工作台' }).click()
    await page.locator('.today-task').getByRole('button', { name: '连接本地题库' }).click()
    await page.waitForURL(/\/settings/, { timeout: 15_000 })
    expect(page.url()).toContain('/settings')

    await closeAndClean()
  })

  it('无到期复习状态：不渲染复习按钮，仅展示静默提示，训练推荐正常', async () => {
    onTestFailed(async () => {
      failed = true
      await dumpE2EArtifacts(app?.page, 'dashboard-no-due')
    })
    app = await launchDashboardScenario({
      yesterdayXingceAttempts: { total: 10, correct: 4 },
      dueReviews: 0,
      dailyTarget: 30,
      theme: 'light'
    })
    const { page } = app
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForSelector('.today-task')

    await page.locator('.today-task').getByRole('button', { name: '练行测 12 题' }).waitFor()
    await page.locator('.today-task').getByText('暂无到期复习').waitFor()
    expect(
      await page
        .locator('main.workspace')
        .getByRole('button', { name: /^复习 \d+ 题$/ })
        .count()
    ).toBe(0)
    await assertDashboardGeometry(page)
    await maybeCapture(page, '04-no-due-light-1280x800')

    await closeAndClean()
  })

  it('今日目标已完成状态：进度满格、显示已达成，仍可点击自愿加练并预填 10 题', async () => {
    onTestFailed(async () => {
      failed = true
      await dumpE2EArtifacts(app?.page, 'dashboard-goal-completed')
    })
    app = await launchDashboardScenario({
      todayXingceAttempts: { total: 30, correct: 21 },
      yesterdayShenlunAttempts: { total: 4, correct: 4 },
      dueReviews: 2,
      dailyTarget: 30,
      theme: 'light'
    })
    const { page } = app
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForSelector('.today-task')

    const extraBtn = page.locator('.today-task').getByRole('button', { name: '加练行测 10 题' })
    await extraBtn.waitFor({ state: 'visible' })
    await page.locator('.today-task').getByRole('button', { name: '复习 2 题' }).waitFor()
    const goalCard = page.locator('.stat-strip.dashboard-stats .stat-strip-item').nth(0)
    expect(await goalCard.textContent()).toContain('30 / 30 题')
    expect(await goalCard.textContent()).toContain('今日目标已完成')
    expect(await goalCard.locator('progress').getAttribute('value')).toBe('30')
    await assertDashboardGeometry(page)
    await maybeCapture(page, '05-goal-completed-light-1280x800')

    await extraBtn.click()
    await page.waitForURL(/\/practice/, { timeout: 15_000 })
    expect(await page.locator('input[type="number"]').first().inputValue()).toBe('10')
    expect(await page.locator('.form-grid select').nth(1).inputValue()).toBe('xingce')

    await closeAndClean()
  })
})
