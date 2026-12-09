// O retrato que roda nos dois lados (app e Lambda de share). Aqui: o leitor de
// HTML sem DOM (o do servidor) tem de dar o mesmo que o do app, e o arquivo
// gerado para a Lambda tem de ser este código, em dia. `craco test`.
import fs from 'fs';
import ts from 'typescript';
import { blocksFromScreenplayHtml } from './screenplayExport';
import { blocksFromHtmlText, buildShareSnapshot, buildSharedSandbox, buildSharedScript, isEmptySnapshot, type ShareGraph } from './shareSnapshot';
import type { ProjectEntity } from './freeformApi';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const lambdaBuild = require('../../scripts/build-share-lambda') as { generate: () => string; OUT: string };

const ent = (id: string, type: ProjectEntity['type'], over: Partial<ProjectEntity> = {}): ProjectEntity => ({ id, type, ...over });
const p = (type: string, text: string): string => `<p data-line-type="${type}">${text}</p>`;

/** Uma história com tudo que o retrato trata: solta + sequências, relação,
 *  cores, sub-eventos, stickies e mundo (o Sandbox), e o que tem de ficar de fora. */
function story(): ShareGraph {
  const pair = (from: string, to: string) => ({ from, to });
  return {
    entities: [
      ent('e1', 'event', { working_title: 'Empty crate', summary: 'Voss finds nothing.', int_ext: 'INT', sub_events: [{ slugline: 'The crowbar', description: 'Nail by nail.' }], evidence_quote: 'PRIVATE' }),
      ent('e2', 'event', { working_title: 'The courier', card_color: '#4d7c0f' }),
      ent('e3', 'event', { working_title: 'The pier', description: 'Nina watches.' }),
      ent('e4', 'event', { working_title: 'The chase' }),
      ent('e5', 'event', { working_title: 'Low tide' }),
      ent('gone', 'event', { working_title: 'Deleted', deleted_at: '2026-11-01T00:00:00Z' }),
      ent('parked', 'event', { working_title: 'Parked', state: 'parked' }),
      ent('staged', 'event', { working_title: 'Staged', staged: '1' }),
      ent('back', 'event', { working_title: 'Backstory', narrative_status: 'backstory' }),
      ent('s1', 'sequence', { working_title: 'Act II', summary: 'The net closes.' }),
      ent('s2', 'sequence', { working_title: 'Act III', color: '#b45309' }),
      ent('s3', 'sequence', { working_title: 'Epilogue' }),
      ent('c1', 'character', { working_name: 'Voss', description: 'A tired detective.' }),
      ent('c2', 'character', { working_name: 'Nina' }),
      ent('c3', 'character', { working_name: 'Marrow' }),
      ent('r1', 'relationship', { character_a: 'Voss', character_b: 'Nina', kind: 'works_with' }),
      ent('l1', 'location', { working_name: 'Harbor warehouse' }),
    ],
    edges: {
      precedes: [pair('e1', 'e2'), pair('e3', 'e4')],
      contains: [pair('s1', 'e3'), pair('s1', 'e4'), pair('s2', 'e5')],
      sequence_precedes: [pair('s1', 's2'), pair('s2', 's3')],
      cross_precedes: [pair('e2', 's1')],
      involves: [pair('e1', 'c1'), pair('e3', 'c2'), pair('e4', 'c2'), pair('e4', 'c1'), pair('e5', 'c3')],
      occurs_in: [pair('e1', 'l1')],
      structural: [{ from: 'c1', to: 'c2', predicate: 'works_with', evidence_quote: 'PRIVATE_EDGE' }],
    },
    // O Sandbox: stickies (um fechado, um do Peer, um pendurado numa carta apagada) e uma entrada de mundo.
    fragments: [
      { id: 'f1', kind: 'idea', author: 'extractor', text: 'The chalk marks are wiped.', source: 'DUMP_SENTENCE', label: '', about: '', open: true, dumpId: 'd1', attachedTo: null, clusterId: 'h1', createdAt: '2026-11-01T00:00:00Z' },
      { id: 'f2', kind: 'note', author: 'writer', text: 'On Voss.', source: '', label: 'mood', about: 'Voss', open: true, dumpId: 'd1', attachedTo: 'c1', clusterId: null, createdAt: '2026-11-02T00:00:00Z', color: 'pink' },
      { id: 'f3', kind: 'idea', author: 'extractor', text: 'RESOLVED_STICKY', source: '', label: '', about: '', open: false, dumpId: 'd1', attachedTo: null, clusterId: null, createdAt: '2026-11-03T00:00:00Z' },
      { id: 'q1', kind: 'question', author: 'peer', text: 'PEER_QUESTION', source: '', label: '', about: '', open: true, dumpId: '', attachedTo: 'e1', clusterId: null, createdAt: '2026-11-04T00:00:00Z' },
      { id: 'f4', kind: 'dialogue', author: 'writer', text: 'Empty.', source: '', label: '', about: '', open: true, dumpId: 'd1', attachedTo: 'gone', clusterId: null, createdAt: '2026-11-05T00:00:00Z', speaker: 'c1' },
    ],
    world: [{ id: 'w1', kind: 'rule', title: 'The tide', text: 'Twice a day.', label: '', source: 'BADGE_SUMMARY', quote: 'PRIVATE_QUOTE', touches: [{ id: 'e1', type: 'event', role: 'setting' }, { id: 'gone', type: 'event', role: 'setting' }], establishedIn: ['e1', 'gone'], createdAt: '2026-11-06T00:00:00Z' }],
    labelSet: { dimension: 'Label', labels: [{ id: 'lab_1', name: 'Red', color: '#be123c' }] },
    paintSet: 'main',
  };
}
const TEXTS = [
  { eventId: 'e4', html: p('scene', 'EXT. MARKET - NIGHT') + p('description', 'Nina runs.') },
  { eventId: 'e1', html: p('scene', 'INT. WAREHOUSE - NIGHT') + p('character', 'VOSS') + p('dialogue', 'It&#39;s <em>empty</em>.') },
  { eventId: '__scratch__', html: p('description', 'Loose pages.') },
];

