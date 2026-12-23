import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EssaySaveController } from '../src/renderer/src/services/exam-essay-save'
import { parseOcrWorkerLine, type OcrQualityPayload } from '../src/shared/ocr-payload'

const temporaryDirectories: string[] = []

function temporaryDirectory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(path)
  return path
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('v0.9.7: exam finish blocked by save failure', () => {
  it('exam.finish is not called when drain returns hasFailure=true', async () => {
    const finishSpy = vi.fn()
    const controller = new EssaySaveController(
      async () => {
        throw new Error('save failed')
      },
      () => {}
    )
    controller.markDirty('exam1', 'q1', '重要答案')
    await controller.flushPending()
    const result = await controller.drain()
    // Simulate finish() logic: only call finish if no failure
    if (!result.hasFailure) {
      finishSpy()
    }
    expect(result.hasFailure).toBe(true)
    expect(finishSpy).not.toHaveBeenCalled()
  })

  it('exam.finish is called after retryAll succeeds', async () => {
    const finishSpy = vi.fn()
    let callCount = 0
    const controller = new EssaySaveController(
      async () => {
        callCount++
        if (callCount === 1) throw new Error('first attempt fails')
      },
      () => {}
    )
    controller.markDirty('exam1', 'q1', '答案')
    await controller.flushPending()
    const failResult = await controller.drain()
    expect(failResult.hasFailure).toBe(true)
    // Don't call finish yet
    if (!failResult.hasFailure) finishSpy()
    expect(finishSpy).not.toHaveBeenCalled()
    // Retry and check again
    const retryResult = await controller.retryAll()
    expect(retryResult.hasFailure).toBe(false)
    if (!retryResult.hasFailure) finishSpy()
    expect(finishSpy).toHaveBeenCalledTimes(1)
  })

  it('two questions both fail, both retained, retryAll retries both', async () => {
    const savedQuestions = new Set<string>()
    let shouldFail = true
    const controller = new EssaySaveController(
      async (save) => {
        if (shouldFail) throw new Error('fail')
        savedQuestions.add(save.questionId)
      },
      () => {}
    )
    controller.markDirty('exam1', 'q1', 'A')
    await controller.flushPending()
    controller.markDirty('exam1', 'q2', 'B')
    await controller.flushPending()
    const failResult = await controller.drain()
    expect(failResult.failedQuestionIds).toContain('q1')
    expect(failResult.failedQuestionIds).toContain('q2')
    expect(failResult.failedQuestionIds).toHaveLength(2)
    // Retry all
    shouldFail = false
    const retryResult = await controller.retryAll()
    expect(retryResult.hasFailure).toBe(false)
    expect(savedQuestions).toContain('q1')
    expect(savedQuestions).toContain('q2')
  })
})

// OCR 引擎装在用户数据目录（约 200MB），CI runner 上不存在。
// 缺引擎时显式跳过真实 worker 集成测试（CI 属预期跳过）；本地安装转换引擎后照常运行。
const VENV_PYTHON = join(
  process.env.APPDATA ?? '',
  'tizhou',
  'knowledge-builder',
  'engine',
  '.venv',
  'Scripts',
  'python.exe'
)
const WORKER = join(process.cwd(), 'tools', 'ocr-worker.py')
const OCR_ENGINE_AVAILABLE = existsSync(VENV_PYTHON) && existsSync(WORKER)
if (!OCR_ENGINE_AVAILABLE) {
  console.warn(
    '[integration] OCR 引擎未安装——真实 worker 集成测试跳过（CI 环境属预期；本地安装转换引擎后会运行）'
  )
}

