// O parser do shell (shell/src/fdx/parse.ts) contra um .fdx REAL salvo pelo
// Final Draft 13 (__fixtures__/lighthouse-fd13.fdx: runs picotados pelo corretor,
// id="GUID" em todo <Paragraph>, SceneProperties com <Paragraph> ANINHADO) e a
// cópia dele com dois remendos cirúrgicos que o FD reabriu sem reclamar
// (__fixtures__/lighthouse-fd13-patched.fdx). Fase 0 do "Send to Final Draft".
import { readFileSync } from 'fs';
import { join } from 'path';
import { parseFdx } from '../../shell/src/fdx/parse';

const fixture = (name: string): string => readFileSync(join(__dirname, '__fixtures__', name), 'utf8');

describe('parseFdx: arquivo real do Final Draft 13', () => {
  const res = parseFdx(fixture('lighthouse-fd13.fdx'));

  it('acha as 3 cenas com os sluglines exatos (runs juntados) e os ids dos headings', () => {
    expect(res.scenes.map((s) => s.heading)).toEqual([
      'INT. LIGHTHOUSE - NIGHT',
      'EXT. JETTY - CONTINUOUS',
      'INT. LIGHTHOUSE - STAIRWELL - LATER',
    ]);
    expect(res.scenes.map((s) => s.number)).toEqual(['1', '2', '3']);
    expect(res.scenes.map((s) => s.headingId)).toEqual([
      '59eb035c-af81-43dc-a9b0-784e50cbe593',
      '895fff1d-6df1-49a1-a0ed-995875d3afd3',
      '164b0803-a639-49b6-9e06-1d088c94207a',
    ]);
    expect(res.paragraphCount).toBe(11); // 3 headings + 8 do corpo
  });

  it('cena 1: corpo tipado, cada parágrafo com o id do FD e sem opaque', () => {
    const [s1] = res.scenes;
    expect(s1.paragraphs).toStrictEqual([
      {
        type: 'description',
        text: 'Rain hammers the glass. MARA (40s) trims the lamp wick by hand.',
        id: '6904c66a-9624-49e8-9059-b4993fa5aee5',
      },
      { type: 'character', text: 'MARA', id: '1ef7ef52-67b9-4cb3-b401-b2ccdc4295a8' },
      { type: 'dialogue', text: 'Nobody comes out here in weather like this.', id: '81d4c952-c515-47bc-98a5-f2397eaa8a2b' },
    ]);
    expect(s1.characters).toEqual(['MARA']);
    expect(s1.opaque).toBeUndefined();
    expect('opaque' in s1).toBe(false);
    expect(res.characters).toEqual(['MARA']);
  });

  it('o resto do roteiro segue como antes (tipos, snippet, lineCount, fullText)', () => {
    const [, s2, s3] = res.scenes;
    expect(s2.paragraphs?.map((p) => [p.type, p.text])).toEqual([
      ['description', 'A small boat knocks against the posts. Empty. Its lantern still lit.'],
    ]);
    expect(s2.characters).toEqual([]);
    expect(s3.paragraphs?.map((p) => p.type)).toEqual(['description', 'character', 'parenthetical', 'dialogue']);
    expect(s3.paragraphs?.map((p) => p.text)).toEqual([
      'Wet footprints climb the spiral stairs. Mara follows them up.',
      'MARA',
      '(quietly)',
      'Hello?',
    ]);
    expect(res.scenes[0].lineCount).toBe(2); // ação + diálogo (o cue não conta)
    expect(res.scenes[0].snippet).toBe('Rain hammers the glass. MARA (40s) trims the lamp wick by hand.');
    expect(res.fullText.split('\n').slice(0, 5)).toEqual([
      'INT. LIGHTHOUSE - NIGHT',
      'Rain hammers the glass. MARA (40s) trims the lamp wick by hand.',
      '',
      'MARA',
      'Nobody comes out here in weather like this.',
    ]);
    expect(res.scenes.every((s) => s.opaque === undefined)).toBe(true);
  });

  it('os <Paragraph> aninhados em SceneProperties/CharacterArcBeat não vazam para o corpo', () => {
    const nested = ['08f7bbf1-517d-40f3-b6fb-00651dd0616f', 'e5c3e276-33eb-4620-9107-2772da86bfa5'];
    const ids = res.scenes.flatMap((s) => (s.paragraphs ?? []).map((p) => p.id));
    expect(ids).toHaveLength(8);
    expect(ids.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    for (const id of nested) {
      expect(ids).not.toContain(id);
      expect(res.scenes.map((s) => s.headingId)).not.toContain(id);
    }
    expect(res.scenes.map((s) => s.paragraphs?.length)).toEqual([3, 1, 4]);
  });

  it('BOM UTF-8 antes do <?xml ainda parseia', () => {
    const withBom = parseFdx('﻿' + fixture('lighthouse-fd13.fdx'));
    expect(withBom.scenes.map((s) => s.heading)).toEqual(res.scenes.map((s) => s.heading));
    expect(withBom.fullText).toBe(res.fullText);
  });
});

describe('parseFdx: o arquivo remendado (o FD aceitou)', () => {
  const res = parseFdx(fixture('lighthouse-fd13-patched.fdx'));

  it('mantém o texto inserido dentro de um run e decodifica &amp; e &#8217;', () => {
    const [s1] = res.scenes;
    expect(s1.paragraphs?.[0]).toStrictEqual({
      type: 'description',
      text: 'Rain hammers the glass. [APP EDIT] MARA (40s) trims the lamp wick by hand.',
      id: '6904c66a-9624-49e8-9059-b4993fa5aee5',
    });
    expect(s1.paragraphs?.[2]).toStrictEqual({
      type: 'dialogue',
      text: 'Nobody comes out here in weather like this. Not even the ferry. [APP EDIT 2] & that’s that.',
      id: '81d4c952-c515-47bc-98a5-f2397eaa8a2b',
    });
    expect(res.fullText).not.toContain('&#8217;');
    expect(res.fullText).not.toContain('&amp;');
    expect(res.scenes).toHaveLength(3);
  });

  it('referência numérica hexadecimal também decodifica', () => {
    const xml =
      '<FinalDraft><Content>' +
      '<Paragraph Type="Scene Heading"><Text>INT. CASA - DIA</Text></Paragraph>' +
      '<Paragraph Type="Action"><Text>Espera &#x2014; nada.</Text></Paragraph>' +
      '</Content></FinalDraft>';
    const [s1] = parseFdx(xml).scenes;
    expect(s1.paragraphs?.[0].text).toBe('Espera — nada.');
    // arquivo sem ids (FD antigo): nada de id/headingId no payload
    expect('headingId' in s1).toBe(false);
    expect('id' in (s1.paragraphs?.[0] ?? {})).toBe(false);
  });

  it('um run que parece número fica texto (sem parseTagValue: "007" virava 7, "0x1F" virava 31)', () => {
    const xml =
      '<FinalDraft><Content>' +
      '<Paragraph Type="Scene Heading"><Text>INT. COFRE - NOITE</Text></Paragraph>' +
      '<Paragraph Type="Action"><Text>Agent </Text><Text>007</Text><Text> pays </Text><Text>12.50</Text>' +
      '<Text AdornmentStyle="-1">0x1F</Text><Text>1e3</Text></Paragraph>' +
      '<Paragraph Type="Character"><Text>GUARD </Text><Text RevisionID="1">2</Text></Paragraph>' +
      '</Content></FinalDraft>';
    const [s1] = parseFdx(xml).scenes;
    expect(s1.paragraphs?.map((p) => p.text)).toEqual(['Agent 007 pays 12.500x1F1e3', 'GUARD 2']);
  });
});

describe('parseFdx: <DualDialogue>', () => {
  // XML montado a partir do formato FDX (invólucro <Paragraph> com o bloco
  // <DualDialogue> e os <Paragraph> das falas dentro). AINDA NÃO capturado de um
  // save real do Final Draft: trocar por fixture quando houver um.
  const dualXml = (wrapperAttrs: string): string => `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>
<FinalDraft DocumentType="Script" Template="No" Version="5">
  <Content>
    <Paragraph${wrapperAttrs}>
      <DualDialogue>
        <Paragraph Type="Character" id="x1"><Text>GHOST</Text></Paragraph>
        <Paragraph Type="Dialogue" id="x2"><Text>Before any scene.</Text></Paragraph>
      </DualDialogue>
    </Paragraph>
    <Paragraph Type="Scene Heading" id="h1"><Text>INT. KITCHEN - DAY</Text></Paragraph>
    <Paragraph Type="Action" id="a1"><Text>They talk over each other.</Text></Paragraph>
    <Paragraph${wrapperAttrs}>
      <DualDialogue>
        <Paragraph Type="Character" id="c1"><Text>BOB</Text></Paragraph>
        <Paragraph Type="Dialogue" id="d1"><Text>It was </Text><Text AdornmentStyle="-1">you</Text><Text>.</Text></Paragraph>
        <Paragraph Type="Character" id="c2"><Text>ALICE (O.S.)</Text></Paragraph>
        <Paragraph Type="Parenthetical" id="p2"><Text>(shouting)</Text></Paragraph>
        <Paragraph Type="Dialogue" id="d2"><Text>It was you!</Text></Paragraph>
        <Paragraph Type="Dialogue" id="e2"/>
      </DualDialogue>
    </Paragraph>
    <Paragraph Type="Action" id="a2"><Text>Silence.</Text></Paragraph>
    <Paragraph Type="Scene Heading" id="h2"><Text>EXT. GARDEN - DAY</Text></Paragraph>
    <Paragraph Type="Action" id="a3"><Text>Nobody.</Text></Paragraph>
  </Content>
</FinalDraft>`;

  it.each([
    ['invólucro sem Type', ''],
    ['invólucro com o Type do 1º cue', ' Type="Character" id="w1"'],
  ])('%s: as falas entram na cena como opaque, e a cena fica opaque', (_label, attrs) => {
    const res = parseFdx(dualXml(attrs));
    expect(res.scenes.map((s) => s.heading)).toEqual(['INT. KITCHEN - DAY', 'EXT. GARDEN - DAY']);
    const [s1, s2] = res.scenes;
    expect(s1.paragraphs).toStrictEqual([
      { type: 'description', text: 'They talk over each other.', id: 'a1' },
      { type: 'character', text: 'BOB', id: 'c1', opaque: true },
      { type: 'dialogue', text: 'It was you.', id: 'd1', opaque: true },
      { type: 'character', text: 'ALICE (O.S.)', id: 'c2', opaque: true },
      { type: 'parenthetical', text: '(shouting)', id: 'p2', opaque: true },
      { type: 'dialogue', text: 'It was you!', id: 'd2', opaque: true },
      { type: 'description', text: 'Silence.', id: 'a2' },
    ]);
    expect(s1.opaque).toBe(true);
    expect(s1.characters).toEqual(['BOB', 'ALICE']);
    expect(s1.lineCount).toBe(5);
    expect(s2.opaque).toBeUndefined();
    // antes da 1ª cena: ignorado, como qualquer parágrafo pré-cena
    expect(res.characters).toEqual(['BOB', 'ALICE']);
    expect(res.fullText).not.toContain('GHOST');
    expect(res.fullText).toBe(
      [
        'INT. KITCHEN - DAY',
        'They talk over each other.',
        '',
        'BOB',
        'It was you.',
        '',
        'ALICE (O.S.)',
        '(shouting)',
        'It was you!',
        'Silence.',
        '',
        'EXT. GARDEN - DAY',
        'Nobody.',
      ].join('\n'),
    );
  });
});

describe('parseFdx: marcadores de produção (fase 1 do "Send to Final Draft")', () => {
  it('o arquivo do FD 13 sai sem revisão, sem páginas travadas e com ids', () => {
    expect(parseFdx(fixture('lighthouse-fd13.fdx')).flags).toEqual({ revisionMode: false, lockedPages: false, hasIds: true });
  });

  it('revisão ligada, páginas travadas e arquivo sem ids (também sem <FinalDraft>)', () => {
    const xml =
      '<FinalDraft><Content><Paragraph Type="Scene Heading"><Text>INT. A - DAY</Text></Paragraph></Content>' +
      '<LockedPages><LockedPage Number="1"/></LockedPages><Revisions RevisionMode="Yes"/></FinalDraft>';
    expect(parseFdx(xml).flags).toEqual({ revisionMode: true, lockedPages: true, hasIds: false });
    expect(parseFdx('<Other/>').flags).toEqual({ revisionMode: false, lockedPages: false, hasIds: true });
  });
});
