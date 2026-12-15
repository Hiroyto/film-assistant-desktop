// O board de um link com a cara do Sandbox: o SandboxBoard do app, montado só
// com o que lê. Tudo aqui é local à tela: abrir um card, mover, trocar de vista
// não gravam nada. `craco test`.
/* eslint-disable testing-library/no-node-access, testing-library/no-container -- o board é lido pelos seus data-attributes, como no teste dele */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SharedSandbox, sandboxStage } from './SharedSandbox';
import type { SharedSandbox as SharedSandboxData } from '../../lib/shareLinks';
import type { SandboxFragment } from '../../lib/freeformApi';

// jsdom has no PointerEvent; the board reads clientX and button from it.
if (!(window as any).PointerEvent) {
  (window as any).PointerEvent = class extends MouseEvent { pointerId = 1; };
}

const frag = (over: Partial<SandboxFragment> & { id: string; text: string }): SandboxFragment => ({
  kind: 'idea', author: 'extractor', source: '', label: '', about: '', open: true, dumpId: '', attachedTo: null, clusterId: null, createdAt: '2026-11-01T00:00:00Z', ...over,
});
const SANDBOX: SharedSandboxData = {
  entities: [
    { id: 'e1', type: 'event', state: 'parked', working_title: 'Empty crate', summary: 'Voss finds nothing.', int_ext: 'INT' },
    { id: 'e2', type: 'event', state: 'parked', working_title: 'The pier', summary: 'Nina watches.' },
    { id: 'e3', type: 'event', state: 'parked', working_title: 'The chase' },
    { id: 's1', type: 'sequence', state: 'parked', working_title: 'Act II', summary: 'The net closes.' },
    { id: 'c1', type: 'character', state: 'parked', working_name: 'Voss', description: 'A tired detective.' },
    { id: 'c2', type: 'character', state: 'parked', working_name: 'Nina' },
    { id: 'l1', type: 'location', state: 'parked', working_name: 'Harbor warehouse' },
  ],
  edges: {
    precedes: [{ from: 'e1', to: 'e2' }, { from: 'e2', to: 'e3' }],
    contains: [{ from: 's1', to: 'e2' }, { from: 's1', to: 'e3' }],
    involves: [{ from: 'e1', to: 'c1' }, { from: 'e2', to: 'c2' }],
    occurs_in: [{ from: 'e1', to: 'l1' }],
    structural: [{ from: 'c1', to: 'c2', predicate: 'works_with' }],
  },
  fragments: [
    frag({ id: 'f1', text: 'The chalk marks are wiped.', clusterId: 'h1' }),
    frag({ id: 'f2', text: 'Someone walks the loop behind him.', clusterId: 'h1', createdAt: '2026-11-02T00:00:00Z' }),
    frag({ id: 'f3', text: 'A quiet two-hander.', kind: 'story' }),
    frag({ id: 'f4', text: 'Has not spoken aloud in a year.', kind: 'note', attachedTo: 'c1' }),
    frag({ id: 'f5', text: 'A loose thought.' }),
  ],
  world: [{ id: 'w1', kind: 'rule', title: 'The tide', text: 'Twice a day.', label: '', source: '', touches: [], establishedIn: [], createdAt: '2026-11-03T00:00:00Z' }],
  positions: { e1: { x: 100, y: 120 }, c1: { x: 40, y: 400 } },
};

const item = (id: string) => document.querySelector(`[data-stage-item="${id}"]`) as HTMLElement | null;
const stage = () => document.querySelector('[data-sandbox-stage]') as HTMLElement;
const pick = (k: string) => document.querySelector(`[data-scenes-layout-pick="${k}"]`) as HTMLElement;
const pointer = (target: Element | Window, type: string, x: number, y: number) =>
  act(() => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 })); });
const click = (el: Element) => { pointer(el, 'pointerdown', 10, 10); pointer(el, 'pointerup', 11, 10); };
const views = () => Array.from(document.querySelectorAll('[data-view-switcher] [data-view]')) as HTMLElement[];
const pressed = () => views().filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.getAttribute('data-view'));
const nothingEditable = () => expect(document.querySelectorAll('input, textarea, [contenteditable], [role="menu"]').length).toBe(0);

beforeEach(() => { localStorage.clear(); });

describe('sandboxStage — os itens e as posições, como a página do Sandbox os monta', () => {
  it('cartas, beat, grupo, stickies e mundo; o local fica fora do board; sem tokens de dump', () => {
    const { items, positions } = sandboxStage(SANDBOX, SANDBOX.positions, 1400);
    expect(items.map((i) => i.id).sort()).toEqual(['e1', 'e2', 'e3', 's1', 'c1', 'c2', 'group:h1', 'f3', 'f5', 'w1'].sort());
    for (const it of items) expect(positions[it.id]).toBeDefined();
    expect(positions.e1).toEqual({ x: 100, y: 120 }); // onde o roteirista deixou
  });
  it('cada cena veste o seu beat; o beat é roxo até ter cor própria; uma carta redimensionada leva o tamanho (size#)', () => {
    const { items, lineLinks } = sandboxStage(SANDBOX, { ...SANDBOX.positions, 'size#e1': { x: 400, y: 200 } }, 1400);
    const card = (id: string) => { const it = items.find((i) => i.id === id); return it && it.kind === 'card' ? it.entity : undefined; };
    expect(card('e2')?.beat_id).toBe('s1');
    expect(card('s1')).toMatchObject({ beat_color: '#5b21b6', beat_coded: false, beat_count: 2 });
    expect(card('e1')?.card_size).toEqual({ w: 400, h: 200 });
    // A linha: o beat entra antes da primeira cena dele.
    expect(lineLinks).toEqual(expect.arrayContaining([{ from: 'e1', to: 's1' }, { from: 's1', to: 'e2' }]));
  });
});

