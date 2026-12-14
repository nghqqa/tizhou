/** 本地日历日期工具：桌面主进程、Node 服务端与浏览器渲染层共用的纯函数，不依赖任何运行环境 */

export function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function localDateString(date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** UTC ISO 时间或 Date → 本地日期键 `YYYY-MM-DD`（跨北京时间零点去重时避免日期偏移） */
export function localDateKeyOf(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return localDateString(date)
}
