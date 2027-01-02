// 领域契约统一入口（Barrel）：所有外部引用继续从 @shared/contracts 导入，
// 内部按领域拆分在 src/shared/contracts/* 下，避免千行单文件成为高冲突热点。
export * from './contracts/vault'
export * from './contracts/knowledge-builder'
export * from './contracts/study'
export * from './contracts/ai'
export * from './contracts/system'
export * from './contracts/workbench'
