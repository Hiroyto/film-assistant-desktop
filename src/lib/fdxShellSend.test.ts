/**
 * @jest-environment node
 */
// "Send to Final Draft" no shell (shell/src/fdx/send.ts), fase 1:
// - applySendPlan: o remendo cirúrgico por cena (edição dentro de um run,
//   runs do corretor colapsados mantendo a formatação real, formatação mista
//   recusada, inserir/apagar/retipar com o recuo e o fim de linha do arquivo,
//   slugline editado mantendo o SceneProperties, DualDialogue recusado, guardas
//   de texto/ids);
// - verifySendPlan: pega remendo quebrado;
// - createFdxSender: o pipeline de I/O numa pasta nova de os.tmpdir() (sonda
//   trocada por mock, base mudou, releitura que não confere volta os bytes,
//   temp sempre limpo, cópias before/after/visível, eco com origin 'self',
//   restauração, rotação, lista de permissão do "mostrar na pasta").
// Ambiente node: é código do main (Buffer, fs, timers).
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { FdxPayload as ShellPayload, FdxParaType, FdxSendScene, FdxSendOp } from '../../shell/src/ipc/channels';
import { parseFdx } from '../../shell/src/fdx/parse';
import { scanFdx } from '../../shell/src/fdx/spans';
import { KEEP_HISTORY, pinBackup } from '../../shell/src/fdx/backups';
import { applySendPlan, createFdxSender, defaultProbeOpen, sendableText, verifySendPlan } from '../../shell/src/fdx/send';
import type { FdxSenderDeps, OpenProbe } from '../../shell/src/fdx/send';

const FIXTURE = path.join(__dirname, '__fixtures__', 'lighthouse-fd13.fdx');
const LIGHT = fs.readFileSync(FIXTURE, 'utf8');
const sha256 = (buf: Buffer | string): string => createHash('sha256').update(buf).digest('hex');

// ids do lighthouse-fd13.fdx
const H1 = '59eb035c-af81-43dc-a9b0-784e50cbe593';
const ACTION1 = '6904c66a-9624-49e8-9059-b4993fa5aee5';
const CHAR1 = '1ef7ef52-67b9-4cb3-b401-b2ccdc4295a8';
const DIAL1 = '81d4c952-c515-47bc-98a5-f2397eaa8a2b';
const H2 = '895fff1d-6df1-49a1-a0ed-995875d3afd3';
const ACTION2 = 'f92ef6eb-7633-410b-86b5-b34f21460279';
const H3 = '164b0803-a639-49b6-9e06-1d088c94207a';
const PAREN3 = '78d082d4-21b9-4391-925b-1834309a6789';
const NEW1 = '0b5f0d6e-6c3a-4c1e-9d2f-1a2b3c4d5e6f';
const NEW2 = '9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const NEW3 = 'f00dbabe-1234-4abc-a123-0123456789ab';

/** Texto limpo de um parágrafo (heading ou corpo) pelo parseFdx. */
function textOf(xml: string, id: string): string {
  for (const s of parseFdx(xml).scenes) {
    if (s.headingId === id) return s.heading;
    const p = s.paragraphs?.find((q) => q.id === id);
    if (p) return p.text;
  }
  throw new Error(`id ${id} não achado`);
}
const sceneOf = (xml: string, headingId: string, ops: FdxSendOp[], key = `card#${headingId.slice(0, 4)}`): FdxSendScene => ({
  key,
  headingId,
  expectHeading: textOf(xml, headingId),
  ops,
});
const edit = (xml: string, id: string, text: string, type?: FdxParaType): FdxSendOp =>
  type ? { op: 'edit', id, expect: textOf(xml, id), text, type } : { op: 'edit', id, expect: textOf(xml, id), text };
const del = (xml: string, id: string): FdxSendOp => ({ op: 'delete', id, expect: textOf(xml, id) });
/** O XML dos runs de um parágrafo (do 1º run ao fim do último). */
function runsBlock(xml: string, id: string): string {
  const p = scanFdx(xml).paragraphs.find((q) => q.id === id)!;
  return xml.slice(p.runs[0].start, p.runs[p.runs.length - 1].end);
}
function paraBlock(xml: string, id: string): string {
  const p = scanFdx(xml).paragraphs.find((q) => q.id === id)!;
  return xml.slice(p.wsStart, p.end);
}
/** Um .fdx mínimo, no estilo do FD (LF, recuo de 4/6). */
const mini = (paras: string[], tail = '\n  <LockedPages/>\n  <Revisions ActiveSet="1" RevisionMode="No"/>'): string =>
  `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>\n<FinalDraft DocumentType="Script" Version="6">\n\n  <Content>\n${paras.join('\n')}\n  </Content>\n${tail}\n</FinalDraft>\n`;
const HEAD = '    <Paragraph Type="Scene Heading" id="aaaaaaaa-0000-4000-8000-000000000001">\n      <Text>INT. HALL - DAY</Text>\n    </Paragraph>';
const HEAD_ID = 'aaaaaaaa-0000-4000-8000-000000000001';

