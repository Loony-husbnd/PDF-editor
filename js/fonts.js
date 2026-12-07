// 글꼴 레지스트리: 내장 Noto Sans KR + 사용자가 올린 TTF/OTF/WOFF
export const fonts = new Map();      // id -> font
export const docFontMap = new Map(); // PDF 원본 글꼴 이름 -> 사용자 글꼴 id
export const LINE_HEIGHT = 1.25;
let seq = 0;

function parseFace(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const fk = self.fontkit.create(u8);
  return { bytes: u8, fk };
}

export async function initFonts() {
  const [lat, kor] = await Promise.all([
    fetch('fonts/noto-sans-kr-latin-400-normal.ttf').then(r => r.arrayBuffer()),
    fetch('fonts/noto-sans-kr-korean-400-normal.ttf').then(r => r.arrayBuffer()),
  ]);
  fonts.set('noto', {
    id: 'noto', label: 'Noto Sans KR (내장)', family: 'NotoKR', builtin: true,
    faces: [parseFace(lat), parseFace(kor)],
  });
}

export async function addUserFont(label, bytes) {
  const face = parseFace(bytes); // 형식이 잘못되면 예외 발생
  const id = 'u' + (++seq);
  const family = 'uf_' + id;
  const ff = new FontFace(family, face.bytes.slice().buffer);
  await ff.load();
  document.fonts.add(ff);
  const name = face.fk.fullName || face.fk.postscriptName || label;
  fonts.set(id, { id, label: name, family, builtin: false, faces: [face] });
  return id;
}

export function removeUserFont(id) {
  fonts.delete(id);
  for (const [k, v] of docFontMap) if (v === id) docFontMap.delete(k);
}

export function cssFamily(font) {
  return font.builtin ? '"NotoKR", sans-serif' : `"${font.family}", "NotoKR", sans-serif`;
}

export function metrics(font) {
  const fk = font.faces[0].fk;
  return { asc: fk.ascent / fk.unitsPerEm, desc: fk.descent / fk.unitsPerEm };
}

// 줄 상단에서 베이스라인까지의 거리
export function baselineOffset(font, size) {
  const { asc, desc } = metrics(font);
  const content = (asc - desc) * size;
  return (LINE_HEIGHT * size - content) / 2 + asc * size;
}

function faceChain(font) {
  const chain = [...font.faces];
  if (!font.builtin) chain.push(...fonts.get('noto').faces);
  return chain;
}

// 글자별로 사용할 얼굴(face)을 정해 연속 구간으로 묶는다. face가 없으면 null.
export function segment(font, text) {
  const chain = faceChain(font);
  const out = [];
  const missing = new Set();
  let cur = null;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    let face = chain.find(f => f.fk.hasGlyphForCodePoint(cp));
    if (!face && (ch === ' ' || ch === ' ' || ch === '\t')) face = cur ? cur.face : chain[0];
    if (!face) { missing.add(ch); continue; }
    if (cur && cur.face === face) cur.text += ch;
    else { cur = { face, text: ch }; out.push(cur); }
  }
  return { segs: out, missing: [...missing] };
}

// 선택한 글꼴 자체에 없는 글자(대체 글꼴로 그려질 글자) 목록
export function glyphsMissingIn(font, text) {
  const own = new Set();
  for (const ch of text) {
    if (ch.trim() === '') continue;
    const cp = ch.codePointAt(0);
    if (!font.faces.some(f => f.fk.hasGlyphForCodePoint(cp))) own.add(ch);
  }
  return [...own];
}
