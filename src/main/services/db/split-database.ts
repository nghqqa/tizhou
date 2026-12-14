import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  CATALOG_TABLE_NAMES,
  attachCatalogStatement,
  migrateUserDatabase,
  openDatabase
} from './migrations'

/** 题库在用户连接上的挂载名：分库模式下 SQL 用 catalog.questions 访问题库表 */
export const CATALOG_SCHEMA = 'catalog'

/** 只读打开题库文件（供纯题库查询共享使用）：不改日志模式，只读连接上外键与忙等待照常生效 */
export function openCatalogDatabase(catalogPath: string): DatabaseSync {
  const catalog = new DatabaseSync(catalogPath, { readOnly: true })
  catalog.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  return catalog
}

function mainHasCatalogTables(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM main.sqlite_master WHERE type = 'table' AND name IN (${CATALOG_TABLE_NAMES.map(() => '?').join(', ')})`
    )
    .all(...CATALOG_TABLE_NAMES) as Array<{ name: string }>
  return rows.map((row) => String(row.name))
}

/**
 * 分库模式的用户学习库：main 是用户自己的文件（WAL，只建用户表），题库以只读方式挂载为 catalog。
 * 用户库里不能有题库表：未限定的 questions 会优先解析到 main，一旦主库里有一份（过期的）题库副本，
 * 读到的就不再是共享题库，外键替代与孤儿清理也会作用到错误的表上
 */
export function openSplitUserDatabase(userPath: string, catalogPath: string): DatabaseSync {
  mkdirSync(dirname(userPath), { recursive: true })
  const user = openDatabase(userPath)
  try {
    user.exec(attachCatalogStatement(catalogPath))
    const shadowing = mainHasCatalogTables(user)
    if (shadowing.length > 0)
      throw new Error(`用户学习库不应包含题库表（发现 ${shadowing.join('、')}）：${userPath}`)
    migrateUserDatabase(user)
    return user
  } catch (error) {
    user.close()
    throw error
  }
}
