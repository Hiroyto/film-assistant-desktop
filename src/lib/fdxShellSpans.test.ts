// O leitor fiel aos bytes do corpo do .fdx (shell/src/fdx/spans.ts), fase 1 do
// "Send to Final Draft": ida e volta byte a byte (os dois fixtures do FD 13 e,
// se o Final Draft 13 estiver instalado, os modelos e o tutorial dele), o texto
// limpo de cada parágrafo idêntico ao do parseFdx, o que fica de fora (os
// <Paragraph> aninhados, comentários, CDATA, `>` em valor de atributo) e os
// marcadores do arquivo (fileFlags). Módulo puro: nada de electron.
import * as fs from 'fs';
import * as path from 'path';
import { parseFdx, lineTypeOf } from '../../shell/src/fdx/parse';
import { applySendPlan } from '../../shell/src/fdx/send';
import { FdxScanError, fileFlags, isSceneHeadingType, reassemble, scanFdx } from '../../shell/src/fdx/spans';

const FIXTURES = path.join(__dirname, '__fixtures__');
const FD_DIR = 'C:/Program Files (x86)/Final Draft 13';

/** Os .fdx/.fdxt reais: os fixtures sempre; os do Final Draft se instalado. */
function realFiles(): string[] {
  const files = ['lighthouse-fd13.fdx', 'lighthouse-fd13-patched.fdx'].map((f) => path.join(FIXTURES, f));
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = path.join(dir, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (/\.fdxt?$/i.test(n)) files.push(p);
    }
  };
  walk(path.join(FD_DIR, 'Templates'));
  walk(path.join(FD_DIR, 'Tutorial'));
  return files;
}
const fdInstalled = fs.existsSync(path.join(FD_DIR, 'Tutorial'));
const tutorial = (name: string): string => fs.readFileSync(path.join(FD_DIR, 'Tutorial', name), 'utf8');

describe('scanFdx: ida e volta nos arquivos reais', () => {
  const files = realFiles();

  it.each(files.map((f) => [path.basename(f), f]))('%s: remonta idêntico, sem edição o remendo é o mesmo texto', (_name, file) => {
    const xml = fs.readFileSync(file, 'utf8');
    const spans = scanFdx(xml);
    expect(reassemble(xml, spans)).toBe(xml);
    expect(applySendPlan(xml, []).xml).toBe(xml);
    for (const p of spans.paragraphs) {
      expect(xml.slice(p.start, p.openEnd).startsWith('<Paragraph')).toBe(true);
      expect(xml.slice(p.start, p.end).endsWith(p.selfClosing ? '/>' : '</Paragraph>')).toBe(true);
      expect(/^\s*$/.test(xml.slice(p.wsStart, p.start))).toBe(true);
      for (const r of p.runs) {
        expect(r.openTag + r.raw + r.closeTag).toBe(xml.slice(r.start, r.end));
        expect(r.start).toBeGreaterThanOrEqual(p.openEnd);
        expect(r.end).toBeLessThanOrEqual(p.closeStart);
      }
    }
  });

  it.each(files.map((f) => [path.basename(f), f]))('%s: os parágrafos e o texto limpo batem com o parseFdx', (_name, file) => {
    const xml = fs.readFileSync(file, 'utf8');
    const spans = scanFdx(xml);
    const res = parseFdx(xml);
    expect(spans.paragraphs).toHaveLength(res.paragraphCount);
    // o modelo das cenas pelos spans, como o parse.ts agrupa
    const scenes: Array<{ heading: string; headingId?: string; dual: boolean; lines: string[] }> = [];
    for (const p of spans.paragraphs) {
      if (isSceneHeadingType(p.type)) {
        scenes.push({ heading: p.text, headingId: p.id, dual: false, lines: [] });
        continue;
      }
      const cur = scenes[scenes.length - 1];
      if (!cur) continue;
      if (p.dual) cur.dual = true;
      if (p.text) cur.lines.push(JSON.stringify([lineTypeOf(p.type), p.text, p.id]));
    }
    expect(scenes.map((s) => [s.heading, s.headingId])).toEqual(res.scenes.map((s) => [s.heading, s.headingId]));
    res.scenes.forEach((s, i) => {
      if (scenes[i].dual) return; // o parse põe as falas do <DualDialogue> na cena; os spans não
      expect(scenes[i].lines).toEqual((s.paragraphs ?? []).map((p) => JSON.stringify([p.type, p.text, p.id])));
    });
    expect(spans.flags).toEqual(res.flags);
  });

  it('lighthouse: 11 parágrafos do corpo, os <Paragraph> do SceneProperties só contam como id', () => {
    const xml = fs.readFileSync(path.join(FIXTURES, 'lighthouse-fd13.fdx'), 'utf8');
    const spans = scanFdx(xml);
    expect(spans.paragraphs).toHaveLength(11);
    const nested = '08f7bbf1-517d-40f3-b6fb-00651dd0616f';
    expect(spans.paragraphs.map((p) => p.id)).not.toContain(nested);
    expect(spans.idCounts.get(nested)).toBe(1);
    const [head, action] = spans.paragraphs;
    expect(head.type).toBe('Scene Heading');
    expect(head.text).toBe('INT. LIGHTHOUSE - NIGHT');
    expect(head.runs.map((r) => r.text)).toEqual(['INT. ', 'LIGHTHOUSE', ' - NIGHT']);
    expect(xml.slice(head.wsStart, head.start)).toBe('\n    ');
    expect(action.runs).toHaveLength(20);
    expect(action.runs[0].attrs.map((a) => [a.name, a.value])).toEqual([['AdornmentStyle', '-1']]);
  });
});