describe('blocksFromHtmlText — o leitor de HTML do servidor', () => {
  const same = (html: string) => expect(blocksFromHtmlText(html)).toEqual(blocksFromScreenplayHtml(html));

  it('dá o mesmo que o leitor do app (pelo DOM) para o que o editor grava', () => {
    same(p('scene', 'INT. WAREHOUSE - NIGHT') + p('character', 'VOSS') + p('parenthetical', '(quiet)') + p('dialogue', 'Empty.') + p('transition', 'CUT TO:'));
    // Entidades, nomeadas e numéricas, e o espaço duro no meio do texto.
    same(p('description', 'Salt &amp; pepper &lt;here&gt; &quot;now&quot; it&#39;s &#x27;fine&#x27; a&nbsp;b &eacute;'));
    // Texto importado: acentos e pontuação tipográfica por nome (maiúscula e minúscula são entidades diferentes).
    same(p('dialogue', '&Ccedil;a va&hellip; &ldquo;A&ccedil;&atilde;o&rdquo; &mdash; n&atilde;o &Eacute; &eacute; &copy; &euro;5'));
    // Marcação dentro da linha, quebras, parágrafos vazios e só de espaço.
    same(p('dialogue', 'It is <strong>very</strong> <em>empty</em>.<br>Truly.') + p('description', '') + p('description', '   ') + p('description', '&nbsp;'));
    // Sem tipo, com outros atributos, aspas simples, maiúsculas, várias linhas.
    same('<p>No type here</p><p class="x" data-line-type=\'scene\' style="margin:0">EXT. PIER - DAY</p><P DATA-LINE-TYPE="dialogue">Shouting</P>\n<p data-line-type="description">Two\nlines</p>');
    same('');
    same('<div>not a paragraph</div>');
  });

  it('uma entidade fora da tabela fica como veio, em vez de sumir', () => {
    expect(blocksFromHtmlText(p('description', 'a &zwnj; b &notanentity; c'))).toEqual([{ type: 'description', text: 'a &zwnj; b &notanentity; c' }]);
  });

  it('é o leitor padrão do retrato: o roteiro sai tipado sem DOM', () => {
    const script = buildSharedScript(story(), TEXTS);
    expect(script.scenes.map((s) => [s.id, s.number, s.sequence])).toEqual([['e1', 1, undefined], ['e4', 4, 'Act II'], ['__scratch__', undefined, undefined]]);
    expect(script.scenes[0].blocks[2]).toEqual({ type: 'dialogue', text: "It's empty." });
  });
});

