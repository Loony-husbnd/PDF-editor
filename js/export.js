// 편집 내용을 PDF에 구워 넣어 저장한다 (pdf-lib).
import { fonts, docFontMap, segment, baselineOffset, LINE_HEIGHT } from './fonts.js';

const { PDFDocument, PDFName, PDFNumber, PDFArray, PDFHexString, PDFString, rgb, degrees, pushGraphicsState, popGraphicsState,
  concatTransformationMatrix, beginText, endText, setFontAndSize, setTextMatrix, showText, setFillingColor } = PDFLib;

// pdf-lib의 한글 글꼴 임베더(서브셋/비서브셋 모두)가 글리프·폭을 잘못 만들어서,
// TrueType 글꼴을 원본 GID 그대로 Identity-H CID 폰트로 직접 임베딩한다.
class CidFont {
  constructor(doc, face, idx) {
    this.doc = doc; this.face = face; this.tag = 'NF' + idx;
    this.ref = doc.context.nextRef(); this.gids = new Map(); // gid -> codepoint
    this.upem = face.fk.unitsPerEm;
  }
  glyph(cp) { return this.face.fk.glyphForCodePoint(cp); }
  scale(v) { return Math.round(v * 1000 / this.upem); }
  encode(text) {
    let hex = '';
    for (const ch of text) {
      const cp = ch.codePointAt(0), g = this.glyph(cp);
      this.gids.set(g.id, cp);
      hex += g.id.toString(16).padStart(4, '0');
    }
    return hex;
  }
  width(text, size) {
    let w = 0;
    for (const ch of text) w += this.glyph(ch.codePointAt(0)).advanceWidth;
    return w * size / this.upem;
  }
  finish() {
    const { doc, face } = this, ctx = doc.context, fk = face.fk;
    const name = (fk.postscriptName || 'Font').replace(/[^A-Za-z0-9-]/g, '') || 'Font';
    const file = ctx.flateStream(face.bytes, { Length1: face.bytes.length });
    const fileRef = ctx.register(file);
    const bb = fk.bbox;
    const desc = ctx.obj({
      Type: 'FontDescriptor', FontName: name, Flags: 4,
      FontBBox: [this.scale(bb.minX), this.scale(bb.minY), this.scale(bb.maxX), this.scale(bb.maxY)],
      ItalicAngle: 0, Ascent: this.scale(fk.ascent), Descent: this.scale(fk.descent),
      CapHeight: this.scale(fk.capHeight || fk.ascent * 0.7), StemV: 80, FontFile2: fileRef,
    });
    const descRef = ctx.register(desc);
    const ids = [...this.gids.keys()].sort((a, b) => a - b);
    const W = PDFArray.withContext(ctx);
    for (const id of ids) {
      W.push(PDFNumber.of(id));
      const inner = PDFArray.withContext(ctx); inner.push(PDFNumber.of(this.scale(fk.getGlyph(id).advanceWidth)));
      W.push(inner);
    }
    const cid = ctx.obj({
      Type: 'Font', Subtype: 'CIDFontType2', BaseFont: name,
      CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 },
      FontDescriptor: descRef, DW: 1000, CIDToGIDMap: 'Identity',
    });
    cid.set(PDFName.of('W'), W);
    const cidRef = ctx.register(cid);
    let cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n';
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      cmap += `${chunk.length} beginbfchar\n`;
      for (const id of chunk) {
        const cp = this.gids.get(id); let u = '';
        if (cp > 0xffff) { const c = cp - 0x10000; u = (0xd800 + (c >> 10)).toString(16).padStart(4, '0') + (0xdc00 + (c & 0x3ff)).toString(16).padStart(4, '0'); }
        else u = cp.toString(16).padStart(4, '0');
        cmap += `<${id.toString(16).padStart(4, '0')}> <${u}>\n`;
      }
      cmap += 'endbfchar\n';
    }
    cmap += 'endcmap CMapName currentdict /CMap defineresource pop end end';
    const tu = ctx.register(ctx.flateStream(new TextEncoder().encode(cmap)));
    ctx.assign(this.ref, ctx.obj({
      Type: 'Font', Subtype: 'Type0', BaseFont: name, Encoding: 'Identity-H', DescendantFonts: [cidRef], ToUnicode: tu,
    }));
  }
}

