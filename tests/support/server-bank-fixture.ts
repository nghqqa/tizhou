// Node 服务端与题库发布管线共用的测试题库夹具：临时目录内搭一个带图片附件的小型 Markdown 知识库。
// 覆盖真实题库里会出现的三类边界：正常相对引用、站外/越界引用、指向题库目录之外的符号链接。
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

/** 现场拼一张 1×1 像素的合法 PNG（RGBA），不依赖外部图片文件 */
function pngWithPixel(pixel: [number, number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const checksum = Buffer.alloc(4)
    checksum.writeUInt32BE(crc32(typeAndData) >>> 0)
    return Buffer.concat([length, typeAndData, checksum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1, 0)
  header.writeUInt32BE(1, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, ...pixel]))),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/** 黑色 1×1 PNG */
export const PNG_BYTES = pngWithPixel([0, 0, 0, 255])
/** 红色 1×1 PNG：与 PNG_BYTES 内容不同，用于验证按内容哈希区分文件 */
export const PNG_BYTES_ALT = pngWithPixel([255, 0, 0, 255])
/** 蓝色 1×1 PNG：测试中途新增到题库里的图片 */
export const PNG_BYTES_BLUE = pngWithPixel([0, 0, 255, 255])
/** 仅带文件头与结束标记的 JPEG：测试只关心扩展名与字节是否原样复制，不要求浏览器能解码 */
export const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9
])

export interface FixtureVault {
  /** 临时根目录（题库与库外目录都在这里） */
  readonly dir: string
  /** 题库根目录 */
  readonly root: string
  /** 题库之外的目录：存放不应被发布的 secret.png */
  readonly outside: string
  /** 题库内指向 outside 的链接（Windows 为目录联接，其余平台为符号链接） */
  readonly linkPath: string
  /** 从题库里移走一个文件（正斜杠相对路径），用来制造「题库内容变化」 */
  remove: (relativePath: string) => void
  /** 往题库里写一个新文件 */
  write: (relativePath: string, bytes: Buffer | string) => void
  cleanup: () => void
}

function questionMarkdown(frontmatter: string, body: string): string {
  return `---\n${frontmatter}\n---\n${body}\n`
}

export function createFixtureVault(): FixtureVault {
  const dir = mkdtempSync(join(tmpdir(), 'tizhou-bank-'))
  const root = join(dir, 'vault')
  const outside = join(dir, 'outside')
  const linkPath = join(root, 'linked')
  mkdirSync(join(root, 'xingce', 'group'), { recursive: true })
  mkdirSync(join(root, 'shenlun'), { recursive: true })
  mkdirSync(join(root, 'attachments'), { recursive: true })
  mkdirSync(outside, { recursive: true })

  writeFileSync(join(root, 'attachments', 'fig1.png'), PNG_BYTES)
  writeFileSync(join(root, 'attachments', 'opt-a.png'), PNG_BYTES_ALT)
  writeFileSync(join(root, 'attachments', 'dup.png'), PNG_BYTES)
  writeFileSync(join(root, 'attachments', 'fig2.jpg'), JPEG_BYTES)
  writeFileSync(join(root, 'attachments', '图 2.png'), PNG_BYTES_ALT)
  writeFileSync(
    join(root, 'attachments', 'vector.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"/>'
  )
  writeFileSync(join(outside, 'secret.png'), PNG_BYTES_ALT)
  symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

  writeFileSync(
    join(root, 'xingce', 'q-image.md'),
    questionMarkdown(
      [
        'kind: question',
        'id: q-image',
        'subject: xingce',
        'category: 判断推理',
        'type: single',
        'answer: A',
        'difficulty: 2',
        'tags: [图形]'
      ].join('\n'),
      [
        '# 题目',
        '',
        '观察规律 ![题图](../attachments/fig1.png) 与 ![](<../attachments/图 2.png>)',
        '',
        'A. 选项A ![](../attachments/opt-a.png)',
        'B. 选项B',
        '',
        '## 解析',
        '',
        '解析配图 ![缺失](../attachments/missing.png)，原始 HTML 写法 <img src="../attachments/dup.png" width="10">',
        ''
      ].join('\n')
    )
  )
  writeFileSync(
    join(root, 'xingce', 'group', 'set.md'),
    questionMarkdown(
      [
        'kind: question',
        'id: q-encoded',
        'subject: xingce',
        'category: 资料分析',
        'questionType: single',
        'answer: B',
        'difficulty: 1',
        'options:',
        '  - key: A',
        '    text: 纯文字选项',
        '  - key: B',
        '    text: 图文混排选项',
        '    image: ../../attachments/fig2.jpg',
        'tags: [编码]'
      ].join('\n'),
      '# 题目\n\n带查询串与百分号编码的图片 ![](../../attachments/%E5%9B%BE%202.png?v=3#anchor)\n\n## 解析\n\n无图。\n'
    )
  )
  writeFileSync(
    join(root, 'xingce', 'q-plain.md'),
    questionMarkdown(
      [
        'kind: question',
        'id: q-plain',
        'subject: xingce',
        'category: 言语理解',
        'type: single',
        'answer: C',
        'difficulty: 1',
        'tags: [文字]'
      ].join('\n'),
      '# 题目\n\n纯文字题，没有任何附件。\n\n## 解析\n\n略。\n'
    )
  )
  writeFileSync(
    join(root, 'xingce', 'q-edge.md'),
    questionMarkdown(
      [
        'kind: question',
        'id: q-edge',
        'subject: xingce',
        'category: 常识判断',
        'type: single',
        'answer: A',
        'difficulty: 1',
        'tags: [边界]'
      ].join('\n'),
      [
        '# 题目',
        '',
        '站外图 ![站外](https://example.com/remote.png)、内联图 ![内联](data:image/png;base64,iVBORw0KGgo=)',
        '与不被收录的几种引用：',
        '',
        '- 越界 ![越界](../../../outside/secret.png)',
        '- 链接逃逸 ![逃逸](../linked/secret.png)',
        '- 非白名单类型 ![矢量](../attachments/vector.svg)',
        '',
        '## 解析',
        '',
        '略。'
      ].join('\n')
    )
  )
  writeFileSync(
    join(root, 'shenlun', 'doc-figure.md'),
    questionMarkdown(
      ['kind: knowledge', 'id: doc-figure', 'subject: shenlun', 'tags: [方法]'].join('\n'),
      '# 带图的方法文档\n\n正文里引用了一张与题目相同的图 ![](../attachments/fig1.png)\n'
    )
  )

  return {
    dir,
    root,
    outside,
    linkPath,
    remove: (relativePath) => rmSync(join(root, ...relativePath.split('/')), { force: true }),
    write: (relativePath, bytes) => {
      const target = join(root, ...relativePath.split('/'))
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, bytes)
    },
    cleanup: () => {
      // 先单独摘掉链接再删目录：确保不会沿着链接把库外目录一起递归删除
      try {
        unlinkSync(linkPath)
      } catch {
        // 链接已不存在
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

/** 题库里应当被发布的附件：键为题库内相对路径，值为源文件字节 */
export const EXPECTED_PUBLISHED_ASSETS: Record<string, Buffer> = {
  'attachments/fig1.png': PNG_BYTES,
  'attachments/opt-a.png': PNG_BYTES_ALT,
  'attachments/dup.png': PNG_BYTES,
  'attachments/fig2.jpg': JPEG_BYTES,
  'attachments/图 2.png': PNG_BYTES_ALT
}