/** Os layouts salvos do dono: os do corkboard pelo id, os do Sandbox com `sandbox#`. */
const SAVED = {
  e2: { x: 980.4, y: 150 }, c3: { x: 60, y: 420 },
  'sandbox#e1': { x: 10.6, y: 20 }, 'sandbox#size#e1': { x: 400, y: 200 }, 'sandbox#order#e2': { x: 0, y: 0 },
  'sandbox#webgen': { x: 1, y: 0 }, 'sandbox#web#1#c1': { x: 5, y: 6 }, 'sandbox#focusrel#e1#c1': { x: 40, y: 50 },
  'sandbox#group:h1': { x: 700, y: 80 }, 'sandbox#w1': { x: 900, y: 90 },
  'sandbox#gone': { x: 1, y: 1 }, 'sandbox#weave': { x: 24, y: 0 }, 'sandbox#dump:d1': { x: 3, y: 3 },
};

describe('buildSharedSandbox — o board do Sandbox no retrato', () => {
  const sb = buildSharedSandbox(story(), { stored: SAVED, boardWidth: 1400 });

  it('leva as cartas vivas e aceitas (cena, beat, personagem, local), todas lidas como parked, só com os campos que o board desenha', () => {
    expect(sb.entities.map((e) => e.id).sort()).toEqual(['back', 'c1', 'c2', 'c3', 'e1', 'e2', 'e3', 'e4', 'e5', 'l1', 'parked', 's1', 's2', 's3'].sort());
    for (const e of sb.entities) expect(e.state).toBe('parked');
    const e1 = sb.entities.find((e) => e.id === 'e1')!;
    expect(e1).toEqual({ id: 'e1', type: 'event', state: 'parked', working_title: 'Empty crate', summary: 'Voss finds nothing.', int_ext: 'INT', sub_events: [{ slugline: 'The crowbar', description: 'Nail by nail.' }] });
    expect(JSON.stringify(sb.entities)).not.toMatch(/PRIVATE|Deleted|Staged|relationship|r1/);
  });

  it('stickies: os abertos do roteirista, sem a frase do braindump; o do Peer e o fechado ficam; pendurado em carta apagada vira solto', () => {
    expect(sb.fragments.map((f) => f.id)).toEqual(['f1', 'f2', 'f4']);
    const f1 = sb.fragments[0];
    expect(f1).toMatchObject({ kind: 'idea', text: 'The chalk marks are wiped.', source: '', dumpId: '', clusterId: 'h1', open: true });
    expect(sb.fragments[1]).toMatchObject({ attachedTo: 'c1', label: 'mood', color: 'pink', author: 'writer' });
    expect(sb.fragments[2]).toMatchObject({ attachedTo: null, speaker: 'c1' });
  });

  it('mundo: a entrada, sem o resumo do badge nem a citação; toca só o que está no retrato', () => {
    expect(sb.world).toEqual([{ id: 'w1', kind: 'rule', title: 'The tide', text: 'Twice a day.', label: '', source: '', touches: [{ id: 'e1', type: 'event', role: 'setting' }], establishedIn: ['e1'], createdAt: '2026-11-06T00:00:00Z' }]);
  });

  it('arestas só entre quem está no retrato, e sem citações; conjuntos de cor passam', () => {
    expect(sb.edges.precedes).toEqual([{ from: 'e1', to: 'e2' }, { from: 'e3', to: 'e4' }]);
    expect(sb.edges.occurs_in).toEqual([{ from: 'e1', to: 'l1' }]);
    expect(sb.edges.structural).toEqual([{ from: 'c1', to: 'c2', predicate: 'works_with' }]);
    expect(sb.labelSet).toEqual({ dimension: 'Label', labels: [{ id: 'lab_1', name: 'Red', color: '#be123c' }] });
    expect(sb.paintSet).toBe('main');
  });

  it('posições: só as chaves `sandbox#` de quem está no retrato (e a geração do web), sem o prefixo e arredondadas', () => {
    expect(sb.positions).toEqual({
      e1: { x: 11, y: 20 }, 'size#e1': { x: 400, y: 200 }, 'order#e2': { x: 0, y: 0 },
      webgen: { x: 1, y: 0 }, 'web#1#c1': { x: 5, y: 6 }, 'focusrel#e1#c1': { x: 40, y: 50 }, 'group:h1': { x: 700, y: 80 }, w1: { x: 900, y: 90 },
    });
  });

  it('sem layouts, sem posições; um board só de personagens e stickies não é vazio', () => {
    expect(buildSharedSandbox(story()).positions).toEqual({});
    const g: ShareGraph = { entities: [ent('c1', 'character', { working_name: 'Voss' })], edges: {} };
    expect(isEmptySnapshot(buildShareSnapshot('board', g))).toBe(false);
    expect(isEmptySnapshot(buildShareSnapshot('board', { entities: [ent('l1', 'location', { working_name: 'Pier' })], edges: {} }))).toBe(true);
    expect(isEmptySnapshot(buildShareSnapshot('board', { entities: [], edges: {} }))).toBe(true);
  });
});

