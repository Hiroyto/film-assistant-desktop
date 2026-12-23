/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// Apagar um feedback: a nota é vista saindo antes de sumir, a última também;
// a que não pôde ser apagada fica; sem animação para quem pede menos movimento.
jest.mock('framer-motion', () => ({ ...jest.requireActual('framer-motion'), useReducedMotion: jest.fn(() => false) }));

import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useReducedMotion } from 'framer-motion';
import type { ShareFeedback } from '../../lib/shareLinks';
import { FeedbackList } from './FeedbackList';

const note = (id: string): ShareFeedback => ({ id, name: 'Bia', text: `Note ${id}`, createdAt: '2026-12-21T12:00:00.000Z', mine: true });
/** Quem usa a lista: tira a nota só quando o serviço a apagou. */
function Holder({ start, fails = false }: { start: ShareFeedback[]; fails?: boolean }) {
  const [items, setItems] = useState(start);
  return <FeedbackList items={items} dark={false} names={false} empty={<p>Nothing yet.</p>} onDelete={async (id) => { if (!fails) setItems((cur) => cur.filter((f) => f.id !== id)); }} />;
}
const rows = () => screen.queryAllByTestId('feedback-item');
const texts = () => rows().map((el) => `${/Note \w/.exec(el.textContent ?? '')?.[0]}${el.hasAttribute('data-leaving') ? ' leaving' : ''}`);
const del = async (i: number) => {
  fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[i]);
  fireEvent.click(screen.getByRole('button', { name: 'Delete for good?' }));
  await act(async () => { await Promise.resolve(); }); // o serviço respondeu
};

beforeEach(() => { (useReducedMotion as jest.Mock).mockReturnValue(false); });

describe('FeedbackList — apagar', () => {
  it('a nota apagada sai no lugar dela, fora do alcance de cliques e leitores, e depois some', async () => {
    render(<Holder start={[note('a'), note('b'), note('c')]} />);
    await del(1);
    expect(texts()).toEqual(['Note a', 'Note b leaving', 'Note c']);
    expect(rows()[1]).toHaveAttribute('aria-hidden', 'true');
    expect(rows()[1]).toHaveStyle({ pointerEvents: 'none', overflow: 'hidden' });
    // As outras já podem ser apagadas.
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(2);
    await waitFor(() => expect(texts()).toEqual(['Note a', 'Note c']));
  });

  it('a última também é vista saindo, com o aviso de vazio já no lugar', async () => {
    render(<Holder start={[note('a')]} />);
    expect(screen.queryByText('Nothing yet.')).toBeNull();
    await del(0);
    expect(texts()).toEqual(['Note a leaving']);
    expect(screen.getByText('Nothing yet.')).toBeInTheDocument();
    await waitFor(() => expect(rows()).toHaveLength(0));
  });

  it('a que não pôde ser apagada fica, inteira', async () => {
    render(<Holder start={[note('a')]} fails />);
    await del(0);
    expect(texts()).toEqual(['Note a']);
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
    expect(screen.queryByText('Nothing yet.')).toBeNull();
  });

  it('com menos movimento, some na hora', async () => {
    (useReducedMotion as jest.Mock).mockReturnValue(true);
    render(<Holder start={[note('a'), note('b')]} />);
    await del(0);
    expect(texts()).toEqual(['Note b']);
  });
});