describe('scanFdx: o que fica de fora', () => {
  const doc = (body: string, tail = ''): string =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<FinalDraft Version="6">\n  <Content>\n${body}\n  </Content>${tail}\n</FinalDraft>\n`;

  it('comentários, CDATA, `>` em atributo e <Paragraph/> auto-fechado', () => {
    const xml = doc(
      [
        '    <!-- <Paragraph Type="Action" id="fake"><Text>no</Text></Paragraph> -->',
        '    <Paragraph Type="Scene Heading" id="h1" Note="a > b"><Text>INT. A - DAY</Text></Paragraph>',
        '    <Paragraph Type="Action" id="p0"/>',
        '    <Paragraph Type="Action" id="p1"><Text>One <![CDATA[<two>]]> three</Text></Paragraph>',
        '    <Paragraph Type="Action" id="p2"><Text>Fish &amp; chips &#8217;</Text></Paragraph>',
      ].join('\n'),
    );
    const spans = scanFdx(xml);
    expect(reassemble(xml, spans)).toBe(xml);
    expect(spans.paragraphs.map((p) => p.id)).toEqual(['h1', 'p0', 'p1', 'p2']);
    expect(spans.idCounts.has('fake')).toBe(false);
    expect(spans.paragraphs[0].attrs.find((a) => a.name === 'Note')?.value).toBe('a > b');
    expect(spans.paragraphs[1]).toMatchObject({ selfClosing: true, runs: [], text: '', closeTag: '' });
    expect(spans.paragraphs[2].runs[0].complex).toBe(true);
    expect(spans.paragraphs[2].text).toBe('One <two> three');
    expect(spans.paragraphs[3].text).toBe('Fish & chips ’');
    const parsed = parseFdx(xml).scenes[0].paragraphs?.map((p) => p.text);
    expect(parsed).toEqual(['One <two> three', 'Fish & chips ’']);
  });

  it('elemento entre os runs (DynamicLabel) marca o parágrafo como interleaved', () => {
    const xml = doc('    <Paragraph Type="Action" id="a"><Text>A</Text><DynamicLabel Type="Page #"/><Text>B</Text></Paragraph>');
    expect(scanFdx(xml).paragraphs[0].interleaved).toBe(true);
    const plain = doc('    <Paragraph Type="Scene Heading" id="a"><SceneProperties/><Text>A</Text>\n      <Text>B</Text></Paragraph>');
    expect(scanFdx(plain).paragraphs[0].interleaved).toBe(false);
  });

  it('só o 1º <Content> filho de <FinalDraft> conta (a TitlePage tem o seu)', () => {
    const xml =
      '<FinalDraft><TitlePage><Content><Paragraph id="t"><Text>TITLE</Text></Paragraph></Content></TitlePage>' +
      '<Content><Paragraph Type="Action" id="b"><Text>Body</Text></Paragraph></Content>' +
      '<Content><Paragraph Type="Action" id="c"><Text>Second content</Text></Paragraph></Content></FinalDraft>';
    expect(scanFdx(xml).paragraphs.map((p) => p.id)).toEqual(['b']);
  });

  it.each([
    ['tag sem fechar', '<FinalDraft><Content><Paragraph Type="Action"><Text>x</Text></Content></FinalDraft>'],
    ['aspas sem fim', '<FinalDraft><Content><Paragraph Type="Action></Paragraph></Content></FinalDraft>'],
    ['comentário sem fim', '<FinalDraft><!-- </FinalDraft>'],
    ['raiz aberta', '<FinalDraft><Content>'],
  ])('XML malformado (%s) lança FdxScanError', (_why, xml) => {
    expect(() => scanFdx(xml)).toThrow(FdxScanError);
  });
});

describe('fileFlags', () => {
  it('lighthouse: sem revisão, sem páginas travadas, com ids', () => {
    expect(fileFlags(fs.readFileSync(path.join(FIXTURES, 'lighthouse-fd13.fdx'), 'utf8'))).toEqual({
      revisionMode: false,
      lockedPages: false,
      hasIds: true,
    });
  });

  it('RevisionMode="Yes", <LockedPages> com conteúdo e parágrafo sem id', () => {
    const base = (rev: string, locked: string, id = ' id="a"'): string =>
      `<FinalDraft><Content><Paragraph Type="Action"${id}><Text>x</Text></Paragraph></Content>${locked}<Revisions ActiveSet="1" RevisionMode="${rev}"/></FinalDraft>`;
    expect(fileFlags(base('No', '<LockedPages/>'))).toEqual({ revisionMode: false, lockedPages: false, hasIds: true });
    expect(fileFlags(base('Yes', '<LockedPages>\n  </LockedPages>'))).toEqual({ revisionMode: true, lockedPages: false, hasIds: true });
    expect(fileFlags(base('No', '<LockedPages><LockedPage Number="3"/></LockedPages>')).lockedPages).toBe(true);
    expect(fileFlags(base('No', '<LockedPages/>', '')).hasIds).toBe(false);
    expect(fileFlags('\ufeff' + base('Yes', '<LockedPages/>')).revisionMode).toBe(true);
  });

  it('XML que o leitor não entende: nunca lança, hasIds false', () => {
    expect(fileFlags('<FinalDraft><Revisions RevisionMode="Yes"><Content>')).toEqual({
      revisionMode: true,
      lockedPages: false,
      hasIds: false,
    });
  });

  (fdInstalled ? it : it.skip)('tutorial do FD 13: o roteiro de filmagem está em revisão e com páginas travadas', () => {
    expect(fileFlags(tutorial('Tangle & Moss FD 13 - Shooting Script.fdxt'))).toEqual({
      revisionMode: true,
      lockedPages: true,
      hasIds: true,
    });
    expect(fileFlags(tutorial('Tangle & Moss FD 13 - Script.fdxt'))).toEqual({
      revisionMode: false,
      lockedPages: false,
      hasIds: true,
    });
  });
});