describe('applySendPlan: o remendo', () => {
  it('edição dentro de UM run: só aquele run muda, o resto do arquivo é idêntico', () => {
    const plan = [sceneOf(LIGHT, H1, [edit(LIGHT, ACTION1, 'Rain hammers the glass. MARA (41s) trims the lamp wick by hand.')])];
    const out = applySendPlan(LIGHT, plan);
    expect(out.results).toEqual([{ key: plan[0].key, ok: true }]);
    expect(out.xml).toBe(LIGHT.replace('<Text>. MARA (40s) </Text>', '<Text>. MARA (41s) </Text>'));
    expect(verifySendPlan(LIGHT, out.xml, out.planned)).toBeNull();
  });

  it('cruzando os runs do corretor (só AdornmentStyle): vira UM run, sem a marca -1', () => {
    const text = 'Nobody comes out. Not in this weather.';
    const out = applySendPlan(LIGHT, [sceneOf(LIGHT, H1, [edit(LIGHT, DIAL1, text)])]);
    expect(out.xml).toBe(LIGHT.replace(runsBlock(LIGHT, DIAL1), `<Text>${text}</Text>`));
    expect(textOf(out.xml, DIAL1)).toBe(text);
    expect(verifySendPlan(LIGHT, out.xml, out.planned)).toBeNull();
  });

  it('colapso mantém a formatação REAL (Style) e escapa &, < e > (aspas cruas)', () => {
    const xml = mini([
      HEAD,
      '    <Paragraph Type="Dialogue" id="aaaaaaaa-0000-4000-8000-000000000002">',
      '      <Text Style="Italic">And what </Text>',
      '      <Text AdornmentStyle="-1" Style="Italic">iz</Text>',
      '      <Text RevisionID="0" Style="Italic"> the key for?</Text>',
      '    </Paragraph>',
    ]);
    const id = 'aaaaaaaa-0000-4000-8000-000000000002';
    const out = applySendPlan(xml, [sceneOf(xml, HEAD_ID, [edit(xml, id, 'And what "is" the key <for> & why?')])]);
    expect(out.results[0].ok).toBe(true);
    expect(out.xml).toContain('<Text Style="Italic">And what "is" the key &lt;for&gt; &amp; why?</Text>\n    </Paragraph>');
    expect(textOf(out.xml, id)).toBe('And what "is" the key <for> & why?');
    expect(verifySendPlan(xml, out.xml, out.planned)).toBeNull();
  });

  describe('formatação mista (negrito no meio)', () => {
    const id = 'aaaaaaaa-0000-4000-8000-000000000003';
    const xml = mini([
      HEAD,
      `    <Paragraph Type="Action" id="${id}">`,
      '      <Text>Each pulling on one end of a </Text>',
      '      <Text Style="Bold+Underline+AllCaps">gold key</Text>',
      '      <Text>. Tug of war.</Text>',
      '    </Paragraph>',
    ]);

    it('edição que cruza o negrito: a cena é recusada (mixed-formatting)', () => {
      const out = applySendPlan(xml, [sceneOf(xml, HEAD_ID, [edit(xml, id, 'Each pulling on one end of the gold key! Tug of war.')], 'k')]);
      expect(out.results).toEqual([{ key: 'k', ok: false, refusal: 'mixed-formatting', paragraphId: id }]);
      expect(out.xml).toBe(xml);
    });

    it('edição dentro do run comum ou do negrito: só aquele run muda, o negrito fica', () => {
      const a = applySendPlan(xml, [sceneOf(xml, HEAD_ID, [edit(xml, id, 'Both pulling on one end of a gold key. Tug of war.')])]);
      expect(a.xml).toBe(xml.replace('<Text>Each pulling', '<Text>Both pulling'));
      const b = applySendPlan(xml, [sceneOf(xml, HEAD_ID, [edit(xml, id, 'Each pulling on one end of a brass key. Tug of war.')])]);
      expect(b.xml).toBe(xml.replace('AllCaps">gold key<', 'AllCaps">brass key<'));
      // inserir na fronteira continua o run de antes (sem negrito)
      const c = applySendPlan(xml, [sceneOf(xml, HEAD_ID, [edit(xml, id, 'Each pulling on one end of a shiny gold key. Tug of war.')])]);
      expect(c.xml).toBe(xml.replace('end of a </Text>', 'end of a shiny </Text>'));
      for (const o of [a, b, c]) expect(verifySendPlan(xml, o.xml, o.planned)).toBeNull();
    });
  });

  it('inserir: parágrafo novo com o id, logo depois da âncora, com o recuo e o LF do arquivo', () => {
    const out = applySendPlan(LIGHT, [sceneOf(LIGHT, H1, [{ op: 'insert', afterId: CHAR1, newId: NEW1, type: 'parenthetical', text: '(softly)' }])]);
    const block = paraBlock(LIGHT, CHAR1);
    expect(out.xml).toBe(
      LIGHT.replace(block, `${block}\n    <Paragraph Type="Parenthetical" id="${NEW1}">\n      <Text>(softly)</Text>\n    </Paragraph>`),
    );
    expect(parseFdx(out.xml).scenes[0].paragraphs?.map((p) => [p.type, p.text])).toEqual([
      ['description', 'Rain hammers the glass. MARA (40s) trims the lamp wick by hand.'],
      ['character', 'MARA'],
      ['parenthetical', '(softly)'],
      ['dialogue', 'Nobody comes out here in weather like this.'],
    ]);
    expect(verifySendPlan(LIGHT, out.xml, out.planned)).toBeNull();
  });

  it('inserir num arquivo CRLF usa CRLF; vários depois da mesma âncora ficam na ordem; encadeado logo depois do novo', () => {
    const crlf = LIGHT.replace(/\n/g, '\r\n');
    const out = applySendPlan(crlf, [
      sceneOf(crlf, H1, [
        { op: 'insert', afterId: H1, newId: NEW1, type: 'description', text: 'First.' },
        { op: 'insert', afterId: H1, newId: NEW2, type: 'description', text: 'Second.' },
        { op: 'insert', afterId: NEW1, newId: NEW3, type: 'description', text: 'Right after first.' },
      ]),
    ]);
    expect(out.results[0].ok).toBe(true);
    const head = scanFdx(crlf).paragraphs[0];
    const piece = (id: string, text: string): string => `\r\n    <Paragraph Type="Action" id="${id}">\r\n      <Text>${text}</Text>\r\n    </Paragraph>`;
    expect(out.xml).toBe(crlf.slice(0, head.end) + piece(NEW1, 'First.') + piece(NEW3, 'Right after first.') + piece(NEW2, 'Second.') + crlf.slice(head.end));
    expect(out.xml.replace(/\r\n/g, '').includes('\n')).toBe(false); // nenhum LF solto
    expect(verifySendPlan(crlf, out.xml, out.planned)).toBeNull();
  });

  it('apagar: some o elemento inteiro com a quebra + recuo de antes', () => {
    const out = applySendPlan(LIGHT, [sceneOf(LIGHT, H1, [del(LIGHT, DIAL1)])]);
    expect(out.xml).toBe(LIGHT.replace(paraBlock(LIGHT, DIAL1), ''));
    expect(parseFdx(out.xml).scenes[0].paragraphs?.map((p) => p.id)).toEqual([ACTION1, CHAR1]);
    expect(verifySendPlan(LIGHT, out.xml, out.planned)).toBeNull();
  });

  it('retipar: só o valor do Type muda (Parenthetical -> Dialogue); tipo + texto na mesma operação', () => {
    const a = applySendPlan(LIGHT, [sceneOf(LIGHT, H3, [edit(LIGHT, PAREN3, '(quietly)', 'dialogue')])]);
    expect(a.xml).toBe(LIGHT.replace(`Type="Parenthetical" id="${PAREN3}"`, `Type="Dialogue" id="${PAREN3}"`));
    const b = applySendPlan(LIGHT, [sceneOf(LIGHT, H2, [edit(LIGHT, ACTION2, 'BOAT', 'character')])]);
    const out = parseFdx(b.xml).scenes[1].paragraphs?.[0];
    expect(out).toEqual({ type: 'character', text: 'BOAT', id: ACTION2 });
    for (const o of [a, b]) expect(verifySendPlan(LIGHT, o.xml, o.planned)).toBeNull();
  });

  it('o tipo do editor igual ao mapeado não retipa (um Shot continua Shot)', () => {
    const id = 'aaaaaaaa-0000-4000-8000-000000000004';
    const xml = mini([HEAD, `    <Paragraph Type="Shot" id="${id}">\n      <Text>CLOSE ON: A KEY</Text>\n    </Paragraph>`]);
    const out = applySendPlan(xml, [sceneOf(xml, HEAD_ID, [edit(xml, id, 'CLOSE ON: THE KEY', 'description')])]);
    expect(out.xml).toBe(xml.replace('A KEY', 'THE KEY'));
  });

  it('editar o slugline mantém o SceneProperties (dentro de um run e cruzando runs)', () => {
    const props = LIGHT.slice(LIGHT.indexOf('<SceneProperties Length="2/8"'), LIGHT.indexOf('</SceneProperties>') + '</SceneProperties>'.length);
    const a = applySendPlan(LIGHT, [sceneOf(LIGHT, H1, [edit(LIGHT, H1, 'INT. LIGHTHOUSE - DAY')])]);
    expect(a.xml).toBe(LIGHT.replace('<Text> - NIGHT</Text>', '<Text> - DAY</Text>'));
    const b = applySendPlan(LIGHT, [sceneOf(LIGHT, H1, [edit(LIGHT, H1, 'EXT. BOATHOUSE - DAWN')])]);
    expect(b.xml).toBe(LIGHT.replace(runsBlock(LIGHT, H1), '<Text>EXT. BOATHOUSE - DAWN</Text>'));
    expect(b.xml).toContain(props);
    expect(parseFdx(b.xml).scenes[0]).toMatchObject({ heading: 'EXT. BOATHOUSE - DAWN', headingId: H1 });
    for (const o of [a, b]) expect(verifySendPlan(LIGHT, o.xml, o.planned)).toBeNull();
  });

  it('cena com DualDialogue: recusada (opaque); as outras cenas do plano seguem', () => {
    const head2 = 'bbbbbbbb-0000-4000-8000-000000000001';
    const xml = mini([
      HEAD,
      '    <Paragraph Type="General" id="aaaaaaaa-0000-4000-8000-000000000005">',
      '      <DualDialogue>',
      '        <Paragraph Type="Character" id="aaaaaaaa-0000-4000-8000-000000000006">\n          <Text>MOSSY</Text>\n        </Paragraph>',
      '        <Paragraph Type="Dialogue" id="aaaaaaaa-0000-4000-8000-000000000007">\n          <Text>You?</Text>\n        </Paragraph>',
      '      </DualDialogue>',
      '    </Paragraph>',
      `    <Paragraph Type="Scene Heading" id="${head2}">\n      <Text>EXT. YARD - DAY</Text>\n    </Paragraph>`,
    ]);
    const out = applySendPlan(xml, [
      { key: 'dual', headingId: HEAD_ID, expectHeading: 'INT. HALL - DAY', ops: [{ op: 'edit', id: HEAD_ID, expect: 'INT. HALL - DAY', text: 'INT. HALL - NIGHT' }] },
      { key: 'yard', headingId: head2, expectHeading: 'EXT. YARD - DAY', ops: [{ op: 'edit', id: head2, expect: 'EXT. YARD - DAY', text: 'EXT. YARD - NIGHT' }] },
    ]);
    expect(out.results).toEqual([
      { key: 'dual', ok: false, refusal: 'opaque', paragraphId: 'aaaaaaaa-0000-4000-8000-000000000005', detail: expect.any(String) },
      { key: 'yard', ok: true },
    ]);
    expect(out.xml).toBe(xml.replace('EXT. YARD - DAY', 'EXT. YARD - NIGHT'));
  });

  it.each<[string, (x: string) => FdxSendScene, string, string | undefined]>([
    ['texto da linha mudou', (x) => sceneOf(x, H1, [{ op: 'edit', id: ACTION1, expect: 'Old text', text: 'New' }]), 'para-changed', ACTION1],
    ['slugline mudou', (x) => ({ ...sceneOf(x, H1, []), expectHeading: 'INT. LIGHTHOUSE - DAY' }), 'heading-changed', H1],
    ['slugline sumiu', (x) => ({ ...sceneOf(x, H1, []), headingId: NEW1 }), 'heading-not-found', NEW1],
    ['headingId de uma linha que não é slugline', (x) => ({ key: 'k', headingId: ACTION1, expectHeading: textOf(x, ACTION1), ops: [] }), 'heading-changed', ACTION1],
    ['linha de outra cena', (x) => sceneOf(x, H1, [del(x, ACTION2)]), 'para-outside-scene', ACTION2],
    ['âncora de outra cena', (x) => sceneOf(x, H1, [{ op: 'insert', afterId: ACTION2, newId: NEW1, type: 'description', text: 'x' }]), 'para-outside-scene', ACTION2],
    ['linha que não existe', (x) => sceneOf(x, H1, [{ op: 'delete', id: NEW2, expect: 'x' }]), 'para-not-found', NEW2],
    ['apagar o slugline', (x) => sceneOf(x, H1, [del(x, H1)]), 'type-not-editable', H1],
    ['retipar o slugline', (x) => sceneOf(x, H1, [edit(x, H1, textOf(x, H1), 'description')]), 'type-not-editable', H1],
    ['linha virando slugline', (x) => sceneOf(x, H1, [edit(x, ACTION1, 'INT. NEW - DAY', 'scene')]), 'type-not-editable', ACTION1],
    ['inserir slugline', (x) => sceneOf(x, H1, [{ op: 'insert', afterId: DIAL1, newId: NEW1, type: 'scene', text: 'INT. NEW - DAY' }]), 'type-not-editable', NEW1],
    ['id novo que já existe', (x) => sceneOf(x, H1, [{ op: 'insert', afterId: DIAL1, newId: ACTION2, type: 'description', text: 'x' }]), 'duplicate-id', ACTION2],
    ['id novo que não é UUID v4 minúsculo', (x) => sceneOf(x, H1, [{ op: 'insert', afterId: DIAL1, newId: 'NOT-A-UUID', type: 'description', text: 'x' }]), 'duplicate-id', 'NOT-A-UUID'],
    ['duas mudanças na mesma linha', (x) => sceneOf(x, H1, [edit(x, ACTION1, 'A.'), del(x, ACTION1)]), 'para-changed', ACTION1],
  ])('recusa: %s', (_why, build, refusal, paragraphId) => {
    const out = applySendPlan(LIGHT, [build(LIGHT)]);
    expect(out.results[0]).toMatchObject({ ok: false, refusal, ...(paragraphId ? { paragraphId } : {}) });
    expect(out.xml).toBe(LIGHT);
  });

  it('id repetido no arquivo: duplicate-id; tipo que o editor não tem (New Act) não se apaga nem retipa', () => {
    const dupId = 'aaaaaaaa-0000-4000-8000-000000000008';
    const xml = mini([
      HEAD,
      `    <Paragraph Type="Action" id="${dupId}">\n      <Text>One.</Text>\n    </Paragraph>`,
      `    <Paragraph Type="New Act" id="aaaaaaaa-0000-4000-8000-000000000009">\n      <Text>ACT TWO</Text>\n    </Paragraph>`,
      `    <Paragraph Type="Action" id="${dupId}">\n      <Text>Two.</Text>\n    </Paragraph>`,
    ]);
    const s = (ops: FdxSendOp[]): FdxSendScene => ({ key: 'k', headingId: HEAD_ID, expectHeading: 'INT. HALL - DAY', ops });
    expect(applySendPlan(xml, [s([{ op: 'edit', id: dupId, expect: 'One.', text: 'Uno.' }])]).results[0]).toMatchObject({ refusal: 'duplicate-id' });
    const act = 'aaaaaaaa-0000-4000-8000-000000000009';
    expect(applySendPlan(xml, [s([{ op: 'delete', id: act, expect: 'ACT TWO' }])]).results[0]).toMatchObject({ refusal: 'type-not-editable' });
    expect(applySendPlan(xml, [s([{ op: 'edit', id: act, expect: 'ACT TWO', text: 'ACT TWO', type: 'character' }])]).results[0]).toMatchObject({
      refusal: 'type-not-editable',
    });
    // texto de um New Act pode mudar (só tipo/apagar são restritos)
    expect(applySendPlan(xml, [s([{ op: 'edit', id: act, expect: 'ACT TWO', text: 'ACT 2' }])]).results[0]).toEqual({ key: 'k', ok: true });
  });
});

const TUTORIAL = 'C:/Program Files (x86)/Final Draft 13/Tutorial/Tangle & Moss FD 13 - Script.fdxt';
(fs.existsSync(TUTORIAL) ? describe : describe.skip)('applySendPlan no tutorial do Final Draft 13 (CRLF, DualDialogue)', () => {
  // Com as notas do produtor: elas andam junto (ver fdxShellMarks.test.ts).
  const xml = fs.existsSync(TUTORIAL) ? fs.readFileSync(TUTORIAL, 'utf8') : '';

  it('cena com fala dupla é recusada; noutra, inserir/editar/apagar saem com CRLF e conferem', () => {
    const spans = scanFdx(xml);
    const paras = spans.paragraphs;
    const heads = paras.filter((p) => p.type === 'Scene Heading');
    const bodyOf = (h: (typeof paras)[number]): typeof paras => {
      const out: typeof paras = [];
      for (let i = h.index + 1; i < paras.length && paras[i].type !== 'Scene Heading'; i++) out.push(paras[i]);
      return out;
    };
    const dualHead = heads.find((h) => bodyOf(h).some((p) => p.dual))!;
    const plainHead = heads.find((h) => {
      const body = bodyOf(h);
      return body.length >= 3 && body.every((p) => !p.dual && !!p.text);
    })!;
    const body = bodyOf(plainHead).filter((p) => p.text);
    const lastEditable = [...body].reverse().find((p) => /^(Action|Character|Dialogue|Parenthetical|Transition|General|Shot)$/.test(p.type))!;
    const out = applySendPlan(xml, [
      { key: 'dual', headingId: dualHead.id!, expectHeading: dualHead.text, ops: [{ op: 'edit', id: dualHead.id!, expect: dualHead.text, text: 'INT. SOMEWHERE - DAY' }] },
      {
        key: 'plain',
        headingId: plainHead.id!,
        expectHeading: plainHead.text,
        ops: [
          { op: 'insert', afterId: plainHead.id!, newId: NEW1, type: 'description', text: 'A brand new line & more.' },
          { op: 'edit', id: body[0].id!, expect: body[0].text, text: `${body[0].text} Edited.` },
          { op: 'delete', id: lastEditable.id!, expect: lastEditable.text },
        ],
      },
    ]);
    expect(out.results).toEqual([
      expect.objectContaining({ key: 'dual', ok: false, refusal: 'opaque' }),
      { key: 'plain', ok: true },
    ]);
    expect(out.xml).toContain(`\r\n    <Paragraph Type="Action" id="${NEW1}">\r\n      <Text>A brand new line &amp; more.</Text>\r\n    </Paragraph>`);
    expect(out.xml.replace(/\r\n/g, '').includes('\n')).toBe(false);
    expect(verifySendPlan(xml, out.xml, out.planned)).toBeNull();
  });

  it('colapso cruzando runs guarda o espaço do resto da linha (dois espaços, NBSP): só o trecho editado muda', () => {
    const id = 'aaaaaaaa-0000-4000-8000-000000000002';
    const attrs = 'Font="Courier Final Draft" RevisionID="0" Size="12" Style=""';
    const xml = mini([
      HEAD,
      `    <Paragraph Type="Action" id="${id}">`,
      `      <Text AdornmentStyle="0" ${attrs}>She waits.  Then </Text>`,
      `      <Text AdornmentStyle="-1" ${attrs}>MOSSY</Text>`,
      `      <Text AdornmentStyle="0" ${attrs}> runs.  Mr.\u00a0Smith follows.</Text>`,
      '    </Paragraph>',
    ]);
    const cur = textOf(xml, id);
    const out = applySendPlan(xml, [sceneOf(xml, HEAD_ID, [edit(xml, id, cur.replace('MOSSY runs', 'Mossy walks'))])]);
    expect(out.results[0].ok).toBe(true);
    expect(runsBlock(out.xml, id)).toBe(`<Text AdornmentStyle="0" ${attrs}>She waits.  Then Mossy walks.  Mr.\u00a0Smith follows.</Text>`);
    expect(verifySendPlan(xml, out.xml, out.planned)).toBeNull();
  });
});

