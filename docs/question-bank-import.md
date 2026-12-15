# 题库导入指南

本开源代码仓库与 Windows 桌面端安装包**不内含第三方大型题库数据**（仅带少量示例题体验功能）；在线网页端与 Android 预览版的公共题库另行独立托管挂载。桌面端使用者可根据下方三种零 API 费用渠道导入自己的资料或第三方开源数据：

## 能力边界（先读）

- **文字题（题干/选项/答案均为文字）**：可自动导入，配对校验通过后经人工审核入库。
- **含统计表/统计图的资料分析**：表格与图表只做保真保留（原图 + OCR 文本），数字与图例结构不做自动保证，发布前请对照原图核验。
- **图形推理图片题**：暂不支持自动识别图形规律和图片选项；原始页面会逐页保留，进人工审核，不自动生成可练习题目。

## 渠道一:工坊「直导题库」模式(推荐,扫描 PDF 也能吃)

适用:纸质题本/真题册的 PDF 或文本,含题本册 + 解析/答案册的成套资料。

1. 进入「知识构建」,原料目录选择包含题本与解析/答案的文件夹
2. 产物类型选 **直导题库(题本+解析/答案,零 API)**,勾选权利确认后开始
3. 扫描件自动走本地 OCR(首次使用先点「安装转换引擎」,含 OCR 组件约 200 MB,装在应用数据目录)
4. 题本与解析册自动分拣、按套号题号配对,直接发布入库

支持的答案版式:解析册【参考答案】标记块、书尾"1-5:BBDBC"分组答案页、独立答案文件。

## 渠道二:`tools/direct-import.mjs` 批量脚本

适用:大批量转换、需要跨库去重的场景。仓库内自带,用法:

```bash
# OpenExam sqlite 种子库 → 知识库 md(含题图 assets 拷贝)
node tools/direct-import.mjs build openexam <seed.db> <输出目录> <题图目录>

# OpenExam 整卷 JSON 目录(每卷一份 *-paper_.json) → 知识库 md。
# JSON 不含资料分析的材料文本：给 --material-db 指向 OpenExam 种子库(data/openexam.seed.db.gz 解压)按题 id 接回材料，
# --assets-dir 提供种子库 data/question-assets 解出的图片；两者缺省时资料题自动跳过
node tools/direct-import.mjs build openexam-json <jsonDir> <输出目录> [主库目录] [--material-db <seed.db>] [--assets-dir <图片目录>] [--backfill-papers]

# 考公题库快照(kaogong-bank sqlite) → 知识库 md。默认只转行测真题，--all 加模考题海；
# 附时政/申论真题/申论素材。给主库目录时做三级跨库去重(严格签名→宽松签名→资料分析题干包含)，
# --backfill-papers 把命中题的快照真题卷归属回填主库原题的 papers
node tools/direct-import.mjs build kaogong <db> <输出目录> <题图目录> [主库目录] [--all] [--backfill-papers]

# OCR 后的题本+解析目录 → 知识库 md(套号题号配对)
node tools/direct-import.mjs build pianduan600 <OCR目录> <输出目录>

# 申论训练书 OCR 文本 → 作答题(材料+题干)
node tools/direct-import.mjs build shenlun-essay <OCR文件> <书名> <输出目录>

# 跨库去重(保留 primary 版本)
node tools/direct-import.mjs dedup <主库目录> <次库目录>
```

生成后在应用「环境与数据 → Markdown 知识库 → 连接目录」选中输出目录即可。带 `papers` 试卷归属记录的题库可直接使用「真题原卷模考」。

## 渠道三:自建 Markdown 题库

任何满足 frontmatter 约定的 md 目录都可以直接连接为知识库,字段详见「应用设置 → Markdown 格式提示」。

## 关于第三方题库数据

社区存在公开的题库项目(如 [OpenExam](https://github.com/lmk1010/OpenExam),sqlite 种子库格式可用渠道二脚本转换)。**此类数据多来自公开整理，权利状态请按原项目协议评估并限于个人非商业学习；开源代码仓库本身仅保留转换与校验工具，不随仓库提交原始题库文件。**

## 注意

- 图片/表格扫描型资料分析题依赖材料图表,OCR 产物质量有限,建议优先使用自带图表资源的数据源
- 跨设备搬运已导入的题库:使用「应用设置 → 跨机迁移」
