// A carta de um link aberta num celular: a folha de baixo (2026-12-15).
// `craco test`.
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { SharedCardSheet, cardDetails, sceneOrder } from './SharedCardSheet';
import { sandboxStage } from './SharedSandbox';
import type { SharedSandbox as SharedSandboxData } from '../../lib/shareLinks';
import type { SandboxFragment } from '../../lib/freeformApi';

const frag = (over: Partial<SandboxFragment> & { id: string; text: string }): SandboxFragment => ({
  kind: 'note', author: 'writer', source: '', label: '', about: '', open: true, dumpId: '', attachedTo: null, clusterId: null, createdAt: '2026-12-01T00:00:00Z', ...over,
});
const SB: SharedSandboxData = {
  entities: [
    { id: 'e1', type: 'event', state: 'parked', working_title: 'Empty crate', summary: 'Voss finds nothing.', int_ext: 'INT' },
    { id: 'e2', type: 'event', state: 'parked', working_title: 'The pier', summary: 'Nina watches.', int_ext: 'EXT.' },
    { id: 'e3', type: 'event', state: 'parked', working_title: 'The chase' },
    { id: 'e4', type: 'event', state: 'parked', working_title: 'A loose scene' },
    { id: 's1', type: 'sequence', state: 'parked', working_title: 'Act II', summary: 'The net closes.' },
    { id: 'c1', type: 'character', state: 'parked', working_name: 'Voss', description: 'A tired detective.' },
    { id: 'c2', type: 'character', state: 'parked', working_name: 'Nina' },
    { id: 'c3', type: 'character', state: 'parked', working_name: 'Pell' },
    { id: 'l1', type: 'location', state: 'parked', working_name: 'Harbor warehouse' },
  ],
  edges: {
    precedes: [{ from: 'e1', to: 'e2' }, { from: 'e2', to: 'e3' }],
    contains: [{ from: 's1', to: 'e2' }, { from: 's1', to: 'e3' }],
    involves: [{ from: 'e1', to: 'c1' }, { from: 'e3', to: 'c1' }, { from: 'e2', to: 'c2' }],
    occurs_in: [{ from: 'e1', to: 'l1' }],
    structural: [{ from: 'c1', to: 'c2', predicate: 'works_with' }, { from: 'c3', to: 'c1', predicate: 'fears' }],
  },
  fragments: [frag({ id: 'f1', text: 'Keep the crate open on screen.', attachedTo: 'e1' })],
  world: [{ id: 'w1', kind: 'rule', title: 'The tide', text: 'Twice a day.', label: '', source: '', touches: [], establishedIn: [], createdAt: '2026-12-03T00:00:00Z' }],
  positions: {},
};
const items = sandboxStage(SB, {}, 1400).items;

describe('sceneOrder', () => {
  it('as cenas pela corrente do PRECEDES, as soltas depois', () => {
    expect(sceneOrder(items, SB.edges.precedes ?? [])).toEqual(['e1', 'e2', 'e3', 'e4']);
  });
  it('um anel (sem cabeça) entra inteiro, uma vez', () => {
    const ring = [{ from: 'e1', to: 'e2' }, { from: 'e2', to: 'e1' }];
    expect(sceneOrder(items, ring).sort()).toEqual(['e1', 'e2', 'e3', 'e4']);
  });
});