function color(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

export function resolveFont(ann) {
  if (ann.fontId && ann.fontId !== 'auto' && fonts.has(ann.fontId)) return fonts.get(ann.fontId);
  const mapped = ann.fontRef && docFontMap.get(ann.fontRef);
  if (mapped && fonts.has(mapped)) return fonts.get(mapped);
  return fonts.get('noto');
}

export async function exportPdf(S) {
  const doc = await PDFDocument.load(S.bytes.slice(0), { ignoreEncryption: true });
  doc.registerFontkit(self.fontkit);
  const faceCache = new Map();
  const embedFace = async face => {
    if (!faceCache.has(face)) faceCache.set(face, new CidFont(doc, face, faceCache.size));
    return faceCache.get(face);
  };
  const imgCache = new Map();
  const srcPages = doc.getPages();
  const skipped = new Set();

  for (const id of S.order) {
    const p = S.all.get(id);
    const page = srcPages[p.src];
    const crop = page.getCropBox();
    const Wm = crop.width, Hm = crop.height;
    const R = ((page.getRotation().angle % 360) + 360) % 360;
    const Wd = R % 180 ? Hm : Wm, Hd = R % 180 ? Wm : Hm;
    const M = {
      0: [1, 0, 0, 1, 0, 0],
      90: [0, 1, -1, 0, Wm, 0],
      180: [-1, 0, 0, -1, Wm, Hm],
      270: [0, -1, 1, 0, 0, Hm],
    }[R];
    const Y = y => Hd - y; // 표시 좌표(위→아래) -> 그리기 좌표(아래→위)

    if (p.anns.length) {
      page.pushOperators(pushGraphicsState(), concatTransformationMatrix(M[0], M[1], M[2], M[3], M[4] + crop.x, M[5] + crop.y));
      for (const a of p.anns) {
        const op = a.opacity ?? 1;
        if (a.type === 'rect' || a.type === 'highlight') {
          page.drawRectangle({
            x: a.x, y: Y(a.y + a.h), width: a.w, height: a.h,
            color: a.fill && a.fill !== 'none' ? color(a.fill) : undefined,
            borderColor: a.stroke && a.stroke !== 'none' && a.sw > 0 ? color(a.stroke) : undefined,
            borderWidth: a.sw || 0, opacity: a.type === 'highlight' ? (a.opacity ?? 0.4) : 1, borderOpacity: 1,
          });
        } else if (a.type === 'ellipse') {
          page.drawEllipse({
            x: a.x + a.w / 2, y: Y(a.y + a.h / 2), xScale: Math.abs(a.w / 2), yScale: Math.abs(a.h / 2),
            color: a.fill && a.fill !== 'none' ? color(a.fill) : undefined,
            borderColor: a.stroke && a.stroke !== 'none' && a.sw > 0 ? color(a.stroke) : undefined,
            borderWidth: a.sw || 0,
          });
        } else if (a.type === 'line') {
          page.drawLine({ start: { x: a.x1, y: Y(a.y1) }, end: { x: a.x2, y: Y(a.y2) }, thickness: a.sw, color: color(a.stroke), lineCap: 1 });
        } else if (a.type === 'pen') {
          for (let i = 1; i < a.pts.length; i++) {
            page.drawLine({ start: { x: a.pts[i - 1][0], y: Y(a.pts[i - 1][1]) }, end: { x: a.pts[i][0], y: Y(a.pts[i][1]) }, thickness: a.sw, color: color(a.stroke), lineCap: 1 });
          }
        } else if (a.type === 'image') {
          const im = S.images.get(a.imgId);
          if (!im) continue;
          if (!imgCache.has(a.imgId)) imgCache.set(a.imgId, im.mime === 'image/png' ? await doc.embedPng(im.bytes) : await doc.embedJpg(im.bytes));
          page.drawImage(imgCache.get(a.imgId), { x: a.x, y: Y(a.y + a.h), width: a.w, height: a.h, opacity: op });
        } else if (a.type === 'edit' || a.type === 'text') {
          const font = resolveFont(a);
          if (a.type === 'edit') {
            page.drawRectangle({ x: a.cx, y: Y(a.cy + a.ch), width: a.cw, height: a.ch, color: color(a.bg), borderWidth: 0 });
          }
          const lines = a.text.split('\n');
          const top = a.type === 'edit' ? a.baseline - baselineOffset(font, a.size) : a.y;
          for (let i = 0; i < lines.length; i++) {
            const base = top + i * LINE_HEIGHT * a.size + baselineOffset(font, a.size);
            const { segs, missing } = segment(font, lines[i]);
            missing.forEach(c => skipped.add(c));
            let x = a.type === 'edit' ? a.x : a.x;
            for (const s of segs) {
              const pf = await embedFace(s.face);
              const fname = page.node.newFontDictionary(pf.tag + '_' + p.src, pf.ref);
              page.pushOperators(beginText(), setFillingColor(color(a.color)), setFontAndSize(fname, a.size),
                setTextMatrix(1, 0, 0, 1, x, Y(base)), showText(PDFHexString.of(pf.encode(s.text))), endText());
              x += pf.width(s.text, a.size);
            }
          }
        }
      }
      page.pushOperators(popGraphicsState());
    }
    if (p.rot) page.setRotation(degrees((R + p.rot) % 360));
  }

  faceCache.forEach(f => f.finish());

  // 페이지 순서·삭제 반영
  const identity = S.order.length === srcPages.length && S.order.every((id, i) => S.all.get(id).src === i);
  let out = doc;
  if (!identity) {
    out = await PDFDocument.create();
    const copied = await out.copyPages(doc, S.order.map(id => S.all.get(id).src));
    copied.forEach(pg => out.addPage(pg));
  }
  const bytes = await out.save();
  return { bytes, skipped: [...skipped] };
}