describe.skipIf(!OCR_ENGINE_AVAILABLE)('v0.9.7: real Python OCR worker integration', () => {
  function createTextPdf(dir: string): string {
    const pdfPath = join(dir, 'text-test.pdf')
    // Minimal valid PDF with text layer (Helvetica, single page)
    const content = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>
endobj
4 0 obj
<< /Length 290 >>
stream
BT /F1 12 Tf 50 700 Td (1. This is a test question about civil service examination.) Tj ET
BT /F1 12 Tf 50 670 Td (A. Option one for the question) Tj ET
BT /F1 12 Tf 50 640 Td (B. Option two for the question) Tj ET
BT /F1 12 Tf 50 610 Td (C. Option three for the question) Tj ET
BT /F1 12 Tf 50 580 Td (D. Option four for the question) Tj ET
endstream
endobj
5 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000250 00000 n 
0000000580 00000 n 
trailer
<< /Size 6 /Root 1 0 R >>
startxref
665
%%EOF`
    writeFileSync(pdfPath, content, 'binary')
    return pdfPath
  }

  function runWorker(inputPath: string, outputPath: string): string {
    const result = execFileSync(VENV_PYTHON, [WORKER, inputPath, outputPath], {
      timeout: 120000,
      encoding: 'utf8'
    })
    return result
  }

  function createScannedPdf(dir: string): string {
    const pdfPath = join(dir, 'scanned-test.pdf')
    // Create image-only PDF using Python PIL (image with text drawn on it)
    const script = `
from PIL import Image, ImageDraw, ImageFont
img = Image.new('RGB', (1240, 1754), 'white')
draw = ImageDraw.Draw(img)
font = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 28) if __import__('os').path.exists('C:/Windows/Fonts/msyh.ttc') else ImageFont.load_default()
draw.text((100, 200), '1. This is a scanned question about examination.', fill='black', font=font)
draw.text((100, 250), 'A. Scanned option one', fill='black', font=font)
draw.text((100, 300), 'B. Scanned option two', fill='black', font=font)
draw.text((100, 350), 'C. Scanned option three', fill='black', font=font)
draw.text((100, 400), 'D. Scanned option four', fill='black', font=font)
img.save(r'${pdfPath.replace(/\\/g, '\\\\')}', 'PDF', resolution=200)`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 30000 })
    return pdfPath
  }

  function createMixedPdf(dir: string): string {
    const pdfPath = join(dir, 'mixed-test.pdf')
    // Page 1: text layer, Page 2: scanned image
    const textPdf = createTextPdf(dir)
    const script = `
from PIL import Image, ImageDraw, ImageFont
import pypdfium2 as pdfium
img = Image.new('RGB', (1240, 1754), 'white')
draw = ImageDraw.Draw(img)
font = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 28) if __import__('os').path.exists('C:/Windows/Fonts/msyh.ttc') else ImageFont.load_default()
draw.text((100, 200), '5. This is a scanned page in mixed PDF.', fill='black', font=font)
draw.text((100, 250), 'A. Mixed option one', fill='black', font=font)
draw.text((100, 300), 'B. Mixed option two', fill='black', font=font)
img_path = r'${join(dir, 'scan-page.pdf').replace(/\\/g, '\\\\')}'
img.save(img_path, 'PDF', resolution=200)
# Merge text PDF + scan PDF
pdf1 = pdfium.PdfDocument(r'${textPdf.replace(/\\/g, '\\\\')}')
pdf2 = pdfium.PdfDocument(img_path)
dest = pdfium.PdfDocument.new()
for src in [pdf1, pdf2]:
    for i in range(len(src)):
        dest.import_pages(src, [i])
dest.save(r'${pdfPath.replace(/\\/g, '\\\\')}')`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 30000 })
    return pdfPath
  }

  // 合成 PDF 构建器（仅标准库，手写 PDF 对象）：供快路径门槛 / 渲染上限 / 协议纯净性用例复用
  const SYNTHETIC_PDF_BUILDER = String.raw`
def build_pdf(path, pages, page_size=(595, 842)):
    """每页一个 dict：text=文字层行列表，full_image=整页底图，body_image=正文配图，rects=正文矢量矩形数，top_rects=页眉带矢量矩形数，underlines=正文短细下划线数"""
    width, height = page_size
    image_no = 4
    kids = []
    objects = [
        (1, b'<< /Type /Catalog /Pages 2 0 R >>'),
        (2, b''),
        (3, b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
        (image_no, b'<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 3 >>\nstream\n' + bytes([255, 255, 255]) + b'\nendstream'),
    ]
    for index, spec in enumerate(pages):
        page_no = 5 + index * 2
        content_no = page_no + 1
        kids.append('%d 0 R' % page_no)
        ops = []
        if spec.get('full_image'):
            ops.append('q %s 0 0 %s 0 0 cm /Im0 Do Q' % (width, height))
        if spec.get('body_image'):
            ops.append('q %.1f 0 0 %.1f %.1f %.1f cm /Im0 Do Q' % (width * 0.3, height * 0.2, width * 0.2, height * 0.35))
        for r in range(spec.get('rects', 0)):
            ops.append('%d %d 90 50 re S' % (60 + (r % 4) * 100, 300 + (r // 4) * 60))
        for r in range(spec.get('underlines', 0)):
            ops.append('%d %d 36 1 re S' % (60 + (r % 5) * 90, 260 + (r // 5) * 30))
        for r in range(spec.get('top_rects', 0)):
            ops.append('%d %d 90 10 re S' % (60 + r * 100, height - 30))
        y = height - 60
        for line in spec.get('text', []):
            ops.append('BT /F1 11 Tf 1 0 0 1 40 %d Tm (%s) Tj ET' % (y, line))
            y -= 16
        stream = '\n'.join(ops).encode('latin-1', 'replace')
        objects.append((page_no, ('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %s %s] /Resources << /Font << /F1 3 0 R >> /XObject << /Im0 %d 0 R >> >> /Contents %d 0 R >>' % (width, height, image_no, content_no)).encode()))
        objects.append((content_no, b'<< /Length ' + str(len(stream)).encode() + b' >>\nstream\n' + stream + b'\nendstream'))
    objects[1] = (2, ('<< /Type /Pages /Kids [%s] /Count %d >>' % (' '.join(kids), len(pages))).encode())
    out = [b'%PDF-1.4']
    offsets = {}
    for obj_no, body in objects:
        offsets[obj_no] = sum(len(part) + 1 for part in out)
        out.append(('%d 0 obj\n' % obj_no).encode() + body + b'\nendobj')
    xref_pos = sum(len(part) + 1 for part in out)
    max_no = max(no for no, _ in objects)
    out.append(('xref\n0 %d\n' % (max_no + 1)).encode() + b'0000000000 65535 f \n')
    for no in range(1, max_no + 1):
        out.append(('%010d 00000 n \n' % offsets.get(no, 0)).encode())
    out.append(('trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF' % (max_no + 1, xref_pos)).encode())
    Path(path).write_bytes(b'\n'.join(out))
`

  it('processes pure text-layer PDF and reports textLayerPages > 0', { timeout: 120000 }, () => {
    const dir = temporaryDirectory('tizhou-ocr-text-')
    const pdfPath = createTextPdf(dir)
    const outPath = join(dir, 'output.md')
    const stdout = runWorker(pdfPath, outPath)
    const lines = stdout.trim().split('\n')
    const lastLine = lines[lines.length - 1]!
    const payload = parseOcrWorkerLine(lastLine)
    expect(payload?.type).toBe('quality')
    const quality = payload as OcrQualityPayload
    expect(quality.totalPages).toBe(1)
    expect(quality.textLayerPages).toBe(1)
    expect(quality.ocrPages).toBe(0)
    const content = readFileSync(outPath, 'utf8')
    expect(content).toContain('test question')
  })

  it('processes scanned PDF with OCR and reports ocrPages > 0', { timeout: 180000 }, () => {
    const dir = temporaryDirectory('tizhou-ocr-scan-')
    const pdfPath = createScannedPdf(dir)
    const outPath = join(dir, 'output.md')
    const stdout = runWorker(pdfPath, outPath)
    const lines = stdout.trim().split('\n')
    const lastLine = lines[lines.length - 1]!
    const payload = parseOcrWorkerLine(lastLine)
    expect(payload?.type).toBe('quality')
    const quality = payload as OcrQualityPayload
    expect(quality.totalPages).toBe(1)
    expect(quality.ocrPages).toBe(1)
    expect(quality.textLayerPages).toBe(0)
    expect(quality.averageConfidence).toBeDefined()
    // Output should contain OCR-recognized text
    const content = readFileSync(outPath, 'utf8')
    expect(content.length).toBeGreaterThan(20)
  })

  it(
    'processes mixed PDF: text-layer page + scanned page in correct order',
    { timeout: 180000 },
    () => {
      const dir = temporaryDirectory('tizhou-ocr-mixed-')
      const pdfPath = createMixedPdf(dir)
      const outPath = join(dir, 'output.md')
      const stdout = runWorker(pdfPath, outPath)
      const lines = stdout.trim().split('\n')
      const lastLine = lines[lines.length - 1]!
      const payload = parseOcrWorkerLine(lastLine)
      expect(payload?.type).toBe('quality')
      const quality = payload as OcrQualityPayload
      expect(quality.totalPages).toBe(2)
      expect(quality.textLayerPages).toBe(1)
      expect(quality.ocrPages).toBe(1)
      // Confidence should only be from OCR page, not text-layer
      expect(quality.averageConfidence).toBeDefined()
      expect(quality.ocrLineCount).toBeGreaterThan(0)
      // Output should contain both text-layer and OCR content
      const content = readFileSync(outPath, 'utf8')
      expect(content).toContain('test question') // from text layer
      expect(content).toContain('scanned page') // from OCR
    }
  )

  it('parses real worker output through shared parseOcrWorkerLine', { timeout: 120000 }, () => {
    const dir = temporaryDirectory('tizhou-ocr-shared-')
    const pdfPath = createTextPdf(dir)
    const outPath = join(dir, 'output.md')
    const stdout = runWorker(pdfPath, outPath)
    const lines = stdout.trim().split('\n')
    // Every JSON line should be parseable by the shared module
    let progressCount = 0
    let qualityCount = 0
    for (const line of lines) {
      const payload = parseOcrWorkerLine(line)
      if (!payload) continue
      if (payload.type === 'progress') progressCount++
      if (payload.type === 'quality') qualityCount++
    }
    expect(qualityCount).toBe(1) // Exactly one final report
    expect(progressCount).toBeGreaterThanOrEqual(1) // At least one progress event
  })

  it('preprocess_for_ocr 漂白浅灰与浅彩水印并保护深黑与彩色印刷文字', () => {
    const script = `
import importlib.util, numpy as np
spec = importlib.util.spec_from_file_location('ocr_worker', r'${WORKER.replace(/\\/g, '\\\\')}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
# 轻微底灰扫描页（225）上的浅灰水印、浅彩水印、深黑字、蓝色重点字、亮红重点字
img = np.full((600, 600, 3), 225, dtype=np.uint8)
img[50:120, 50:300] = [210, 210, 210]    # 浅灰水印
img[150:220, 50:300] = [235, 170, 170]   # 浅粉水印
img[300:340, 50:300] = [25, 25, 25]      # 深黑印刷字
img[360:400, 50:300] = [40, 130, 235]    # 蓝色标题/重点字
img[420:460, 50:300] = [230, 80, 60]     # 亮红重点字
img[480:520, 50:300] = [140, 180, 230]   # 中饱和浅蓝印刷标题
img[530:570, 50:300] = [235, 140, 120]   # 中饱和浅红印刷重点字
out = mod.preprocess_for_ocr(img)
assert out.shape == img.shape and out.dtype == np.uint8
assert int(out[80, 150].min()) == 255
assert int(out[180, 150].min()) == 255
assert int(out[320, 150].max()) < 40
# 蓝字与亮红字不得被漂白或严重漂淡
assert int(out[380, 150, 0]) < 80 and int(out[380, 150, 2]) > 180
assert int(out[440, 150, 0]) > 180 and int(out[440, 150, 2]) < 100
# 中饱和浅蓝/浅红标题不得被水印漂白置白，保留可辨色彩对比度
assert int(out[500, 150, 0]) <= 150 and int(out[500, 150, 2]) >= 210
assert int(out[550, 150, 0]) >= 210 and int(out[550, 150, 2]) <= 135
assert mod.RENDER_DPI >= 260
`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 30000 })
  })

  it('strip_edge_noise 仅剔除同槽位跨页重复页眉小图，不误删正文图与页顶独立小图', () => {
    const script = `
import importlib.util
spec = importlib.util.spec_from_file_location('ocr_worker', r'${WORKER.replace(/\\/g, '\\\\')}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
# 场景1：2页文档每页同槽位页眉 Logo 剔除、正文大图保留
regions = [
  {'type': 'image', 'page': 0, 'bbox': [50, 20, 180, 90], 'imgPath': 'images/logo1.png', 'text': ''},
  {'type': 'image', 'page': 1, 'bbox': [50, 22, 180, 92], 'imgPath': 'images/logo2.png', 'text': ''},
  {'type': 'image', 'page': 0, 'bbox': [100, 220, 800, 520], 'imgPath': 'images/chart.png', 'text': ''},
]
md = '![](images/logo1.png)\\n\\n正文\\n\\n![](images/chart.png)\\n\\n![](images/logo2.png)'
new_md, removed, _ = mod.strip_edge_noise(md, regions)
assert 'logo1.png' not in new_md and 'logo2.png' not in new_md
assert 'chart.png' in new_md and removed == 2
assert regions[0]['type'] == 'discarded' and regions[1]['type'] == 'discarded' and regions[2]['type'] == 'image'

# 场景2：多页文档中，同槽位重复>=3页的右上角二维码被剔除，但不同槽位的页顶图推小图必须保留
regions2 = [
  {'type': 'image', 'page': 0, 'bbox': [820, 18, 910, 108], 'imgPath': 'images/qr0.png', 'text': ''},
  {'type': 'image', 'page': 1, 'bbox': [822, 20, 912, 110], 'imgPath': 'images/qr1.png', 'text': ''},
  {'type': 'image', 'page': 2, 'bbox': [818, 19, 908, 109], 'imgPath': 'images/qr2.png', 'text': ''},
  {'type': 'image', 'page': 3, 'bbox': [60, 20, 260, 120], 'imgPath': 'images/top_q1.png', 'text': ''},
  {'type': 'image', 'page': 4, 'bbox': [420, 25, 620, 125], 'imgPath': 'images/top_q2.png', 'text': ''},
]
md2 = '\\n'.join(f'![]({r["imgPath"]})' for r in regions2)
new_md2, removed2, _ = mod.strip_edge_noise(md2, regions2)
assert removed2 == 3
assert 'qr0.png' not in new_md2 and 'qr1.png' not in new_md2 and 'qr2.png' not in new_md2
assert 'top_q1.png' in new_md2 and 'top_q2.png' in new_md2
assert regions2[3]['type'] == 'image' and regions2[4]['type'] == 'image'

# 场景3：提供真实图片目录时，同槽位跨 4 页的不同内容题图（视觉不同源）绝不被误删，
# 同槽位跨 4 页的相同页眉 Logo（允许微偏移）正常剔除
import tempfile, numpy as np
from pathlib import Path
from PIL import Image

with tempfile.TemporaryDirectory() as td:
  img_dir = Path(td)
  # 4 张视觉完全不同的题干几何小图，落在相同页顶左槽位
  for idx in range(4):
    canvas = np.full((64, 64), 255, dtype=np.uint8)
    if idx == 0:
      canvas[8:28, 8:56] = 20
    elif idx == 1:
      canvas[36:56, 8:56] = 20
    elif idx == 2:
      canvas[8:56, 8:26] = 20
    else:
      canvas[8:56, 38:56] = 20
    Image.fromarray(canvas, mode='L').save(img_dir / f'q_{idx}.png')
  # 4 张相同页眉 Logo（带 1px 微偏移），落在相同页顶右槽位
  base_logo = np.full((64, 64), 255, dtype=np.uint8)
  base_logo[12:52, 12:24] = 30
  base_logo[12:24, 12:52] = 30
  base_logo[36:52, 36:52] = 30
  for idx in range(4):
    shifted = np.roll(base_logo, shift=(idx % 2, (idx // 2) % 2), axis=(0, 1))
    Image.fromarray(shifted, mode='L').save(img_dir / f'logo_{idx}.png')
  regions3 = []
  for idx in range(4):
    regions3.append({'type': 'image', 'page': idx, 'bbox': [60, 20, 220, 110], 'imgPath': f'images/q_{idx}.png', 'text': ''})
    regions3.append({'type': 'image', 'page': idx, 'bbox': [820, 18, 910, 108], 'imgPath': f'images/logo_{idx}.png', 'text': ''})
  md3 = '\\n'.join(f'![]({r["imgPath"]})' for r in regions3)
  new_md3, removed3, _ = mod.strip_edge_noise(md3, regions3, images_dir=img_dir)
  assert removed3 == 4
  for idx in range(4):
    assert f'q_{idx}.png' in new_md3
    assert f'logo_{idx}.png' not in new_md3
    assert regions3[idx * 2]['type'] == 'image'
    assert regions3[idx * 2 + 1]['type'] == 'discarded'

# 场景4：无图片目录的 20 页长文档中，偶发 3 页落在同槽位（<25% 占比）不整簇误删
regions4 = [
  {'type': 'image', 'page': 0, 'bbox': [60, 20, 220, 110], 'imgPath': 'images/p0.png', 'text': ''},
  {'type': 'image', 'page': 6, 'bbox': [62, 22, 222, 112], 'imgPath': 'images/p6.png', 'text': ''},
  {'type': 'image', 'page': 12, 'bbox': [58, 19, 218, 109], 'imgPath': 'images/p12.png', 'text': ''},
  {'type': 'text', 'page': 19, 'bbox': [60, 300, 900, 360], 'text': '末页正文'},
]
md4 = '\\n'.join(f'![]({r["imgPath"]})' for r in regions4 if r['type'] == 'image')
new_md4, removed4, _ = mod.strip_edge_noise(md4, regions4)
assert removed4 == 0
assert 'p0.png' in new_md4 and 'p6.png' in new_md4 and 'p12.png' in new_md4
`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 30000 })
  })

  it('strip_edge_noise 绝不因纯数字页码/套标题 discarded 块挖空正文年份或表格数值', () => {
    const script = `
import importlib.util
spec = importlib.util.spec_from_file_location('ocr_worker', r'${WORKER.replace(/\\/g, '\\\\')}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
regions = [
  {'type': 'discarded', 'page': 0, 'bbox': [50, 940, 100, 970], 'imgPath': '', 'text': '016'},
  {'type': 'discarded', 'page': 1, 'bbox': [50, 940, 100, 970], 'imgPath': '', 'text': '105'},
  {'type': 'discarded', 'page': 0, 'bbox': [60, 20, 200, 60], 'imgPath': '', 'text': '练习题 01套'},
  {'type': 'discarded', 'page': 0, 'bbox': [500, 20, 900, 60], 'imgPath': '', 'text': '一手最全公考资源加微信 SYA547'},
]
md = '\\n'.join([
  '# 练习题 01套',
  '2015～2016年中国生活服务电商市场交易规模统计表',
  '<table><tr><td>长春</td><td>2.016</td><td>1050</td></tr></table>',
  '7.（2018国考）如按2016年移动出行市场同比增长趋势估算，增速105%： 一手最全公考资源加微信 SYA547',
  '016',
])
cleaned, removed, _ = mod.strip_edge_noise(md, regions)
assert '练习题 01套' in cleaned
assert '2015～2016年' in cleaned
assert '<td>2.016</td><td>1050</td>' in cleaned
assert '如按2016年移动出行市场' in cleaned
assert '增速105%' in cleaned
assert '一手最全公考资源加微信 SYA547' not in cleaned
# 孤立页码行 016 整行剔除，不影响正文 2016
assert [l.strip() for l in cleaned.splitlines() if l.strip() == '016'] == []
assert removed >= 2
`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 30000 })
  })

  it('split_inline_options 支持 A-B / C-D / 题干+A-D 拆分，且不误伤正文与表格', () => {
    const script = `
import importlib.util
spec = importlib.util.spec_from_file_location('ocr_worker', r'${WORKER.replace(/\\/g, '\\\\')}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert mod.split_inline_options('A．75 本 B．77 本') == ['A．75 本', 'B．77 本']
assert mod.split_inline_options('C. 352.5 D. 290.2') == ['C. 352.5', 'D. 290.2']
assert mod.split_inline_options('之比是？A. 7:2 B. 4:1C. 15:4 D. 17:8') == [
  '之比是？', 'A. 7:2', 'B. 4:1', 'C. 15:4', 'D. 17:8'
]
assert mod.split_inline_options('B. 6920C. 7712 D. 7800') == ['B. 6920', 'C. 7712', 'D. 7800']
assert mod.split_inline_options('以下是？A. A>B>C B. A>C>BC. B>C>A D. C>B>A') == [
  '以下是？', 'A. A>B>C', 'B. A>C>B', 'C. B>C>A', 'D. C>B>A'
]
assert mod.split_inline_options('问总收入多少？ A. 100 B. 200 C. 300 D. 400') == [
  '问总收入多少？', 'A. 100', 'B. 200', 'C. 300', 'D. 400'
]
# 正文中间偶发 B. ... C. ... 不误切
body = '据统计B. 某人认为C. 某事不符合要求'
assert mod.split_inline_options(body) == [body]
# 表格行不切
tbl = '<table><tr><td>A. 1</td><td>B. 2</td></tr></table>'
assert mod.split_inline_options(tbl) == [tbl]
# filter_lines 对文字层跨页长页眉与孤立第N页生效，同时拆开同行横排选项
pages = [
  [
    {'text': '关注“花生十三”公众号，每日图推、类比、速算等', 'top': 0, 'bottom': 0, 'score': 1.0},
    {'text': f'第 {i + 1} 页', 'top': 0, 'bottom': 0, 'score': 1.0},
    {'text': f'{i + 1}. 题目{i + 1}？', 'top': 0, 'bottom': 0, 'score': 1.0},
    {'text': 'A. 10 B. 20', 'top': 0, 'bottom': 0, 'score': 1.0},
    {'text': 'C. 30 D. 40', 'top': 0, 'bottom': 0, 'score': 1.0},
  ]
  for i in range(4)
]
kept, quality = mod.filter_lines(pages, [None] * 4, ['text-layer'] * 4)
assert quality['removedPageNumbers'] == 4
assert quality['removedNoiseLines'] == 4
assert kept[0] == ['1. 题目1？', 'A. 10', 'B. 20', 'C. 30', 'D. 40']
# 正向 PDF OCR 引擎默认关闭 180° 方向分类器（防纯数字倒翻与整行丢失）
engine = mod.create_pdf_ocr_engine()
assert engine.use_cls is False
`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 60000 })
  })

  it(
    'run_structured 对纯文字层 PDF 走快路径并输出与正文严格对齐的 _pages.json',
    { timeout: 60000 },
    () => {
      const dir = temporaryDirectory('tizhou-ocr-struct-fast-')
      const fixturePdf = join(process.cwd(), 'fixtures', 'text-only.pdf')
      const outPath = join(dir, 'output.md')
      const stdout = execFileSync(VENV_PYTHON, [WORKER, fixturePdf, outPath, '--structured'], {
        timeout: 60000,
        encoding: 'utf8'
      })
      const lastLine = stdout.trim().split('\n').pop() ?? ''
      const payload = parseOcrWorkerLine(lastLine)
      expect(payload?.type).toBe('quality')
      const quality = payload as OcrQualityPayload
      expect(quality.ocrPages).toBe(0)
      expect(quality.textLayerPages).toBeGreaterThan(0)
      const mdLines = readFileSync(outPath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
      const manifest = JSON.parse(readFileSync(join(dir, 'images', '_pages.json'), 'utf8')) as {
        pages: Array<{ pageNumber: number; lines: string[] }>
      }
      const manifestLines = manifest.pages.flatMap((page) => page.lines)
      expect(manifestLines).toEqual(mdLines)
    }
  )

  it('order_ocr_lines 精准分离左右交替边栏批注，且绝不误切单栏或 2×2 选项页', () => {
    const script = `
import importlib.util
spec = importlib.util.spec_from_file_location('ocr_worker', r'${WORKER.replace(/\\/g, '\\\\')}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

W, H = 2000, 2800
# 场景1：左侧批注栏（x: 120..500）+ 右侧主解析栏（x: 620..1850），交错排列
left_sidebar_lines = [
  {'text': '1. 2021年全国发电量约多少：', 'left': 620, 'right': 1750, 'top': 350, 'bottom': 390, 'score': 0.99},
  {'text': '①花生批注：', 'left': 120, 'right': 360, 'top': 370, 'bottom': 405, 'score': 0.98},
  {'text': 'A. 6570', 'left': 650, 'right': 850, 'top': 420, 'bottom': 455, 'score': 0.99},
  {'text': 'B=8059 R=4.5%', 'left': 120, 'right': 420, 'top': 435, 'bottom': 465, 'score': 0.98},
  {'text': '【参考答案】C', 'left': 650, 'right': 1020, 'top': 500, 'bottom': 535, 'score': 0.99},
  {'text': '800 36 -30', 'left': 130, 'right': 390, 'top': 520, 'bottom': 555, 'score': 0.97},
  {'text': '【实战解析】定位材料第一段，求得A≈7710，选C。', 'left': 620, 'right': 1840, 'top': 580, 'bottom': 620, 'score': 0.99},
  {'text': 'A≈7710', 'left': 140, 'right': 340, 'top': 610, 'bottom': 645, 'score': 0.98},
  {'text': '2. 2022年用电量增长多少：', 'left': 620, 'right': 1720, 'top': 1150, 'bottom': 1190, 'score': 0.99},
  {'text': '②花生批注：415份数法', 'left': 120, 'right': 460, 'top': 1180, 'bottom': 1215, 'score': 0.98},
]
ordered_l = mod.order_ocr_lines(left_sidebar_lines, W, H)
texts_l = [x['text'] for x in ordered_l]
assert texts_l[:5] == [
  '1. 2021年全国发电量约多少：',
  'A. 6570',
  '【参考答案】C',
  '【实战解析】定位材料第一段，求得A≈7710，选C。',
  '2. 2022年用电量增长多少：',
]
assert texts_l[5] == '①花生批注：'

# 场景2：右侧批注栏（x: 1500..1880）+ 左侧主解析栏（x: 150..1360）
right_sidebar_lines = [
  {'text': '1. 某高校有甲乙丙三个专业，男女人数之比是？', 'left': 150, 'right': 1340, 'top': 350, 'bottom': 390, 'score': 0.99},
  {'text': '①花生批注：', 'left': 1520, 'right': 1760, 'top': 370, 'bottom': 405, 'score': 0.98},
  {'text': '【参考答案】D', 'left': 150, 'right': 520, 'top': 500, 'bottom': 535, 'score': 0.99},
  {'text': '赋值法使用时机：', 'left': 1520, 'right': 1860, 'top': 520, 'bottom': 555, 'score': 0.98},
  {'text': '【实战解析】根据比例赋值总人数200人，得17:8。', 'left': 150, 'right': 1350, 'top': 620, 'bottom': 660, 'score': 0.99},
  {'text': '①只有比例关系', 'left': 1520, 'right': 1850, 'top': 640, 'bottom': 675, 'score': 0.98},
  {'text': '2. 第二题题干内容测试长度足够长', 'left': 150, 'right': 1200, 'top': 1150, 'bottom': 1190, 'score': 0.99},
  {'text': '②无具体数字', 'left': 1520, 'right': 1820, 'top': 1170, 'bottom': 1205, 'score': 0.98},
]
ordered_r = mod.order_ocr_lines(right_sidebar_lines, W, H)
assert [x['text'] for x in ordered_r[:4]] == [
  '1. 某高校有甲乙丙三个专业，男女人数之比是？',
  '【参考答案】D',
  '【实战解析】根据比例赋值总人数200人，得17:8。',
  '2. 第二题题干内容测试长度足够长',
]

# 场景3：普通单栏题本（题干横跨全宽 + 2x2 选项）绝不误切
single_col = [
  {'text': '1. 下列关于经济发展的说法正确的一项是哪一项？', 'left': 150, 'right': 1800, 'top': 350, 'bottom': 390, 'score': 0.99},
  {'text': 'A. 10%', 'left': 180, 'right': 400, 'top': 420, 'bottom': 455, 'score': 0.99},
  {'text': 'B. 20%', 'left': 1050, 'right': 1280, 'top': 420, 'bottom': 455, 'score': 0.99},
  {'text': 'C. 30%', 'left': 180, 'right': 400, 'top': 480, 'bottom': 515, 'score': 0.99},
  {'text': 'D. 40%', 'left': 1050, 'right': 1280, 'top': 480, 'bottom': 515, 'score': 0.99},
  {'text': '2. 下列关于社会治理的表述不正确的是哪一项？', 'left': 150, 'right': 1780, 'top': 600, 'bottom': 640, 'score': 0.99},
  {'text': 'A. 选项甲', 'left': 180, 'right': 420, 'top': 680, 'bottom': 715, 'score': 0.99},
  {'text': 'B. 选项乙', 'left': 1050, 'right': 1300, 'top': 680, 'bottom': 715, 'score': 0.99},
  {'text': 'C. 选项丙', 'left': 180, 'right': 420, 'top': 740, 'bottom': 775, 'score': 0.99},
  {'text': 'D. 选项丁', 'left': 1050, 'right': 1300, 'top': 740, 'bottom': 775, 'score': 0.99},
]
assert [x['text'] for x in mod.order_ocr_lines(single_col, W, H)] == [x['text'] for x in single_col]

# 场景4：高频【参考答案】B 等解析结构标签跨 ≥50% 页出现时绝不可被 filter_lines 当作页眉误删
sol_pages = [
  [
    {'text': '花生十三言语理解解析', 'left': 700, 'right': 1200, 'top': 40, 'bottom': 75, 'score': 0.99},
    {'text': f'{i + 1}. 某题干示例文本用于测试解析过滤逻辑。', 'left': 150, 'right': 1300, 'top': 300, 'bottom': 340, 'score': 0.99},
    {'text': '【参考答案】B', 'left': 150, 'right': 480, 'top': 380, 'bottom': 420, 'score': 0.99},
    {'text': '【题型与文段类型】中心理解，总分结构', 'left': 150, 'right': 850, 'top': 430, 'bottom': 470, 'score': 0.99},
    {'text': '【实战解析】文段开篇提出核心观点，对应 B 项。', 'left': 150, 'right': 1200, 'top': 490, 'bottom': 530, 'score': 0.99},
  ]
  for i in range(6)
]
kept_sol, _ = mod.filter_lines(sol_pages, [H] * 6, ['ocr'] * 6)
assert all('【参考答案】B' in p for p in kept_sol), f'lost answer line: {kept_sol}'
assert all('花生十三言语理解解析' not in p for p in kept_sol), f'header not removed: {kept_sol}'
`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 30000 })
  })

  it('split_inline_options 不误拆汉字枚举标签与图表编号，仍拆题干粘连的真选项', () => {
    const script = `
import importlib.util
spec = importlib.util.spec_from_file_location('ocr_worker', r'${WORKER.replace(/\\/g, '\\\\')}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
# 汉字紧贴字母 + 顿号，且各字母前的词干相同：枚举标签，不拆
for label in ('如图，连接点A、点B、点C三点共线', '富含维生素A、维生素B、维生素C的食物', '型号A、型号B、型号C'):
    assert mod.split_inline_options(label) == [label], label
# 汉字紧贴字母 + 点号 + 紧跟数字：图表编号，不拆
for figure in ('数据见表A.1和图B.2', '详见附表A.1、附表B.2所示', '如图A.1 B.2所示', '如图A.1所示，B.2为'):
    assert mod.split_inline_options(figure) == [figure], figure
# 题干紧贴的真选项（顿号 / 无空格数字 / 单字选项 / 带汉字单位 / 百分号）照常拆分
assert mod.split_inline_options('下列正确的是A、甲B、乙C、丙D、丁') == [
    '下列正确的是', 'A、甲', 'B、乙', 'C、丙', 'D、丁'
]
assert mod.split_inline_options('结果为A.2 B.3 C.4 D.5') == ['结果为', 'A.2', 'B.3', 'C.4', 'D.5']
assert mod.split_inline_options('结果为A.1B.2C.3D.4') == ['结果为', 'A.1', 'B.2', 'C.3', 'D.4']
assert mod.split_inline_options('的是A、是B、否') == ['的是', 'A、是', 'B、否']
assert mod.split_inline_options('A.1万元B.2万元C.3万元D.4万元') == [
    'A.1万元', 'B.2万元', 'C.3万元', 'D.4万元'
]
assert mod.split_inline_options('以下正确的是A.1万元B.2万元C.3万元D.4万元') == [
    '以下正确的是', 'A.1万元', 'B.2万元', 'C.3万元', 'D.4万元'
]
assert mod.split_inline_options('同比增长率为A.12%B.15%C.18%D.20%') == [
    '同比增长率为', 'A.12%', 'B.15%', 'C.18%', 'D.20%'
]
assert mod.split_inline_options('总支出为多少万元A.1万元B.2万元C.3万元D.4万元') == [
    '总支出为多少万元', 'A.1万元', 'B.2万元', 'C.3万元', 'D.4万元'
]
assert mod.split_inline_options('见图A.1和表B.2的结果为A.1万元B.2万元') == [
    '见图A.1和表B.2的结果为', 'A.1万元', 'B.2万元'
]
assert mod.split_inline_options('见附件A.1、附件B.2所示') == ['见附件A.1、附件B.2所示']
# 同行先出现枚举标签、后出现真选项：放弃标签序列，退而拆出真选项
assert mod.split_inline_options('连接点A、点B、点C，下列正确的是A、甲B、乙') == [
    '连接点A、点B、点C，下列正确的是', 'A、甲', 'B、乙'
]
# filter_lines 链路同样保留枚举标签整行
kept, _ = mod.filter_lines(
    [[{'text': '如图，连接点A、点B、点C三点共线', 'top': 0, 'bottom': 0, 'score': 1.0}]], [None], ['text-layer']
)
assert kept[0] == ['如图，连接点A、点B、点C三点共线']
`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 30000 })
  })

  it('strip_edge_noise 剥离页眉小图按完整文件名匹配，且不吞掉换行拼接相邻行', () => {
    const script = `
import copy, importlib.util
spec = importlib.util.spec_from_file_location('ocr_worker', r'${WORKER.replace(/\\/g, '\\\\')}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
# 2 页同槽位页眉 Logo：跨页重复 >= 2 页即判为页眉小图（strip_edge_noise 会就地改写 region，故逐次深拷贝）
regions = [
  {'type': 'image', 'page': 0, 'bbox': [50, 20, 180, 90], 'imgPath': 'images/logo.png', 'text': ''},
  {'type': 'image', 'page': 1, 'bbox': [50, 22, 180, 92], 'imgPath': 'images/logo.png', 'text': ''},
]
# 路径边界：仅末段文件名完全相同的引用被剥离，my-logo.png / logo.png.bak 等正文图不受牵连
md = '\\n'.join(['前文', '', '![](images/my-logo.png)', '', '![](images/logo.png)', '', '![](images/logo.png.bak)', '', '后文'])
cleaned, removed, _ = mod.strip_edge_noise(md, copy.deepcopy(regions))
assert cleaned.splitlines() == ['前文', '', '![](images/my-logo.png)', '', '![](images/logo.png.bak)', '', '后文']
assert removed == 1
# 嵌在文字行内的页眉小图：保留换行，不把题干与下一行选项拼成一行
md2 = '\\n'.join(['题干文字![](images/logo.png)', '', 'A. 选项一', 'B. 选项二'])
cleaned2, removed2, _ = mod.strip_edge_noise(md2, copy.deepcopy(regions))
assert cleaned2.splitlines() == ['题干文字', '', 'A. 选项一', 'B. 选项二'] and removed2 == 1
cleaned3, removed3, _ = mod.strip_edge_noise('题干 ![](images/logo.png)\\n下一行', copy.deepcopy(regions))
assert cleaned3.splitlines() == ['题干', '下一行'] and removed3 == 1
# 独占一行的页眉小图：连同其后空白一并清除，保持既有输出
cleaned4, removed4, _ = mod.strip_edge_noise('![](images/logo.png)\\n\\n# 标题\\n\\n正文', copy.deepcopy(regions))
assert cleaned4.splitlines() == ['# 标题', '', '正文'] and removed4 == 1
`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 30000 })
  })

  it('can_use_text_layer_fast_path 收紧门槛：小文档零配图、矢量密集页与整页大图短文字层不走快路径', () => {
    const script = `
import importlib.util, tempfile
from pathlib import Path
import pypdfium2 as pdfium
${SYNTHETIC_PDF_BUILDER}
spec = importlib.util.spec_from_file_location('ocr_worker', r'${WORKER.replace(/\\/g, '\\\\')}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
LONG_TEXT = ['Question line %02d with enough words for the text layer check' % i for i in range(10)]
SHORT_TEXT = ['Watermark text overlay line AB', 'Watermark text overlay line CD']

def decide(pages):
    with tempfile.TemporaryDirectory() as td:
        pdf_path = Path(td) / 'case.pdf'
        build_pdf(pdf_path, pages)
        document = pdfium.PdfDocument(str(pdf_path))
        try:
            return mod.can_use_text_layer_fast_path(document)
        finally:
            document.close()

# 纯文字层（少量装饰矢量 / 页眉横线 / 逻辑填空短细下划线）仍走快路径并返回逐页文字层
ok, texts = decide([{'text': LONG_TEXT, 'rects': 3, 'top_rects': 2, 'underlines': 15}] * 3)
assert ok is True and len(texts) == 3 and all(len(t) >= 50 for t in texts)
# 小文档（<= 6 页）出现 1 页正文配图：不再宽容，整本不走快路径
assert decide([{'text': LONG_TEXT}, {'text': LONG_TEXT, 'body_image': True}, {'text': LONG_TEXT}])[0] is False
# 更大文档保持既有 15% 宽容：20 页中 1 页正文配图仍走快路径，4 页则不走
ok, texts = decide([{'text': LONG_TEXT}] * 19 + [{'text': LONG_TEXT, 'body_image': True}])
assert ok is True and len(texts) == 20
assert decide([{'text': LONG_TEXT, 'body_image': True}] * 4 + [{'text': LONG_TEXT}] * 16)[0] is False
# 矢量密集页（正文区 12 个矢量矩形，形如矢量表格 / 图形）不走快路径
assert decide([{'text': LONG_TEXT}, {'text': LONG_TEXT, 'rects': 12}, {'text': LONG_TEXT}])[0] is False
assert decide([{'text': LONG_TEXT, 'rects': 12}] * 2 + [{'text': LONG_TEXT}] * 5)[0] is False
# 带整页底图水印的纯文字层题本（文字层充足）仍走快路径；少数稀疏页不误判
ok, texts = decide([{'text': LONG_TEXT, 'full_image': True}] * 4)
assert ok is True and len(texts) == 4
ok, texts = decide([{'text': LONG_TEXT, 'full_image': True}] * 3 + [{'text': SHORT_TEXT, 'full_image': True}])
assert ok is True and len(texts) == 4
# 整页大图 + 文字层偏短：带水印文字层的扫描件不走快路径（真实内容只在位图里）
assert decide([{'text': SHORT_TEXT, 'full_image': True}] * 4)[0] is False
assert decide([{'text': SHORT_TEXT, 'full_image': True}])[0] is False
# 文字层不足 50 字符：维持既有行为
assert decide([{'text': ['short']}])[0] is False
`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 60000 })
  })

  it('OCR 质量统计对 0 置信度如实上报并告警，超大页渲染受最长边与总像素上限约束', () => {
    const script = `
import contextlib, importlib.util, io, json, sys, tempfile
from pathlib import Path
import pypdfium2 as pdfium
${SYNTHETIC_PDF_BUILDER}
spec = importlib.util.spec_from_file_location('ocr_worker', r'${WORKER.replace(/\\/g, '\\\\')}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
# filter_lines：0.0 是实测置信度，不能与「没有 OCR 行」的 None 混为一谈
kept, quality = mod.filter_lines([[{'text': 'A. x', 'top': 1, 'bottom': 2, 'score': 0.0}]], [100], ['ocr'])
assert quality['averageConfidence'] == 0.0, quality
kept, quality = mod.filter_lines([[{'text': 'A. x', 'top': 0, 'bottom': 0, 'score': 1.0}]], [None], ['text-layer'])
assert quality['averageConfidence'] is None, quality

rendered = []
def fake_ocr(engine, image):
    rendered.append((int(image.shape[1]), int(image.shape[0])))
    return [
        {'text': '1. Question content line', 'left': 100, 'right': 900, 'top': 100, 'bottom': 140, 'score': 0.0},
        {'text': 'A. Option one', 'left': 100, 'right': 500, 'top': 160, 'bottom': 200, 'score': 0.0},
    ]
mod.create_pdf_ocr_engine = lambda: None
mod.preprocess_for_ocr = lambda rgb: rgb
mod.ocr_page = fake_ocr

with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    scan_pdf, huge_pdf = td / 'scan.pdf', td / 'huge.pdf'
    build_pdf(scan_pdf, [{'full_image': True}])
    build_pdf(huge_pdf, [{}], page_size=(14400, 14400))

    def run_main(pdf):
        sys.argv = ['ocr-worker.py', str(pdf), str(td / (pdf.stem + '.md'))]
        buffer = io.StringIO()
        with contextlib.redirect_stdout(buffer):
            assert mod.main() == 0
        return [json.loads(line) for line in buffer.getvalue().split('\\n') if line.strip()][-1]

    # A4 扫描页：渲染比例不变；全部 OCR 行置信度为 0 时如实上报并追加低置信度告警
    final = run_main(scan_pdf)
    width, height = rendered[-1]
    assert abs(width - 2149) <= 1 and abs(height - 3041) <= 1, (width, height)
    assert final['done'] is True and final['ocrPages'] == 1 and final['ocrLineCount'] == 2
    assert final['averageConfidence'] == 0.0, final
    assert any('OCR 平均置信度 0.0%' in warning for warning in final['warnings']), final['warnings']
    # 超大页（200 英寸见方）：260DPI 本应渲染约 52000 x 52000 像素，现按上限降采样
    run_main(huge_pdf)
    width, height = rendered[-1]
    assert max(width, height) <= mod.RENDER_MAX_SIDE_PX, (width, height)
    assert width * height <= int(mod.RENDER_MAX_PIXELS * 1.001), (width, height)
    document = pdfium.PdfDocument(str(scan_pdf))
    assert mod.ocr_render_scale(document[0]) == mod.RENDER_DPI / 72
    document.close()
`
    execFileSync(VENV_PYTHON, ['-c', script], { timeout: 60000 })
  })

  it('run_structured 在结构解析期间把库与子进程的 stdout 噪声改道 stderr，协议行保持纯净', () => {
    const script = String.raw`
import importlib.util, json, os, subprocess, sys, tempfile, types
from pathlib import Path
${SYNTHETIC_PDF_BUILDER}
spec = importlib.util.spec_from_file_location('ocr_worker', r'${WORKER}')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class FakeResult:
    content_list_json = []
    middle_json = None
    markdown = '# 标题\n\n正文内容'

class FakeRapidDoc:
    def __init__(self, *args, **kwargs):
        pass
    def __call__(self, path):
        print('LIB-PY-PRINT')
        sys.stdout.flush()
        os.write(1, b'LIB-FD1-WRITE\n')
        subprocess.run([sys.executable, '-c', "print('CHILD-STDOUT-NOISE', flush=True)"])
        os.write(1, b'NO-TRAILING-NEWLINE')
        return FakeResult()

def inject(name, **attrs):
    module = types.ModuleType(name)
    for key, value in attrs.items():
        setattr(module, key, value)
    sys.modules[name] = module

# 用伪造的 rapid_doc 包替换真实结构解析组件：覆盖库内 print、C 库经 fd1 写入、子进程继承 stdout、末尾无换行的噪声
inject('rapid_doc')
inject('rapid_doc.main', RapidDoc=FakeRapidDoc)
inject('rapid_doc.data')
inject('rapid_doc.data.data_reader_writer', FileBasedDataWriter=lambda path: None)
inject('rapid_doc.backend')
inject('rapid_doc.backend.pipeline')
inject('rapid_doc.backend.pipeline.pipeline_middle_json_mkcontent', union_make=None)
inject('rapid_doc.utils')
inject('rapid_doc.utils.enum_class', MakeMode=types.SimpleNamespace(MM_MD='mm_md'))

with tempfile.TemporaryDirectory() as td:
    td = Path(td)
    pdf_path, out_md, stdout_path = td / 'scan.pdf', td / 'output.md', td / 'stdout.txt'
    build_pdf(pdf_path, [{'full_image': True}])
    # 模拟宿主以管道读取 worker 的 stdout：真实 fd1 接到临时文件
    sys.stdout.flush()
    saved_fd = os.dup(1)
    handle = os.open(str(stdout_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_BINARY', 0))
    os.dup2(handle, 1)
    os.close(handle)
    try:
        assert mod.run_structured(pdf_path, out_md) == 0
    finally:
        sys.stdout.flush()
        os.dup2(saved_fd, 1)
        os.close(saved_fd)
    lines = [line for line in stdout_path.read_text(encoding='utf-8', errors='replace').split('\n') if line.strip()]
    assert len(lines) == 1, lines
    payload = json.loads(lines[0])
    assert payload['done'] is True and payload['structured'] is True and payload['characters'] > 0
    assert out_md.read_text(encoding='utf-8') == '# 标题\n\n正文内容'
`
    // stderr 用管道收集而非透传到控制台，顺便断言噪声确实改道到了 stderr
    const result = spawnSync(VENV_PYTHON, ['-c', script], { encoding: 'utf8', timeout: 60000 })
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('LIB-PY-PRINT')
    expect(result.stderr).toContain('LIB-FD1-WRITE')
    expect(result.stderr).toContain('CHILD-STDOUT-NOISE')
    expect(result.stderr).toContain('NO-TRAILING-NEWLINE')
  })
})