describe('cardDetails', () => {
  it('uma cena: INT., o resumo, a sequência, o elenco, o local, os stickies e as vizinhas', () => {
    const d = cardDetails(SB, items, 'e1')!;
    expect(d).toMatchObject({ kind: 'Scene', tag: 'INT.', title: 'Empty crate', body: 'Voss finds nothing.', prev: undefined, next: 'e2' });
    expect(d.sections.map((s) => s.label)).toEqual(['Cast', 'Location', 'Stickies']);
    expect(d.sections[0].lines).toEqual([{ text: 'Voss', id: 'c1' }]);
    expect(d.sections[1].lines).toEqual([{ text: 'Harbor warehouse' }]); // o local não está no board: sem link
    expect(d.sections[2].lines).toEqual([{ text: 'Keep the crate open on screen.' }]);
    const pier = cardDetails(SB, items, 'e2')!;
    expect(pier.tag).toBe('EXT.'); // o ponto não dobra
    expect(pier.sections[0]).toEqual({ label: 'Sequence', lines: [{ text: 'Act II', id: 's1' }] });
    expect(pier).toMatchObject({ prev: 'e1', next: 'e3' });
  });

  it('uma sequência lista as cenas dela, em ordem: as mesmas que a carta dela conta no board', () => {
    const d = cardDetails(SB, items, 's1')!;
    expect(d).toMatchObject({ kind: 'Sequence', title: 'Act II', body: 'The net closes.' });
    // A linha do board (beatLine) põe a cena solta no fim, sob o último beat.
    expect(d.sections).toEqual([{ label: 'Scenes', lines: [{ text: 'The pier', id: 'e2' }, { text: 'The chase', id: 'e3' }, { text: 'A loose scene', id: 'e4' }] }]);
    const card = items.find((i) => i.id === 's1');
    expect(card && card.kind === 'card' ? (card.entity as { beat_count?: number }).beat_count : -1).toBe(d.sections[0].lines.length);
  });

  it('um personagem: as cenas em que está, em ordem, e os laços lidos do lado certo', () => {
    const voss = cardDetails(SB, items, 'c1')!;
    expect(voss).toMatchObject({ kind: 'Character', title: 'Voss', body: 'A tired detective.' });
    expect(voss.sections[0]).toEqual({ label: 'Scenes', lines: [{ text: 'Empty crate', id: 'e1' }, { text: 'The chase', id: 'e3' }] });
    // Voss trabalha com Nina (voz dele); Pell teme Voss: dito inteiro, não "fears · Pell".
    expect(voss.sections[1].label).toBe('Ties');
    expect(voss.sections[1].lines.map((l) => l.text).sort()).toEqual(['Pell fears Voss', 'works with · Nina']);
  });

  it('um item do mundo; e o que não abre (um sticky solto, um id que não existe) dá null', () => {
    expect(cardDetails(SB, items, 'w1')).toMatchObject({ kind: 'World · Rule', title: 'The tide', body: 'Twice a day.' });
    expect(cardDetails(SB, items, 'nope')).toBeNull();
  });
});

describe('SharedCardSheet', () => {
  it('mostra a carta; próxima e anterior pedem a vizinha; o elenco abre o personagem; × e Esc fecham', () => {
    const onOpen = jest.fn();
    const onClose = jest.fn();
    render(<SharedCardSheet sandbox={SB} items={items} id="e1" dark={false} onClose={onClose} onOpen={onOpen} />);
    expect(screen.getByRole('dialog', { name: 'Empty crate' })).toBeInTheDocument();
    expect(screen.getByText('Keep the crate open on screen.')).toBeInTheDocument();
    expect(screen.getByTestId('shared-sheet-prev')).toBeDisabled();
    fireEvent.click(screen.getByTestId('shared-sheet-next'));
    expect(onOpen).toHaveBeenLastCalledWith('e2');
    fireEvent.click(screen.getByRole('button', { name: 'Voss' }));
    expect(onOpen).toHaveBeenLastCalledWith('c1');
    fireEvent.click(screen.getByTestId('shared-sheet-close'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
  });

  it('a folha de um personagem não tem anterior/próxima', () => {
    render(<SharedCardSheet sandbox={SB} items={items} id="c1" dark onClose={() => {}} onOpen={() => {}} />);
    expect(screen.queryByTestId('shared-sheet-next')).toBeNull();
    expect(screen.getByText('Pell fears Voss')).toBeInTheDocument();
  });
});
