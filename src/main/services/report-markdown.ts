// 学习报告 Markdown 渲染器已迁到 src/shared/report-markdown.ts（网页端在浏览器内生成下载内容，桌面主进程与本文件共用同一份实现）；
// 这里保留原导出路径，桌面宿主与既有测试的导入不变
export * from '../../shared/report-markdown'