describe('backend/share-links/snapshot.mjs — o retrato da Lambda', () => {
  const generated = lambdaBuild.generate();

  it('está em dia com o código do app (mudou o retrato, a ordem ou o layout? rode `npm run share:lambda` e publique a Lambda)', () => {
    expect(fs.readFileSync(lambdaBuild.OUT, 'utf8').replace(/\r\n/g, '\n')).toBe(generated);
  });

  it('dá, byte a byte, o mesmo retrato que o app: mesma ordem, mesmo layout, mesmo filtro', () => {
    // O arquivo gerado é um módulo ES; aqui ele roda como CommonJS para o jest.
    const cjs = ts.transpileModule(generated, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
    const mod: { exports: Record<string, (...args: unknown[]) => unknown> } = { exports: {} };
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', cjs)(mod, mod.exports);

    const layout = { stored: SAVED, boardWidth: 1400 };
    for (const scope of ['board', 'both', 'script'] as const) {
      const fromApp = buildShareSnapshot(scope, story(), TEXTS, scope === 'script' ? undefined : layout);
      const fromLambda = mod.exports.buildShareSnapshot(scope, story(), TEXTS, scope === 'script' ? undefined : layout);
      expect(JSON.stringify(fromLambda)).toBe(JSON.stringify(fromApp));
    }
    const both = JSON.stringify(mod.exports.buildShareSnapshot('both', story(), TEXTS, layout));
    expect(both).not.toMatch(/PRIVATE|Deleted|Staged|DUMP_SENTENCE|PEER_QUESTION|RESOLVED_STICKY|BADGE_SUMMARY/);
    expect(both).toContain('"x":980,"y":150'); // o card movido está onde o dono o deixou
    // O Sandbox vai junto, com a carta onde o roteirista a deixou lá.
    expect(both).toContain('"sandbox":');
    expect(both).toContain('"e1":{"x":11,"y":20}');
  });
});