// ---- marcas por posição no corpo (Script Notes, DeletedText, IgnoredRanges) ---
// O FD 13 guarda as notas do roteiro (e as marcas de texto apagado de revisões
// e as faixas que o corretor ignora) FORA dos parágrafos, por posição no texto
// do corpo inteiro. Um envio que muda o tamanho do texto antes delas leva junto
// as notas e as faixas do corretor (os casos: fdxShellMarks.test.ts); o texto
// apagado, que não foi medido, segue recusado ('notes'), e nada se mexe.

describe('applySendPlan: marcas por posição no corpo', () => {
  const ID_A1 = 'aaaaaaaa-0000-4000-8000-000000000002';
  const ID_H2 = 'aaaaaaaa-0000-4000-8000-000000000003';
  const ID_A2 = 'aaaaaaaa-0000-4000-8000-000000000004';
  const A1 = 'Rain beats on the old roof while the keeper climbs the stairs, one slow step at a time.';
  const A2 = 'Wind howls over the empty road.';
  const paras = [
    HEAD,
    `    <Paragraph Type="Action" id="${ID_A1}">\n      <Text>${A1}</Text>\n    </Paragraph>`,
    `    <Paragraph Type="Scene Heading" id="${ID_H2}">\n      <Text>EXT. ROAD - NIGHT</Text>\n    </Paragraph>`,
    `    <Paragraph Type="Action" id="${ID_A2}">\n      <Text>${A2}</Text>\n    </Paragraph>`,
  ];
  // o texto do corpo como o FD conta: cada parágrafo + 1 separador
  const BODY = `INT. HALL - DAY\n${A1}\nEXT. ROAD - NIGHT\n${A2}\n`;
  const WIND = BODY.indexOf('Wind');
  const notes = (ranges: Array<[number, number]>): string =>
    `\n  <ScriptNotes>\n${ranges.map(([a, b], i) => `    <ScriptNote Id="${i + 1}" Name="" Range="${a},${b}" Type="Producer">\n      <Paragraph>\n        <Text>check this</Text>\n      </Paragraph>\n    </ScriptNote>`).join('\n')}\n  </ScriptNotes>`;
  const TAIL = '\n  <LockedPages/>\n  <Revisions ActiveSet="1" RevisionMode="No"/>';
  const withTail = (extra: string): string => mini(paras, `${extra}${TAIL}`);
  const editA1 = (xml: string): FdxSendScene[] => [sceneOf(xml, HEAD_ID, [edit(xml, ID_A1, `${A1} The door creaks.`)], 'one')];
  const editA2 = (xml: string): FdxSendScene[] => [sceneOf(xml, ID_H2, [edit(xml, ID_A2, 'Wind howls over the empty road. A truck passes.')], 'two')];

  it('nota DEPOIS da mudança: a cena passa e a nota anda com a palavra dela', () => {
    expect(BODY.slice(WIND, WIND + 4)).toBe('Wind');
    const xml = withTail(notes([[WIND, WIND + 4]]));
    const out = applySendPlan(xml, editA1(xml));
    expect(out.results).toEqual([{ key: 'one', ok: true }]);
    const by = ' The door creaks.'.length;
    expect(out.xml).toContain(`Range="${WIND + by},${WIND + 4 + by}"`);
    expect(verifySendPlan(xml, out.xml, out.planned)).toBeNull();
    // na própria linha da nota, uma edição depois dela não a move
    const own = applySendPlan(xml, editA2(xml));
    expect(own.results[0].ok).toBe(true);
    expect(own.xml).toContain(`Range="${WIND},${WIND + 4}"`);
  });

  it('texto apagado de revisão bem ANTES da mudança: a cena passa; dentro da folga, não', () => {
    const xml = withTail('\n  <DeletedText>\n    <DeletedTextLocation Offset="4" RevisionID="1"/>\n  </DeletedText>');
    const out = applySendPlan(xml, editA2(xml));
    expect(out.results).toEqual([{ key: 'two', ok: true }]);
    expect(out.xml).toContain('Offset="4"');
    expect(verifySendPlan(xml, out.xml, out.planned)).toBeNull();
    expect(applySendPlan(xml, editA1(xml)).results[0]).toMatchObject({ ok: false, refusal: 'notes' });
  });

  it('só retipar (texto igual) não move posição nenhuma: passa mesmo com a nota depois', () => {
    const xml = withTail(notes([[WIND, WIND + 4]]));
    const out = applySendPlan(xml, [sceneOf(xml, HEAD_ID, [edit(xml, ID_A1, A1, 'transition')], 'one')]);
    expect(out.results).toEqual([{ key: 'one', ok: true }]);
    expect(verifySendPlan(xml, out.xml, out.planned)).toBeNull();
  });

  it.each<[string, string, boolean]>([
    ['DeletedText (revisões marcadas, revisão desligada)', `\n  <DeletedText>\n    <DeletedTextLocation Offset="${WIND}" RevisionID="1"/>\n  </DeletedText>`, false],
    ['IgnoredRanges do corretor', `\n  <SpellCheckIgnoreLists>\n    <IgnoredRanges>\n      <Range End="${WIND + 4}" Start="${WIND}"/>\n    </IgnoredRanges>\n    <IgnoredWords/>\n  </SpellCheckIgnoreLists>`, true],
    ['IgnoredRanges vazio', '\n  <SpellCheckIgnoreLists>\n    <IgnoredRanges/>\n    <IgnoredWords/>\n  </SpellCheckIgnoreLists>', true],
    ['nota sem posição legível (conta como "em qualquer lugar")', '\n  <ScriptNotes>\n    <ScriptNote Id="1" Range="?"/>\n  </ScriptNotes>', false],
  ])('%s', (_why, extra, ok) => {
    const xml = withTail(extra);
    expect(applySendPlan(xml, editA1(xml)).results[0]).toMatchObject(ok ? { ok: true } : { ok: false, refusal: 'notes' });
  });
});

describe('applySendPlan: inserir e apagar linhas vizinhas no mesmo envio', () => {
  it('linha nova depois de A com a linha logo abaixo de A apagada, em qualquer ordem no plano', () => {
    const ins: FdxSendOp = { op: 'insert', afterId: ACTION1, newId: NEW1, type: 'description', text: 'Thunder.' };
    const ins2: FdxSendOp = { op: 'insert', afterId: NEW1, newId: NEW2, type: 'description', text: 'Then nothing.' };
    const gone: FdxSendOp = { op: 'delete', id: CHAR1, expect: textOf(LIGHT, CHAR1) };
    for (const ops of [[gone, ins, ins2], [ins, ins2, gone]]) {
      const out = applySendPlan(LIGHT, [sceneOf(LIGHT, H1, ops, 'k')]);
      expect(out.results).toEqual([{ key: 'k', ok: true }]);
      expect(verifySendPlan(LIGHT, out.xml, out.planned)).toBeNull();
      const body = parseFdx(out.xml).scenes[0].paragraphs!.map((p) => p.id);
      expect(body.slice(0, 4)).toEqual([ACTION1, NEW1, NEW2, DIAL1]);
    }
  });
});

describe('sendableText: o texto que vai para o arquivo', () => {
  it('quebra de linha manual (\\v) e quebra de página (\\f) viram espaço, nunca palavras coladas', () => {
    expect(sendableText('Rain hammers the\fglass by\vhand.')).toBe('Rain hammers the glass by hand.');
    expect(sendableText('Ana co\u0002oks.\uFFFF')).toBe('Ana cooks.');
  });
});

describe('verifySendPlan: pega remendo quebrado', () => {
  const plan = [sceneOf(LIGHT, H1, [edit(LIGHT, ACTION1, 'Rain hammers the glass. MARA (41s) trims the lamp wick by hand.')])];
  const out = applySendPlan(LIGHT, plan);

  it('o remendo certo confere', () => {
    expect(verifySendPlan(LIGHT, out.xml, out.planned)).toBeNull();
  });

  it.each<[string, (x: string) => string]>([
    ['texto de uma cena fora do plano', (x) => x.replace('<Text> posts. </Text>', '<Text> piles. </Text>')],
    ['texto da cena do plano diferente do plano', (x) => x.replace('MARA (41s)', 'MARA (42s)')],
    ['marcador do arquivo (revisão)', (x) => x.replace('RevisionMode="No"', 'RevisionMode="Yes"')],
    ['bytes fora das cenas (WindowState)', (x) => x.replace('<WindowState Height="1001"', '<WindowState Height="1002"')],
    ['XML quebrado', (x) => x.replace('</TitlePage>', '')],
    ['id trocado numa linha do plano', (x) => x.replace(ACTION1, NEW1)],
  ])('%s', (_why, breakIt) => {
    const broken = breakIt(out.xml);
    expect(broken).not.toBe(out.xml);
    expect(verifySendPlan(LIGHT, broken, out.planned)).toEqual(expect.any(String));
  });

  it('plano adulterado (a cena esperada não bate com o XML)', () => {
    const tampered = out.planned.map((p) => ({ ...p, expected: { ...p.expected, heading: 'INT. ELSEWHERE - NIGHT' } }));
    expect(verifySendPlan(LIGHT, out.xml, tampered)).toEqual(expect.any(String));
  });
});

// ---- pipeline de I/O --------------------------------------------------------