describe('SharedSandbox', () => {
  it('desenha o board do Sandbox: as cartas onde o retrato diz, o beat, o grupo, os stickies e o mundo; nada é campo', () => {
    render(<SharedSandbox sandbox={SANDBOX} dark={false} />);
    expect(item('e1')!.style.transform).toContain('translate(100px, 120px)');
    expect(item('c1')!.style.transform).toContain('translate(40px, 400px)');
    for (const id of ['e2', 'e3', 's1', 'c2', 'group:h1', 'f3', 'f5', 'w1']) expect(item(id)).not.toBeNull();
    expect(item('l1')).toBeNull();
    expect(document.querySelectorAll('[data-stage-item^="dump:"]').length).toBe(0);
    expect(screen.getAllByText(/Empty crate/).length).toBeGreaterThan(0);
    expect(screen.getByText('The chalk marks are wiped.')).toBeInTheDocument();
    expect(screen.getByText('A loose thought.')).toBeInTheDocument();
    nothingEditable();
  });

  it('clicar num card abre o foco, com o resumo; Esc fecha; segue sem campos', () => {
    render(<SharedSandbox sandbox={SANDBOX} dark />);
    click(item('e1')!);
    expect(stage().getAttribute('data-focused')).toBe('e1');
    expect(screen.getAllByText(/Voss finds nothing\./).length).toBeGreaterThan(0);
    nothingEditable();
    // Sem o "More" do card aberto: o menu dele não teria nada a fazer aqui.
    expect(document.querySelector('[data-focus-more]')).toBeNull();
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(stage().getAttribute('data-focused')).toBeNull();
  });

  it('as vistas do Sandbox: Scenes (com Grid, Columns e Timeline), Characters, World; Board volta à casa', () => {
    render(<SharedSandbox sandbox={SANDBOX} dark={false} />);
    expect(views().map((b) => b.getAttribute('data-view'))).toEqual(['board', 'scenes', 'characters', 'world']);
    expect(pressed()).toEqual(['board']);
    fireEvent.click(views()[1]);
    expect(pressed()).toEqual(['scenes']);
    expect(pick('grid').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pick('columns'));
    expect(pick('columns').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pick('timeline'));
    expect(pick('timeline').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(views()[2]);
    expect(pressed()).toEqual(['characters']);
    expect(item('e1')!.style.opacity).toBe('0'); // só os personagens: as cenas somem
    expect(item('c1')!.style.opacity).not.toBe('0');
    fireEvent.click(views()[3]);
    expect(pressed()).toEqual(['world']);
    fireEvent.click(views()[0]);
    expect(pressed()).toEqual(['board']);
    nothingEditable();
  });

  it('arrastar move só nesta tela; com memoryKey fica guardado por link e volta na próxima visita; Reset esquece', () => {
    const { unmount } = render(<SharedSandbox sandbox={SANDBOX} dark={false} memoryKey="ff-share-sandbox:tok" />);
    const before = item('e1')!.style.transform;
    pointer(item('e1')!, 'pointerdown', 300, 300);
    pointer(item('e1')!, 'pointermove', 360, 340);
    pointer(item('e1')!, 'pointerup', 360, 340);
    expect(item('e1')!.style.transform).not.toBe(before);
    const kept = JSON.parse(localStorage.getItem('ff-share-sandbox:tok') ?? '{}');
    expect(kept.e1).toBeDefined();
    unmount();
    render(<SharedSandbox sandbox={SANDBOX} dark={false} memoryKey="ff-share-sandbox:tok" />);
    expect(item('e1')!.style.transform).toContain(`translate(${kept.e1.x}px, ${kept.e1.y}px)`);
    fireEvent.click(screen.getByRole('button', { name: 'Reset cards' }));
    expect(item('e1')!.style.transform).toContain('translate(100px, 120px)');
    expect(localStorage.getItem('ff-share-sandbox:tok')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset cards' })).toBeNull();
  });

  it('o que está guardado e não serve (lixo) é ignorado; um retrato vazio diz que não há nada no board', () => {
    localStorage.setItem('ff-share-sandbox:tok', '{"e1":{"x":"no"},"junk":1,"c1":{"x":1,"y":2}}');
    const { unmount } = render(<SharedSandbox sandbox={SANDBOX} dark={false} memoryKey="ff-share-sandbox:tok" />);
    expect(item('e1')!.style.transform).toContain('translate(100px, 120px)');
    expect(item('c1')!.style.transform).toContain('translate(1px, 2px)');
    unmount();
    render(<SharedSandbox sandbox={{ entities: [], edges: {}, fragments: [], world: [], positions: {} }} dark={false} />);
    expect(screen.getByText('Nothing on the board yet.')).toBeInTheDocument();
  });
});