describe('createFdxSender (pasta temporária)', () => {
  let tmp: string;
  let dir: string;
  let file: string;
  let root: string;
  let original: Buffer;
  let watched: string | null;
  let selfSha: string | undefined;
  let clock: number;
  let deps: FdxSenderDeps & { noteSelfWrite: jest.Mock; echo: jest.Mock; reveal: jest.Mock; probeOpen: jest.Mock };
  let spies: jest.SpyInstance[];

  const OPEN_OK: OpenProbe = { exists: true, openElsewhere: false, readOnly: false, detectable: true };
  const plan1 = (xml = LIGHT, text = 'Rain hammers the glass. MARA (41s) trims the lamp wick by hand.'): FdxSendScene[] => [
    sceneOf(xml, H1, [edit(xml, ACTION1, text)], 'card-1#0'),
  ];
  const tempsIn = (folder: string): string[] => fs.readdirSync(folder).filter((n) => n.startsWith('~$'));

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fdx-send-'));
    dir = path.join(tmp, 'roteiros');
    fs.mkdirSync(dir);
    file = path.join(dir, 'Lighthouse.fdx');
    fs.copyFileSync(FIXTURE, file);
    original = fs.readFileSync(file);
    root = path.join(tmp, 'userData', 'cowork');
    watched = file;
    selfSha = undefined;
    clock = Date.UTC(2026, 11, 17, 10, 0, 0);
    deps = {
      rootDir: () => root,
      watchedPath: () => watched,
      noteSelfWrite: jest.fn((sha: string) => { selfSha = sha; }),
      // imita o watcher: relê e marca origin 'self' se o sha for o que o app gravou
      echo: jest.fn(async (): Promise<ShellPayload> => {
        const sha = sha256(fs.readFileSync(file));
        return {
          path: file, fileName: path.basename(file), ok: true, sceneCount: 0, paragraphCount: 0, scenes: [], fullText: '',
          updatedAt: '', meta: { sha256: sha, size: 0, mtimeMs: 0, eol: 'lf', bom: false, encodingOk: true }, watchId: 1, seq: 3,
          ...(sha === selfSha ? { origin: 'self' as const } : {}),
        };
      }),
      reveal: jest.fn(),
      platform: 'win32',
      probeOpen: jest.fn(async () => OPEN_OK),
      now: () => new Date((clock += 1000)),
      renameRetryMs: 50,
    };
    spies = [jest.spyOn(console, 'warn').mockImplementation(() => undefined), jest.spyOn(console, 'log').mockImplementation(() => undefined)];
  });

  afterEach(() => {
    for (const s of spies) s.mockRestore();
    try { fs.chmodSync(file, 0o666); } catch { /* já saiu */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('envio: grava o remendo, confere, guarda before/after/fixa/cópia visível e devolve o eco origin self', async () => {
    const sender = createFdxSender(deps);
    const res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1(), label: 'Sent 1 change' });
    expect(res).toMatchObject({ ok: true, scenes: [{ key: 'card-1#0', ok: true }], sha256Before: sha256(original) });
    const written = fs.readFileSync(file);
    expect(written.toString('utf8')).toBe(LIGHT.replace('MARA (40s)', 'MARA (41s)'));
    expect(res.sha256After).toBe(sha256(written));
    expect(res.sendId).toMatch(/^[0-9a-z]+-[0-9a-f]{8}$/);
    expect(res.backups?.before).toMatchObject({ kind: 'before', sha256: sha256(original), label: 'Sent 1 change', sendId: res.sendId, size: original.length });
    expect(fs.readFileSync(res.backups!.before!.path).equals(original)).toBe(true);
    expect(res.backups?.after).toMatchObject({ kind: 'after', sha256: res.sha256After, sendId: res.sendId });
    expect(fs.readFileSync(res.backups!.after!.path).equals(written)).toBe(true);
    const visible = path.join(dir, 'Lighthouse (before FilmAssistant).fdx');
    expect(res.backups?.visibleCopy).toBe(visible);
    expect(fs.readFileSync(visible).equals(original)).toBe(true);
    expect(res.payload).toMatchObject({ origin: 'self', meta: { sha256: res.sha256After } });
    expect(deps.noteSelfWrite).toHaveBeenCalledWith(res.sha256After);
    expect(tempsIn(dir)).toEqual([]);
    // sem cópia fixa antes: o envio fixou os bytes de então como 'earliest'
    const list = await sender.backups({ path: file });
    expect(list.map((e) => e.kind)).toEqual(['after', 'before', 'earliest']);
    expect(list[2].sha256).toBe(sha256(original));
    // 2º envio: a cópia visível não se repete
    const res2 = await sender.send({ path: file, baseSha256: res.sha256After!, scenes: plan1(written.toString('utf8'), 'Rain.') });
    expect(res2.ok).toBe(true);
    expect(res2.backups?.visibleCopy).toBeUndefined();
    expect(fs.readdirSync(dir).sort()).toEqual(['Lighthouse (before FilmAssistant).fdx', 'Lighthouse.fdx']);
  });

  it('cópia visível com o nome ocupado vira " (before FilmAssistant 2)"; ela falhar não segura o envio', async () => {
    fs.writeFileSync(path.join(dir, 'Lighthouse (before FilmAssistant).fdx'), 'outro arquivo');
    const res = await createFdxSender(deps).send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(res.backups?.visibleCopy).toBe(path.join(dir, 'Lighthouse (before FilmAssistant 2).fdx'));
    expect(fs.readFileSync(path.join(dir, 'Lighthouse (before FilmAssistant).fdx'), 'utf8')).toBe('outro arquivo');
  });

  it('dryRun: confere e devolve as cenas, sem sonda, sem cópias, sem escrever', async () => {
    const res = await createFdxSender(deps).send({ path: file, baseSha256: sha256(original), scenes: plan1(), dryRun: true });
    expect(res).toEqual({ ok: true, scenes: [{ key: 'card-1#0', ok: true }], sha256Before: sha256(original) });
    expect(deps.probeOpen).not.toHaveBeenCalled();
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('base mudou: recusa (base-changed) e nada é tocado', async () => {
    const res = await createFdxSender(deps).send({ path: file, baseSha256: 'f'.repeat(64), scenes: plan1() });
    expect(res).toMatchObject({ ok: false, refusal: 'base-changed', message: 'Lighthouse.fdx changed since you reviewed — review again.' });
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('o Final Draft salva no último instante (antes do rename): base-changed, temp e cópia before saem', async () => {
    const fdSave = LIGHT.replace('hammers', 'pounds');
    deps.noteSelfWrite.mockImplementation((sha: string) => { selfSha = sha; fs.writeFileSync(file, fdSave); });
    const sender = createFdxSender(deps);
    const res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(res).toMatchObject({ ok: false, refusal: 'base-changed' });
    expect(fs.readFileSync(file, 'utf8')).toBe(fdSave);
    expect(tempsIn(dir)).toEqual([]);
    expect((await sender.backups({ path: file })).map((e) => e.kind)).toEqual(['earliest']);
  });

  it('aberto no Final Draft (sonda mockada): open-elsewhere, nada gravado', async () => {
    deps.probeOpen.mockResolvedValue({ ...OPEN_OK, openElsewhere: true });
    const res = await createFdxSender(deps).send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(res).toMatchObject({
      ok: false,
      refusal: 'open-elsewhere',
      message: 'Close Lighthouse.fdx in Final Draft first (File › Close), then send again.',
    });
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('sonda padrão no win32: open r+ com EBUSY = aberto em outro lugar; somente leitura é dito', async () => {
    const realOpen = fs.promises.open.bind(fs.promises);
    const spy = jest.spyOn(fs.promises, 'open').mockImplementation((async (p: fs.PathLike, flags?: string | number, ...rest: unknown[]) => {
      if (String(p) === file && flags === 'r+') throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return (realOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(p, flags, ...rest);
    }) as typeof fs.promises.open);
    try {
      expect(await defaultProbeOpen(file, 'win32')).toEqual({ exists: true, openElsewhere: true, readOnly: false, detectable: true });
    } finally {
      spy.mockRestore();
    }
    expect(await defaultProbeOpen(file, 'win32')).toEqual({ exists: true, openElsewhere: false, readOnly: false, detectable: true });
    expect(await defaultProbeOpen(path.join(dir, 'nope.fdx'), 'win32')).toMatchObject({ exists: false });
    fs.chmodSync(file, 0o444);
    expect(await defaultProbeOpen(file, 'win32')).toMatchObject({ readOnly: true, openElsewhere: false });
    const { probeOpen: _p, ...rest } = deps;
    const res = await createFdxSender(rest).send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(res).toMatchObject({ ok: false, refusal: 'io', message: expect.stringContaining('read-only') });
  });

  it('sonda padrão no win32: EPERM/EACCES no open r+ é permissão (ACL, Controlled folder access), não o Final Draft', async () => {
    const realOpen = fs.promises.open.bind(fs.promises);
    let code = 'EPERM';
    const spy = jest.spyOn(fs.promises, 'open').mockImplementation((async (p: fs.PathLike, flags?: string | number, ...rest: unknown[]) => {
      if (String(p) === fs.realpathSync.native(file) && flags === 'r+') throw Object.assign(new Error(`${code}: operation not permitted`), { code });
      return (realOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(p, flags, ...rest);
    }) as typeof fs.promises.open);
    try {
      expect(await defaultProbeOpen(fs.realpathSync.native(file), 'win32')).toMatchObject({ exists: true, openElsewhere: false, readOnly: true, denied: true });
      code = 'EACCES';
      expect(await defaultProbeOpen(fs.realpathSync.native(file), 'win32')).toMatchObject({ openElsewhere: false, denied: true });
      const { probeOpen: _p, ...rest } = deps;
      const sender = createFdxSender(rest);
      const res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
      expect(res).toMatchObject({ ok: false, refusal: 'io', message: expect.stringContaining('Windows won\'t let the app change Lighthouse.fdx') });
      expect(res.message).not.toContain('Close ');
      expect(await sender.probe({ path: file })).toMatchObject({ exists: true, openElsewhere: false, readOnly: true });
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(file).equals(original)).toBe(true);
  });

  it('pasta que não deixa criar arquivo (o temp falha com EPERM): mensagem de permissão da pasta, nada gravado', async () => {
    const realOpen = fs.promises.open.bind(fs.promises);
    const spy = jest.spyOn(fs.promises, 'open').mockImplementation((async (p: fs.PathLike, flags?: string | number, ...rest: unknown[]) => {
      if (/\.fa-[0-9a-f]+\.tmp$/.test(String(p)) && flags === 'wx') throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return (realOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(p, flags, ...rest);
    }) as typeof fs.promises.open);
    const sender = createFdxSender(deps);
    try {
      const res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
      expect(res).toMatchObject({ ok: false, refusal: 'io', message: expect.stringContaining('won\'t let the app create files in the folder') });
      expect(res.message).not.toContain('Close ');
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect(tempsIn(dir)).toEqual([]);
    expect((await sender.backups({ path: file })).map((e) => e.kind)).toEqual(['earliest']);
  });

  it('plataforma sem sonda (macOS): exige confirmedClosed', async () => {
    const { probeOpen: _p, ...rest } = deps;
    const sender = createFdxSender({ ...rest, platform: 'darwin' });
    const req = { path: file, baseSha256: sha256(original), scenes: plan1() };
    expect(await sender.send(req)).toMatchObject({ ok: false, refusal: 'not-confirmed-closed' });
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect(await sender.send({ ...req, confirmedClosed: true })).toMatchObject({ ok: true });
    expect(await sender.probe({ path: file })).toMatchObject({ exists: true, detectable: false, openElsewhere: false });
  });

  it('releitura que não confere: volta os bytes de antes (verify-failed)', async () => {
    const realRename = fs.promises.rename.bind(fs.promises);
    let calls = 0;
    const spy = jest.spyOn(fs.promises, 'rename').mockImplementation(async (from: fs.PathLike, to: fs.PathLike) => {
      await realRename(from, to);
      if (String(to) === fs.realpathSync.native(file) && ++calls === 1) fs.appendFileSync(file, '<!-- sync tool -->');
    });
    try {
      const res = await createFdxSender(deps).send({ path: file, baseSha256: sha256(original), scenes: plan1() });
      expect(res).toMatchObject({ ok: false, refusal: 'verify-failed', message: expect.stringContaining('put back as it was') });
      expect(fs.readFileSync(file).equals(original)).toBe(true);
      expect(fs.readFileSync(res.backups!.before!.path).equals(original)).toBe(true);
      expect(tempsIn(dir)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('rename travado o tempo todo: recusa, temp limpo, a cópia before sai do histórico', async () => {
    const realRename = fs.promises.rename.bind(fs.promises);
    // só o rename por cima do roteiro falha (os JSON das cópias seguem normais)
    const spy = jest.spyOn(fs.promises, 'rename').mockImplementation(async (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === fs.realpathSync.native(file)) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return realRename(from, to);
    });
    const sender = createFdxSender(deps);
    try {
      const res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
      // a sonda (mockada) diz que ninguém o tem aberto: não é o Final Draft (ver o teste do rename negado)
      expect(res).toMatchObject({ ok: false, refusal: 'io', message: expect.stringContaining('Another program is using Lighthouse.fdx') });
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect(tempsIn(dir)).toEqual([]);
    expect((await sender.backups({ path: file })).map((e) => e.kind)).toEqual(['earliest']);
  });

  it.each<[string, string, (x: string) => string]>([
    ['revisão ligada', 'revision-mode', (x) => x.replace('RevisionMode="No"', 'RevisionMode="Yes"')],
    ['páginas travadas', 'locked-pages', (x) => x.replace('<LockedPages/>', '<LockedPages>\n    <LockedPage Number="1"/>\n  </LockedPages>')],
    ['sem ids', 'no-ids', (x) => x.replace(/ id="[0-9a-f-]+"/g, '')],
  ])('marcador do arquivo: %s -> %s', async (_why, refusal, change) => {
    fs.writeFileSync(file, change(LIGHT));
    const bytes = fs.readFileSync(file);
    const res = await createFdxSender(deps).send({ path: file, baseSha256: sha256(bytes), scenes: plan1() });
    expect(res).toMatchObject({ ok: false, refusal, message: expect.stringContaining('Lighthouse.fdx') });
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });

  it('bytes que não são UTF-8: encoding', async () => {
    const bytes = Buffer.concat([original, Buffer.from([0xe9])]);
    fs.writeFileSync(file, bytes);
    expect(await createFdxSender(deps).send({ path: file, baseSha256: sha256(bytes), scenes: plan1() })).toMatchObject({ refusal: 'encoding' });
  });

  it('lista de permissão: outro caminho, nada observado, .fountain, hard link', async () => {
    const sender = createFdxSender(deps);
    const req = { path: file, baseSha256: sha256(original), scenes: plan1() };
    const other = path.join(dir, 'Other.fdx');
    fs.copyFileSync(FIXTURE, other);
    expect(await sender.send({ ...req, path: other })).toMatchObject({ refusal: 'not-watched' });
    watched = null;
    expect(await sender.send(req)).toMatchObject({ refusal: 'not-watched' });
    const fountain = path.join(dir, 'k.fountain');
    fs.writeFileSync(fountain, 'INT. A - DAY\n');
    watched = fountain;
    expect(await sender.send({ ...req, path: fountain })).toMatchObject({
      refusal: 'not-fdx',
      message: 'Sending to .fountain files comes later — make this change in your Fountain editor.',
    });
    watched = file;
    fs.linkSync(file, path.join(dir, 'Hardlink.fdx'));
    expect(await sender.send(req)).toMatchObject({ refusal: 'link' });
    expect(await sender.send({ ...req, scenes: 'x' } as never)).toMatchObject({ refusal: 'io' });
  });

  it('um envio por vez (busy)', async () => {
    let release: () => void = () => undefined;
    deps.probeOpen.mockImplementationOnce(() => new Promise<OpenProbe>((r) => { release = () => r(OPEN_OK); }));
    const sender = createFdxSender(deps);
    const req = { path: file, baseSha256: sha256(original), scenes: plan1() };
    const first = sender.send(req);
    await new Promise((r) => setTimeout(r, 10));
    expect(await sender.send(req)).toMatchObject({ refusal: 'busy' });
    expect(await sender.restore({ path: file, backupPath: file, expectSha256: sha256(original) })).toMatchObject({ refusal: 'busy' });
    release();
    expect(await first).toMatchObject({ ok: true });
  });

  it('cena recusada: refusal scenes com o resultado por cena, nada gravado', async () => {
    const scenes = [...plan1(), { ...sceneOf(LIGHT, H2, [{ op: 'edit', id: ACTION2, expect: 'stale', text: 'x' }]), key: 'card-2#0' }];
    const res = await createFdxSender(deps).send({ path: file, baseSha256: sha256(original), scenes });
    expect(res).toMatchObject({
      ok: false,
      refusal: 'scenes',
      scenes: [{ key: 'card-1#0', ok: true }, { key: 'card-2#0', ok: false, refusal: 'para-changed', paragraphId: ACTION2 }],
    });
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('restaurar: o before do envio volta por cima, guardando o atual como before-restore; eco origin self', async () => {
    const sender = createFdxSender(deps);
    const sent = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    const afterBytes = fs.readFileSync(file);
    const before = sent.backups!.before!;
    expect(await sender.restore({ path: file, backupPath: before.path, expectSha256: 'f'.repeat(64) })).toMatchObject({ refusal: 'base-changed' });
    const res = await sender.restore({ path: file, backupPath: before.path, expectSha256: sent.sha256After! });
    expect(res).toMatchObject({ ok: true, scenes: [], sha256Before: sent.sha256After, sha256After: sha256(original) });
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    expect(res.backups?.before).toMatchObject({ kind: 'before-restore', sha256: sent.sha256After });
    expect(fs.readFileSync(res.backups!.before!.path).equals(afterBytes)).toBe(true);
    expect(res.payload).toMatchObject({ origin: 'self', meta: { sha256: sha256(original) } });
    expect((await sender.backups({ path: file })).map((e) => e.kind)).toEqual(['before-restore', 'after', 'before', 'earliest']);
    expect(tempsIn(dir)).toEqual([]);
    // a cópia visível também pode voltar
    fs.writeFileSync(file, LIGHT.replace('hammers', 'pounds'));
    const cur = sha256(fs.readFileSync(file));
    const back = await sender.restore({ path: file, backupPath: sent.backups!.visibleCopy!, expectSha256: cur });
    expect(back).toMatchObject({ ok: true, sha256After: sha256(original) });
  });

  it('restaurar só cópia deste arquivo, e íntegra', async () => {
    const sender = createFdxSender(deps);
    const sent = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    const stray = path.join(dir, 'stray.fdx');
    fs.copyFileSync(FIXTURE, stray);
    expect(await sender.restore({ path: file, backupPath: stray, expectSha256: sent.sha256After! })).toMatchObject({ refusal: 'no-backup' });
    fs.appendFileSync(sent.backups!.before!.path, '<!-- mexido -->');
    expect(await sender.restore({ path: file, backupPath: sent.backups!.before!.path, expectSha256: sent.sha256After! })).toMatchObject({
      refusal: 'no-backup',
    });
    expect(sha256(fs.readFileSync(file))).toBe(sent.sha256After);
  });

  it(`rotação: ficam as ${KEEP_HISTORY} cópias before/after mais novas; a fixa nunca sai`, async () => {
    const sender = createFdxSender(deps);
    let xml = LIGHT;
    const firstBefore: string[] = [];
    for (let i = 0; i < 16; i++) {
      const res = await sender.send({ path: file, baseSha256: sha256(Buffer.from(xml, 'utf8')), scenes: plan1(xml, `Rain number ${i}.`) });
      expect(res.ok).toBe(true);
      if (i === 0) firstBefore.push(res.backups!.before!.path, res.backups!.after!.path);
      xml = fs.readFileSync(file, 'utf8');
    }
    const list = await sender.backups({ path: file });
    expect(list.filter((e) => e.kind !== 'earliest')).toHaveLength(KEEP_HISTORY);
    expect(list.filter((e) => e.kind === 'earliest')).toHaveLength(1);
    for (const p of firstBefore) expect(fs.existsSync(p)).toBe(false);
    expect(list[0].kind).toBe('after');
  });

  it('mostrar na pasta: só o arquivo observado, a cópia visível ou uma cópia da pasta dele', async () => {
    const sender = createFdxSender(deps);
    const sent = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(await sender.reveal({ path: file })).toBe(true);
    expect(deps.reveal).toHaveBeenLastCalledWith(fs.realpathSync.native(file));
    expect(await sender.reveal({ path: sent.backups!.visibleCopy })).toBe(true);
    expect(await sender.reveal({ path: sent.backups!.before!.path })).toBe(true);
    const stray = path.join(dir, 'notes.txt');
    fs.writeFileSync(stray, 'x');
    expect(await sender.reveal({ path: stray })).toBe(false);
    expect(await sender.reveal({ path: path.join(path.dirname(sent.backups!.before!.path), 'nope.fdx') })).toBe(false);
    expect(await sender.reveal({ path: os.tmpdir() })).toBe(false);
    watched = null;
    expect(await sender.reveal({ path: file })).toBe(false);
    expect(deps.reveal).toHaveBeenCalledTimes(3);
  });

  it('sonda: sha256 e marcadores do arquivo observado; caminho de fora = não existe', async () => {
    const sender = createFdxSender(deps);
    expect(await sender.probe({ path: file })).toEqual({
      ...OPEN_OK,
      sha256: sha256(original),
      flags: { revisionMode: false, lockedPages: false, hasIds: true },
    });
    expect(await sender.probe({ path: path.join(dir, 'x.fdx') })).toMatchObject({ exists: false });
  });

  // ---- revisão 2 da fase 1 ----

  /** O rename por cima do roteiro falha com EPERM (o resto segue normal). */
  const denyRenameOverFile = (): jest.SpyInstance => {
    const realRename = fs.promises.rename.bind(fs.promises);
    return jest.spyOn(fs.promises, 'rename').mockImplementation(async (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === fs.realpathSync.native(file)) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return realRename(from, to);
    });
  };

  it('restaurar a cópia mais velha de um histórico cheio: a rotação nunca apaga a cópia que está sendo restaurada', async () => {
    const sender = createFdxSender(deps);
    for (let i = 0; i < 16; i++) {
      const xml = LIGHT.replace('hammers', `hammers ${i}`); // um save do Final Draft antes de cada envio
      fs.writeFileSync(file, xml);
      expect((await sender.send({ path: file, baseSha256: sha256(Buffer.from(xml, 'utf8')), scenes: plan1(xml, `Rain number ${i}.`) })).ok).toBe(true);
    }
    const hist = (await sender.backups({ path: file })).filter((e) => e.kind !== 'earliest');
    expect(hist).toHaveLength(KEEP_HISTORY);
    const oldest = hist[hist.length - 1];
    const oldestBytes = fs.readFileSync(oldest.path);
    const cur = sha256(fs.readFileSync(file));
    const spy = denyRenameOverFile();
    try {
      expect(await sender.restore({ path: file, backupPath: oldest.path, expectSha256: cur })).toMatchObject({ ok: false });
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(oldest.path)).toBe(true);
    expect((await sender.backups({ path: file })).map((e) => e.path)).toContain(oldest.path);
    // dando certo, a cópia restaurada também continua lá
    expect(await sender.restore({ path: file, backupPath: oldest.path, expectSha256: cur })).toMatchObject({ ok: true });
    expect(fs.readFileSync(file).equals(oldestBytes)).toBe(true);
    expect(fs.existsSync(oldest.path)).toBe(true);
    expect((await sender.backups({ path: file })).map((e) => e.path)).toContain(oldest.path);
  });

  it('o arquivo apagado com o cowork ainda nele: as cópias seguem na lista e no "mostrar na pasta"', async () => {
    const sender = createFdxSender(deps);
    const sent = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(sent.ok).toBe(true);
    const listed = (await sender.backups({ path: file })).map((e) => e.path);
    expect(listed).toHaveLength(3);
    fs.unlinkSync(file);
    expect((await sender.backups({ path: file })).map((e) => e.path)).toEqual(listed);
    expect(await sender.reveal({ path: sent.backups!.before!.path })).toBe(true);
    expect(await sender.reveal({ path: sent.backups!.visibleCopy })).toBe(true);
  });

  it('o arquivo renomeado e reconectado: as cópias de antes seguem com ele, sem uma 2ª "(before FilmAssistant)" com o texto do app', async () => {
    const sender = createFdxSender(deps);
    const sent = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(sent.ok).toBe(true);
    const renamed = path.join(dir, 'Lighthouse v2.fdx');
    fs.renameSync(file, renamed);
    file = renamed;
    watched = renamed;
    const list = await sender.backups({ path: renamed });
    expect(list.map((e) => e.kind)).toEqual(['after', 'before', 'earliest']);
    expect(list[2].sha256).toBe(sha256(original));
    expect(await sender.reveal({ path: sent.backups!.before!.path })).toBe(true);
    const xml = fs.readFileSync(renamed, 'utf8');
    const res = await sender.send({ path: renamed, baseSha256: sha256(Buffer.from(xml, 'utf8')), scenes: plan1(xml, 'Rain.') });
    expect(res.ok).toBe(true);
    expect(res.backups?.visibleCopy).toBeUndefined();
    expect(fs.readdirSync(dir).sort()).toEqual(['Lighthouse (before FilmAssistant).fdx', 'Lighthouse v2.fdx']);
    // a cópia de antes do 1º envio (do nome antigo) ainda volta por cima do arquivo renomeado
    const back = await sender.restore({ path: renamed, backupPath: sent.backups!.before!.path, expectSha256: res.sha256After! });
    expect(back).toMatchObject({ ok: true, sha256After: sha256(original) });
  });

  it('releitura com OUTRO conteúdo no disco (um sync trouxe outra versão): ele fica guardado antes de os bytes de antes voltarem', async () => {
    const realRename = fs.promises.rename.bind(fs.promises);
    const outside = LIGHT.replace('hammers', 'drums');
    let calls = 0;
    const spy = jest.spyOn(fs.promises, 'rename').mockImplementation(async (from: fs.PathLike, to: fs.PathLike) => {
      await realRename(from, to);
      if (String(to) === fs.realpathSync.native(file) && ++calls === 1) fs.writeFileSync(file, outside);
    });
    const sender = createFdxSender(deps);
    try {
      expect(await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() })).toMatchObject({ ok: false, refusal: 'verify-failed' });
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    const kept = (await sender.backups({ path: file })).find((e) => e.sha256 === sha256(Buffer.from(outside, 'utf8')));
    expect(kept).toMatchObject({ kind: 'before-restore' });
    expect(fs.readFileSync(kept!.path, 'utf8')).toBe(outside);
  });

  it('a cópia visível só nasce de uma escrita que deu certo: um 1º envio que falhou não a gasta', async () => {
    const sender = createFdxSender(deps);
    const spy = denyRenameOverFile();
    try {
      const r1 = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
      expect(r1.ok).toBe(false);
      expect(r1.backups?.visibleCopy).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(fs.readdirSync(dir)).toEqual(['Lighthouse.fdx']);
    const fdSave = LIGHT.replace('hammers', 'pounds'); // o Final Draft salva antes do envio seguinte
    fs.writeFileSync(file, fdSave);
    const r2 = await sender.send({ path: file, baseSha256: sha256(Buffer.from(fdSave, 'utf8')), scenes: plan1(fdSave) });
    expect(r2.ok).toBe(true);
    const visible = path.join(dir, 'Lighthouse (before FilmAssistant).fdx');
    expect(r2.backups?.visibleCopy).toBe(visible);
    expect(fs.readFileSync(visible, 'utf8')).toBe(fdSave);
  });

  it('history.json ilegível (uma queda de energia): as cópias seguem listadas e não nasce uma 2ª cópia visível', async () => {
    const sender = createFdxSender(deps);
    const r1 = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(r1.ok).toBe(true);
    fs.writeFileSync(path.join(path.dirname(r1.backups!.before!.path), 'history.json'), '');
    const xml = fs.readFileSync(file, 'utf8');
    const r2 = await sender.send({ path: file, baseSha256: sha256(Buffer.from(xml, 'utf8')), scenes: plan1(xml, 'Rain.') });
    expect(r2.ok).toBe(true);
    expect(r2.backups?.visibleCopy).toBeUndefined();
    expect(fs.readdirSync(dir).sort()).toEqual(['Lighthouse (before FilmAssistant).fdx', 'Lighthouse.fdx']);
    const listed = await sender.backups({ path: file });
    for (const p of [r1.backups!.before!.path, r1.backups!.after!.path]) expect(listed.map((e) => e.path)).toContain(p);
    expect(listed.find((e) => e.path === r1.backups!.before!.path)).toMatchObject({ kind: 'before', sha256: sha256(original) });
    // o registro refeito não conta a mesma cópia duas vezes
    const reg = JSON.parse(fs.readFileSync(path.join(path.dirname(r1.backups!.before!.path), 'history.json'), 'utf8'));
    const paths = reg.entries.map((e: { path: string }) => e.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).toHaveLength(4);
  });

  it('history.json que existe mas não dá para LER (travado): o envio recusa sem regravar o registro nem tocar no arquivo', async () => {
    const sender = createFdxSender(deps);
    const r1 = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(r1.ok).toBe(true);
    const histFile = path.join(path.dirname(r1.backups!.before!.path), 'history.json');
    const registry = fs.readFileSync(histFile);
    const xml = fs.readFileSync(file, 'utf8');
    const realReadFile = fs.promises.readFile.bind(fs.promises);
    const spy = jest.spyOn(fs.promises, 'readFile').mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
      if (path.basename(String(p)) === 'history.json') throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return (realReadFile as (...a: unknown[]) => Promise<Buffer | string>)(p, ...rest);
    }) as typeof fs.promises.readFile);
    try {
      const r2 = await sender.send({ path: file, baseSha256: sha256(Buffer.from(xml, 'utf8')), scenes: plan1(xml, 'Rain.') });
      expect(r2).toMatchObject({ ok: false, refusal: 'no-backup' });
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(xml);
    expect(fs.readFileSync(histFile).equals(registry)).toBe(true);
  });

  it('as cópias e os registros vão ao disco (fsync) antes de o arquivo ser trocado', async () => {
    const realOpen = fs.promises.open.bind(fs.promises);
    const synced: string[] = [];
    let swappedAt = -1;
    const spyOpen = jest.spyOn(fs.promises, 'open').mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
      const fh = await (realOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(p, ...rest);
      const realSync = fh.sync.bind(fh);
      fh.sync = async (): Promise<void> => { synced.push(path.basename(String(p))); return realSync(); };
      return fh;
    }) as typeof fs.promises.open);
    const realRename = fs.promises.rename.bind(fs.promises);
    const spyRename = jest.spyOn(fs.promises, 'rename').mockImplementation(async (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === fs.realpathSync.native(file) && swappedAt < 0) swappedAt = synced.length;
      return realRename(from, to);
    });
    try {
      expect((await createFdxSender(deps).send({ path: file, baseSha256: sha256(original), scenes: plan1() })).ok).toBe(true);
    } finally {
      spyOpen.mockRestore();
      spyRename.mockRestore();
    }
    const beforeSwap = synced.slice(0, swappedAt);
    expect(beforeSwap.some((n) => /^pinned-.*\.fdx$/.test(n))).toBe(true);
    expect(beforeSwap.some((n) => /^before-.*\.fdx$/.test(n))).toBe(true);
    expect(beforeSwap).toEqual(expect.arrayContaining(['pinned.json.tmp', 'history.json.tmp']));
  });

  it('rename negado com a sonda dizendo livre (outro programa segura o arquivo): a mensagem não manda fechar o Final Draft', async () => {
    const sender = createFdxSender(deps);
    const sent = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(sent.ok).toBe(true);
    const spy = denyRenameOverFile();
    try {
      const xml = fs.readFileSync(file, 'utf8');
      const s = await sender.send({ path: file, baseSha256: sent.sha256After!, scenes: plan1(xml, 'Rain.') });
      expect(s).toMatchObject({ ok: false, refusal: 'io', message: expect.stringContaining('Another program') });
      expect(s.message).not.toContain('Final Draft first');
      const r = await sender.restore({ path: file, backupPath: sent.backups!.before!.path, expectSha256: sent.sha256After! });
      expect(r).toMatchObject({ ok: false, refusal: 'io', message: expect.stringContaining('Another program') });
      // a sonda de depois vê o Final Draft com o arquivo: aí sim, "feche no Final Draft" — e no restore, "restore again"
      deps.probeOpen.mockResolvedValueOnce(OPEN_OK).mockResolvedValueOnce({ ...OPEN_OK, openElsewhere: true });
      expect(await sender.send({ path: file, baseSha256: sent.sha256After!, scenes: plan1(xml, 'Rain.') })).toMatchObject({
        ok: false, refusal: 'open-elsewhere', message: 'Close Lighthouse.fdx in Final Draft first (File › Close), then send again.',
      });
      deps.probeOpen.mockResolvedValueOnce(OPEN_OK).mockResolvedValueOnce({ ...OPEN_OK, openElsewhere: true });
      expect(await sender.restore({ path: file, backupPath: sent.backups!.before!.path, expectSha256: sent.sha256After! })).toMatchObject({
        ok: false, refusal: 'open-elsewhere', message: 'Close Lighthouse.fdx in Final Draft first (File › Close), then restore again.',
      });
    } finally {
      spy.mockRestore();
    }
    expect(sha256(fs.readFileSync(file))).toBe(sent.sha256After);
  });

  // ---- revisão 3: as cópias de um roteiro renomeado, apagado ou copiado ----

  /** Outro roteiro (o episódio 2, feito por Save As do 1 e reescrito): ficou com UM slugline (id) do 1. */
  const EP2_ACTION = 'cccccccc-0000-4000-8000-000000000002';
  const episode2 = (): string =>
    '<?xml version="1.0" encoding="UTF-8" standalone="no" ?>\n<FinalDraft DocumentType="Script" Version="6">\n\n  <Content>\n' +
    `    <Paragraph Type="Scene Heading" id="${H1}">\n      <Text>INT. PRECINCT BULLPEN - DAY</Text>\n    </Paragraph>\n` +
    `    <Paragraph Type="Action" id="${EP2_ACTION}">\n      <Text>Detective ROSA slams a file on the desk.</Text>\n    </Paragraph>\n` +
    '    <Paragraph Type="Scene Heading" id="dddddddd-0000-4000-8000-000000000003">\n      <Text>EXT. HARBOR - NIGHT</Text>\n    </Paragraph>\n' +
    '    <Paragraph Type="Action" id="dddddddd-0000-4000-8000-000000000004">\n      <Text>Fog.</Text>\n    </Paragraph>\n' +
    '  </Content>\n  <LockedPages/>\n  <Revisions ActiveSet="1" RevisionMode="No"/>\n</FinalDraft>\n';

  it('outro roteiro (Save As do renomeado, reescrito) não herda as cópias dele: "Original", cópia visível e restauração são as dele', async () => {
    expect(await pinBackup(file, root, 'original')).not.toBeNull(); // o Open do episódio 1
    const sender = createFdxSender(deps);
    const s1 = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(s1.ok).toBe(true);
    fs.renameSync(file, path.join(dir, 'Lighthouse LOCKED.fdx')); // o episódio 1, travado com outro nome
    const ep2 = path.join(dir, 'Episode 2.fdx');
    fs.writeFileSync(ep2, episode2());
    const ep2Bytes = fs.readFileSync(ep2);
    file = ep2;
    watched = ep2;
    expect(await pinBackup(ep2, root, 'original')).not.toBeNull(); // o Open do episódio 2
    const list = await sender.backups({ path: ep2 });
    expect(list.map((e) => [e.kind, e.sha256])).toEqual([['original', sha256(ep2Bytes)]]);
    const xml = ep2Bytes.toString('utf8');
    const s2 = await sender.send({ path: ep2, baseSha256: sha256(ep2Bytes), scenes: [sceneOf(xml, H1, [edit(xml, EP2_ACTION, 'Rosa sits.')], 'card-2#0')] });
    expect(s2.ok).toBe(true);
    expect(s2.backups?.visibleCopy).toBe(path.join(dir, 'Episode 2 (before FilmAssistant).fdx'));
    expect(fs.readFileSync(s2.backups!.visibleCopy!).equals(ep2Bytes)).toBe(true);
    const back = await sender.restore({ path: ep2, backupPath: s1.backups!.before!.path, expectSha256: s2.sha256After! });
    expect(back).toMatchObject({ ok: false, refusal: 'no-backup' });
    expect(sha256(fs.readFileSync(ep2))).toBe(s2.sha256After);
  });

  it('duas cópias do roteiro (pen drive e notebook): a do notebook, editada, não herda; igual à do pen drive (que está fora), herda o que há até ali', async () => {
    const usb = path.join(tmp, 'usb');
    const laptop = path.join(tmp, 'laptop');
    fs.mkdirSync(usb);
    fs.mkdirSync(laptop);
    const a = path.join(usb, 'Script.fdx');
    fs.copyFileSync(FIXTURE, a);
    const sender = createFdxSender(deps);
    file = a;
    watched = a;
    const s1 = await sender.send({ path: a, baseSha256: sha256(original), scenes: plan1() });
    expect(s1.ok).toBe(true);
    // (1) a cópia do notebook igual ao pen drive (o último envio), coworkada com o pen drive fora: é o mesmo roteiro
    const b = path.join(laptop, 'Script.fdx');
    fs.copyFileSync(a, b);
    fs.renameSync(usb, path.join(tmp, 'usb-out'));
    file = b;
    watched = b;
    expect((await sender.backups({ path: b })).map((e) => e.path)).toContain(s1.backups!.before!.path);
    // o pen drive volta e recebe outro envio: as cópias DESSE envio são só dele; as de antes da separação são dos dois
    fs.renameSync(path.join(tmp, 'usb-out'), usb);
    file = a;
    watched = a;
    const aXml = fs.readFileSync(a, 'utf8');
    const s3 = await sender.send({ path: a, baseSha256: sha256(aXml), scenes: plan1(aXml, 'Rain.') });
    expect(s3.ok).toBe(true);
    file = b;
    watched = b;
    const listB = (await sender.backups({ path: b })).map((e) => e.path);
    for (const pth of [s3.backups!.before!.path, s3.backups!.after!.path]) expect(listB).not.toContain(pth);
    for (const pth of [s1.backups!.before!.path, s1.backups!.after!.path]) expect(listB).toContain(pth);
    const bSha = sha256(fs.readFileSync(b));
    expect(await sender.restore({ path: b, backupPath: s3.backups!.after!.path, expectSha256: bSha })).toMatchObject({ ok: false, refusal: 'no-backup' });
    // (2) uma cópia EDITADA no notebook antes do cowork, com o pen drive fora: outro roteiro
    const c = path.join(laptop, 'Script v2.fdx');
    fs.writeFileSync(c, LIGHT.replace('hammers', 'whispers on'));
    fs.renameSync(usb, path.join(tmp, 'usb-out'));
    file = c;
    watched = c;
    const cBytes = fs.readFileSync(c);
    const s4 = await sender.send({ path: c, baseSha256: sha256(cBytes), scenes: plan1(cBytes.toString('utf8'), 'Laptop.') });
    expect(s4.ok).toBe(true);
    expect(s4.backups?.visibleCopy).toBe(path.join(laptop, 'Script v2 (before FilmAssistant).fdx'));
    const listC = (await sender.backups({ path: c })).map((e) => e.path);
    for (const pth of [s1.backups!.before!.path, s3.backups!.after!.path]) expect(listC).not.toContain(pth);
  });

  it('o arquivo renomeado (mesmo roteiro): o 1º envio com o nome novo guarda uma cópia fixa dele mesmo', async () => {
    const sender = createFdxSender(deps);
    const sent = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(sent.ok).toBe(true);
    const renamed = path.join(dir, 'Lighthouse v2.fdx');
    fs.renameSync(file, renamed);
    file = renamed;
    watched = renamed;
    const xml = fs.readFileSync(renamed, 'utf8');
    const res = await sender.send({ path: renamed, baseSha256: sent.sha256After!, scenes: plan1(xml, 'Rain.') });
    expect(res.ok).toBe(true);
    const pins = (await sender.backups({ path: renamed })).filter((e) => e.kind === 'earliest' || e.kind === 'original');
    expect(pins.map((e) => e.sha256)).toEqual(expect.arrayContaining([sha256(original), sent.sha256After]));
    expect(path.dirname(pins.find((e) => e.sha256 === sent.sha256After)!.path)).not.toBe(path.dirname(sent.backups!.before!.path));
  });

  it('o arquivo apagado e o watch solto (trocar de story, reabrir o app): as cópias seguem na lista e no "mostrar na pasta"', async () => {
    const sender = createFdxSender(deps);
    const sent = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    expect(sent.ok).toBe(true);
    const listed = (await sender.backups({ path: file })).map((e) => e.path);
    expect(listed).toHaveLength(3);
    fs.unlinkSync(file);
    watched = null; // o watch saiu (FDX_WATCH de um arquivo sumido não começa outro)
    for (const s of [sender, createFdxSender(deps)]) { // o mesmo shell, e o app reaberto
      expect((await s.backups({ path: file })).map((e) => e.path)).toEqual(listed);
      expect(await s.reveal({ path: sent.backups!.before!.path })).toBe(true);
      expect(await s.reveal({ path: sent.backups!.visibleCopy })).toBe(true);
    }
    // a lista de permissão segue fechada para o resto
    const other = path.join(dir, 'Other.fdx');
    fs.copyFileSync(FIXTURE, other);
    const deleted = file;
    file = other;
    watched = other;
    const s2 = await sender.send({ path: other, baseSha256: sha256(original), scenes: plan1() });
    expect(s2.ok).toBe(true);
    watched = null;
    expect(await sender.backups({ path: other })).toEqual([]); // existe e não é o observado
    expect(await sender.reveal({ path: s2.backups!.before!.path })).toBe(false); // cópia de um arquivo que existe
    const stray = path.join(dir, 'notes.txt');
    fs.writeFileSync(stray, 'x');
    expect(await sender.reveal({ path: stray })).toBe(false);
    expect(await sender.restore({ path: deleted, backupPath: sent.backups!.before!.path, expectSha256: sha256(original) })).toMatchObject({ ok: false });
  });

  it('renomeado A -> B -> A: as cópias feitas com o nome B seguem na lista de A e voltam por cima dele', async () => {
    const a = file;
    const b = path.join(dir, 'Lighthouse FINAL.fdx');
    const sender = createFdxSender(deps);
    expect((await sender.send({ path: a, baseSha256: sha256(original), scenes: plan1() })).ok).toBe(true);
    fs.renameSync(a, b);
    file = b;
    watched = b;
    let xml = fs.readFileSync(b, 'utf8');
    const sb = await sender.send({ path: b, baseSha256: sha256(Buffer.from(xml, 'utf8')), scenes: plan1(xml, 'Two.') });
    expect(sb.ok).toBe(true);
    fs.renameSync(b, a);
    file = a;
    watched = a;
    expect((await sender.backups({ path: a })).map((e) => e.path)).toEqual(expect.arrayContaining([sb.backups!.before!.path, sb.backups!.after!.path]));
    xml = fs.readFileSync(a, 'utf8');
    const back = await sender.restore({ path: a, backupPath: sb.backups!.before!.path, expectSha256: sha256(Buffer.from(xml, 'utf8')) });
    expect(back).toMatchObject({ ok: true, sha256After: sb.backups!.before!.sha256 });
  });

  /** Depois do rename do app, um sync troca o arquivo por OUTRO conteúdo; `hold` = a releitura do alvo falha com EBUSY tantas vezes. */
  const swapAfterRename = (outside: string, hold: number): jest.SpyInstance[] => {
    const real = fs.realpathSync.native(file);
    const realRename = fs.promises.rename.bind(fs.promises);
    const realReadFile = fs.promises.readFile.bind(fs.promises);
    let busy = 0;
    let swapped = false;
    const r = jest.spyOn(fs.promises, 'rename').mockImplementation(async (from: fs.PathLike, to: fs.PathLike) => {
      await realRename(from, to);
      if (String(to) === real && !swapped) { swapped = true; fs.writeFileSync(file, outside); busy = hold; }
    });
    const rd = jest.spyOn(fs.promises, 'readFile').mockImplementation((async (pth: fs.PathLike, ...rest: unknown[]) => {
      if (busy > 0 && String(pth) === real) { busy--; throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); }
      return (realReadFile as (...a: unknown[]) => Promise<Buffer | string>)(pth, ...rest);
    }) as typeof fs.promises.readFile);
    return [r, rd];
  };

  it('a releitura falha uma vez (EBUSY) com outro conteúdo no disco: ele é guardado antes de os bytes de antes voltarem, e o aviso diz isso', async () => {
    const outside = LIGHT.replace('hammers', 'drums');
    const spies2 = swapAfterRename(outside, 1);
    const sender = createFdxSender(deps);
    let res;
    try {
      res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    } finally {
      for (const sp of spies2) sp.mockRestore();
    }
    expect(res).toMatchObject({ ok: false, refusal: 'verify-failed', message: expect.stringContaining('Backups') });
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    const kept = (await sender.backups({ path: file })).find((e) => e.sha256 === sha256(Buffer.from(outside, 'utf8')));
    expect(kept).toMatchObject({ kind: 'before-restore' });
  });

  it('a releitura não volta (o arquivo segue travado): nada é posto por cima do que não se pôde ver', async () => {
    const outside = LIGHT.replace('hammers', 'drums');
    const spies2 = swapAfterRename(outside, 1000);
    const sender = createFdxSender(deps);
    let res;
    try {
      res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    } finally {
      for (const sp of spies2) sp.mockRestore();
    }
    expect(res).toMatchObject({ ok: false, refusal: 'verify-failed' });
    expect(res!.message).toContain(res!.backups!.before!.path);
    expect(fs.readFileSync(file, 'utf8')).toBe(outside); // o conteúdo de fora ficou
  });

  it('o conteúdo de fora muda DE NOVO entre a cópia dele e a volta dos bytes de antes: não é sobrescrito', async () => {
    const outside = LIGHT.replace('hammers', 'drums');
    const again = LIGHT.replace('hammers', 'thunders');
    const spies2 = swapAfterRename(outside, 0);
    const realOpen = fs.promises.open.bind(fs.promises);
    let changed = false;
    spies2.push(jest.spyOn(fs.promises, 'open').mockImplementation((async (pth: fs.PathLike, ...rest: unknown[]) => {
      // o sync escreve outra vez enquanto a cópia do que ele trouxe é gravada
      if (!changed && /before-restore-/.test(String(pth))) { changed = true; fs.writeFileSync(file, again); }
      return (realOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(pth, ...rest);
    }) as typeof fs.promises.open));
    const sender = createFdxSender(deps);
    let res;
    try {
      res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    } finally {
      for (const sp of spies2) sp.mockRestore();
    }
    expect(res).toMatchObject({ ok: false, refusal: 'verify-failed' });
    expect(fs.readFileSync(file, 'utf8')).toBe(again);
    expect((await sender.backups({ path: file })).some((e) => e.sha256 === sha256(Buffer.from(outside, 'utf8')))).toBe(true);
  });

  it('rename negado no macOS: a mensagem não fala do Windows', async () => {
    const spy = denyRenameOverFile();
    try {
      const sender = createFdxSender({ ...deps, platform: 'darwin', probeOpen: jest.fn(async () => ({ ...OPEN_OK, detectable: false })) });
      const res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1(), confirmedClosed: true });
      expect(res).toMatchObject({ ok: false, refusal: 'io', message: expect.stringContaining('Another program is using Lighthouse.fdx') });
      expect(res.message).not.toContain('Windows');
    } finally {
      spy.mockRestore();
    }
  });

  // ---- revisão 4: o que um arquivo herda é um retrato, e só com a prova do que o app gravou ----

  /** Um envio a partir do arquivo como está no disco. */
  const sendText = async (sender: ReturnType<typeof createFdxSender>, p: string, text: string) => {
    const buf = fs.readFileSync(p);
    return sender.send({ path: p, baseSha256: sha256(buf), scenes: plan1(buf.toString('utf8'), text) });
  };
  const watchNow = (p: string): void => { file = p; watched = p; };
  const isLabelledOriginal = (list: Array<{ kind: string; sha256: string }>): boolean =>
    list.some((e) => e.kind === 'original' && e.sha256 === sha256(original));

  it('o pen drive que volta depois de o notebook ter envios: nenhuma "(before FilmAssistant)" com o texto do app, e a Original segue na lista', async () => {
    const usb = path.join(tmp, 'usb');
    const laptop = path.join(tmp, 'laptop');
    fs.mkdirSync(usb);
    fs.mkdirSync(laptop);
    const a = path.join(usb, 'Script.fdx');
    fs.copyFileSync(FIXTURE, a);
    watchNow(a);
    const sender = createFdxSender(deps);
    expect(await pinBackup(a, root, 'original', deps.now!())).not.toBeNull();
    expect((await sendText(sender, a, 'Usb one.')).ok).toBe(true);
    const b = path.join(laptop, 'Script.fdx');
    fs.copyFileSync(a, b);
    fs.renameSync(usb, path.join(tmp, 'usb-out'));
    watchNow(b);
    expect(await pinBackup(b, root, 'original', deps.now!())).not.toBeNull(); // o Open da cópia do notebook
    const s2 = await sendText(sender, b, 'Laptop one.');
    expect(s2.ok).toBe(true);
    expect(s2.backups?.visibleCopy).toBeUndefined();
    fs.renameSync(path.join(tmp, 'usb-out'), usb); // o pen drive volta
    const s3 = await sendText(sender, b, 'Laptop two.');
    expect(s3.ok).toBe(true);
    expect(s3.backups?.visibleCopy).toBeUndefined();
    expect(fs.readdirSync(laptop)).toEqual(['Script.fdx']);
    const list = await sender.backups({ path: b });
    expect(isLabelledOriginal(list)).toBe(true);
    expect(list.filter((e) => e.kind === 'original')).toHaveLength(1); // a fixa do notebook (texto do app) não passa por Original
  });

  it('a cópia do notebook ligada ao pen drive e o pen drive de volta ANTES do 1º envio dela: também sem "(before FilmAssistant)"', async () => {
    const usb = path.join(tmp, 'usb');
    fs.mkdirSync(usb);
    const a = path.join(usb, 'Script.fdx');
    fs.copyFileSync(FIXTURE, a);
    watchNow(a);
    const sender = createFdxSender(deps);
    expect((await sendText(sender, a, 'Usb one.')).ok).toBe(true);
    const b = path.join(dir, 'Script.fdx');
    fs.copyFileSync(a, b);
    fs.renameSync(usb, path.join(tmp, 'usb-out'));
    watchNow(b);
    expect(await sender.backups({ path: b })).not.toEqual([]); // o diálogo aberto com o pen drive fora
    fs.renameSync(path.join(tmp, 'usb-out'), usb);
    const s = await sendText(sender, b, 'Laptop one.');
    expect(s.ok).toBe(true);
    expect(s.backups?.visibleCopy).toBeUndefined();
  });

  it('renomeado, e um arquivo novo aparece no nome antigo: as cópias (a Original) ficam, e as do arquivo novo não entram', async () => {
    const sender = createFdxSender(deps);
    expect(await pinBackup(file, root, 'original', deps.now!())).not.toBeNull();
    const s1 = await sendText(sender, file, 'One.');
    expect(s1.ok).toBe(true);
    const old = file;
    const renamed = path.join(dir, 'Lighthouse Draft 2.fdx');
    fs.renameSync(old, renamed);
    watchNow(renamed);
    expect((await sendText(sender, renamed, 'Two.')).ok).toBe(true);
    const before = (await sender.backups({ path: renamed })).map((e) => e.path);
    fs.writeFileSync(old, LIGHT.replace('hammers', 'NEW SCRIPT'));
    watchNow(old);
    const other = await sendText(sender, old, 'Someone else.');
    expect(other.ok).toBe(true);
    watchNow(renamed);
    const list = await sender.backups({ path: renamed });
    expect(list.map((e) => e.path)).toEqual(before);
    expect(isLabelledOriginal(list)).toBe(true);
    expect(list.map((e) => e.path)).not.toContain(other.backups!.before!.path);
    const s3 = await sendText(sender, renamed, 'Three.');
    expect(s3.backups?.visibleCopy).toBeUndefined();
    expect(fs.readdirSync(dir).filter((n) => n.includes('(before FilmAssistant'))).toEqual(['Lighthouse (before FilmAssistant).fdx']);
    // a cópia de antes do 1º envio ainda volta por cima do arquivo renomeado
    expect(await sender.restore({ path: renamed, backupPath: s1.backups!.before!.path, expectSha256: s3.sha256After! })).toMatchObject({ ok: true });
  });

  it('dois episódios do mesmo modelo: o 2º não herda as cópias do 1º (arquivado), nem com o envio do 1º desfeito', async () => {
    for (const undone of [false, true]) {
      const tag = undone ? 'B' : 'A';
      const sender = createFdxSender(deps);
      const ep1 = path.join(dir, `Ep1${tag}.fdx`);
      fs.copyFileSync(FIXTURE, ep1);
      watchNow(ep1);
      expect(await pinBackup(ep1, root, 'original', deps.now!())).not.toBeNull();
      const s1 = await sendText(sender, ep1, 'Episode one.');
      expect(s1.ok).toBe(true);
      const last = undone
        ? await sender.restore({ path: ep1, backupPath: s1.backups!.before!.path, expectSha256: s1.sha256After! })
        : await sendText(sender, ep1, 'Episode one, later.');
      expect(last.ok).toBe(true);
      fs.renameSync(ep1, path.join(tmp, `archive-${tag}.fdx`));
      const ep2 = path.join(dir, `Ep2${tag}.fdx`);
      fs.copyFileSync(FIXTURE, ep2); // o mesmo modelo
      watchNow(ep2);
      expect(await pinBackup(ep2, root, 'original', deps.now!())).not.toBeNull();
      expect((await sender.backups({ path: ep2 })).map((e) => e.kind)).toEqual(['original']);
      const s2 = await sendText(sender, ep2, 'Episode two.');
      expect(s2.backups?.visibleCopy).toBe(path.join(dir, `Ep2${tag} (before FilmAssistant).fdx`));
      expect(await sender.restore({ path: ep2, backupPath: s1.backups!.after!.path, expectSha256: s2.sha256After! })).toMatchObject({ ok: false, refusal: 'no-backup' });
    }
  });

  it('renomeado logo depois de um Undo para uma cópia que não é a original: o vínculo vale (o app gravou aqueles bytes)', async () => {
    const sender = createFdxSender(deps);
    expect(await pinBackup(file, root, 'original', deps.now!())).not.toBeNull();
    const s1 = await sendText(sender, file, 'One.');
    const s2 = await sendText(sender, file, 'Two.');
    expect(await sender.restore({ path: file, backupPath: s2.backups!.before!.path, expectSha256: s2.sha256After! })).toMatchObject({ ok: true });
    const renamed = path.join(dir, 'Lighthouse v2.fdx');
    fs.renameSync(file, renamed);
    watchNow(renamed);
    expect((await sender.backups({ path: renamed })).map((e) => e.path)).toContain(s1.backups!.before!.path);
  });

  it('a cópia do notebook, que seguiu outro caminho, apagada: as cópias dela não entram no arquivo do pen drive', async () => {
    const a = path.join(dir, 'Script.fdx');
    const b = path.join(tmp, 'Script.fdx');
    fs.copyFileSync(FIXTURE, a);
    watchNow(a);
    const sender = createFdxSender(deps);
    expect((await sendText(sender, a, 'Usb one.')).ok).toBe(true);
    fs.copyFileSync(a, b);
    const away = path.join(tmp, 'usb-out.fdx');
    fs.renameSync(a, away);
    watchNow(b);
    const s2 = await sendText(sender, b, 'Laptop only.');
    expect(s2.ok).toBe(true);
    fs.renameSync(away, a);
    watchNow(a);
    expect((await sendText(sender, a, 'Usb two.')).ok).toBe(true);
    fs.unlinkSync(b);
    expect((await sender.backups({ path: a })).map((e) => e.path)).not.toContain(s2.backups!.after!.path);
    const cur = sha256(fs.readFileSync(a));
    expect(await sender.restore({ path: a, backupPath: s2.backups!.after!.path, expectSha256: cur })).toMatchObject({ ok: false, refusal: 'no-backup' });
  });

  it('A -> B -> A, e mais um envio com o nome A: as cópias feitas com o nome B seguem na lista', async () => {
    const a = file;
    const b = path.join(dir, 'Lighthouse FINAL.fdx');
    const sender = createFdxSender(deps);
    expect(await pinBackup(a, root, 'original', deps.now!())).not.toBeNull();
    expect((await sendText(sender, a, 'One.')).ok).toBe(true);
    fs.renameSync(a, b);
    watchNow(b);
    const sb = await sendText(sender, b, 'Two.');
    fs.renameSync(b, a);
    watchNow(a);
    expect((await sendText(sender, a, 'Three.')).ok).toBe(true);
    const list = await sender.backups({ path: a });
    expect(list.map((e) => e.path)).toEqual(expect.arrayContaining([sb.backups!.before!.path, sb.backups!.after!.path]));
    expect(new Set(list.map((e) => e.path)).size).toBe(list.length);
    expect(isLabelledOriginal(list)).toBe(true);
    expect(await sender.reveal({ path: sb.backups!.after!.path })).toBe(true);
  });

  it('movido para um caminho que já teve outro cowork: as cópias do nome de antes (a Original) vêm junto', async () => {
    const sender = createFdxSender(deps);
    const draft = path.join(dir, 'Draft.fdx');
    fs.writeFileSync(draft, LIGHT.replace('hammers', 'OLD DRAFT'));
    watchNow(draft);
    const old = await sendText(sender, draft, 'Old draft sent.');
    expect(old.ok).toBe(true);
    fs.unlinkSync(draft);
    const light = path.join(dir, 'Lighthouse.fdx');
    watchNow(light);
    expect(await pinBackup(light, root, 'original', deps.now!())).not.toBeNull();
    const s1 = await sendText(sender, light, 'One.');
    expect(s1.ok).toBe(true);
    fs.renameSync(light, draft);
    watchNow(draft);
    const list = await sender.backups({ path: draft });
    expect(list.map((e) => e.path)).toContain(s1.backups!.before!.path);
    expect(isLabelledOriginal(list)).toBe(true);
    expect(list.map((e) => e.path)).toContain(old.backups!.before!.path); // as do caminho seguem à mão
    expect(await sender.restore({ path: draft, backupPath: s1.backups!.before!.path, expectSha256: s1.sha256After! })).toMatchObject({ ok: true });
  });

  it('gravado, mas a releitura não volta (outro programa segura o arquivo): o resultado diz que o texto deve estar lá, com o sha gravado', async () => {
    const real = fs.realpathSync.native(file);
    const realRename = fs.promises.rename.bind(fs.promises);
    const realReadFile = fs.promises.readFile.bind(fs.promises);
    let held = false;
    const r = jest.spyOn(fs.promises, 'rename').mockImplementation(async (from: fs.PathLike, to: fs.PathLike) => {
      await realRename(from, to);
      if (String(to) === real) held = true;
    });
    const rd = jest.spyOn(fs.promises, 'readFile').mockImplementation((async (pth: fs.PathLike, ...rest: unknown[]) => {
      if (held && String(pth) === real) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return (realReadFile as (...a: unknown[]) => Promise<Buffer | string>)(pth, ...rest);
    }) as typeof fs.promises.readFile);
    const sender = createFdxSender(deps);
    let sent;
    let back;
    try {
      sent = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
      held = false;
      const before = sent.backups!.before!.path;
      back = await sender.restore({ path: file, backupPath: before, expectSha256: sha256(fs.readFileSync(file)) });
    } finally {
      r.mockRestore();
      rd.mockRestore();
    }
    expect(sent).toMatchObject({ ok: false, refusal: 'verify-failed', unverified: true, message: expect.stringContaining('most likely has the text you sent') });
    expect(sent.message).toContain(sent.backups!.before!.path);
    expect(sent.sha256After).toBe(deps.noteSelfWrite.mock.calls[0][0]);
    expect(deps.echo).toHaveBeenCalled(); // a releitura entra na fila do watcher, que insiste enquanto o arquivo está preso
    // o app gravou: a cópia visível nasce dos bytes de ANTES (a do envio seguinte teria o texto do app)
    expect(fs.readFileSync(sent.backups!.visibleCopy!).equals(original)).toBe(true);
    expect(sent.backups?.after).toMatchObject({ kind: 'after', sha256: sent.sha256After });
    expect(back).toMatchObject({ ok: false, refusal: 'verify-failed', unverified: true, sha256After: sha256(original) });
    expect(fs.readFileSync(file).equals(original)).toBe(true);
  });

  it('o que outro programa gravou por cima (a única cópia que há) não sai na rotação, e a lista diz de quem é', async () => {
    const outside = LIGHT.replace('hammers', 'COLLABORATOR');
    const spies2 = swapAfterRename(outside, 0);
    const sender = createFdxSender(deps);
    let res;
    try {
      res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1() });
    } finally {
      for (const sp of spies2) sp.mockRestore();
    }
    expect(res.message).toContain('kept as a copy in Backups');
    const kept = (await sender.backups({ path: file })).find((e) => e.sha256 === sha256(outside));
    expect(kept).toMatchObject({ kind: 'before-restore', label: 'Another program\'s version' });
    expect(res.message).toContain(kept!.label);
    for (let i = 0; i < KEEP_HISTORY / 2 + 2; i++) expect((await sendText(sender, file, `Send ${i}.`)).ok).toBe(true);
    const list = await sender.backups({ path: file });
    expect(list.map((e) => e.path)).toContain(kept!.path);
    expect(fs.readFileSync(kept!.path, 'utf8')).toBe(outside);
    expect(list.filter((e) => e.kind === 'before' || e.kind === 'after')).toHaveLength(KEEP_HISTORY);
  }, 30000);

  it('macOS: a pasta que não deixa criar o temporário não fala do Windows', async () => {
    const realOpen = fs.promises.open.bind(fs.promises);
    const spy = jest.spyOn(fs.promises, 'open').mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
      if (path.basename(String(p)).startsWith('~$')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return (realOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(p, ...rest);
    }) as typeof fs.promises.open);
    try {
      const sender = createFdxSender({ ...deps, platform: 'darwin', probeOpen: jest.fn(async () => ({ ...OPEN_OK, detectable: false })) });
      const res = await sender.send({ path: file, baseSha256: sha256(original), scenes: plan1(), confirmedClosed: true });
      expect(res).toMatchObject({ ok: false, refusal: 'io', message: expect.stringContaining('create files in the folder of Lighthouse.fdx') });
      expect(res.message).not.toMatch(/Windows|Controlled folder access/);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(file).equals(original)).toBe(true);
  });
});
