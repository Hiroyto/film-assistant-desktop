/* eslint-disable import/first -- jest.mock precisa vir antes dos imports */
// Trava de edição do roteiro durante o cowork: read-only por padrão com o
// aviso; destravar pede confirmação (risco de conflito) e vale só para a
// sessão e a story. `craco test`.
// O destravar mora no motor (sessionStorage + emit); o mock faz o mesmo: grava,
// e avisa os assinantes com um snapshot novo, como o emit real.
jest.mock('../../lib/fdxSync', () => {
  const listeners = new Set<() => void>();
  const key = (sid: string): string => `ff-fdx-edit-unlock-${sid}`;
  return {
    fdxCoworkFileFor: jest.fn(),
    fdxScriptOrderFor: jest.fn(),
    getFdxSyncSnapshot: jest.fn(() => ({})),
    // função comum, não jest.fn: o resetMocks do CRA zeraria a implementação.
    subscribeFdxSync: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    fdxEditUnlocked: (sid?: string) => !!sid && globalThis.sessionStorage.getItem(key(sid)) === '1',
    setFdxEditUnlocked: (sid: string | undefined, on: boolean) => {
      if (!sid) return;
      if (on) globalThis.sessionStorage.setItem(key(sid), "1"); else globalThis.sessionStorage.removeItem(key(sid));
      listeners.forEach((fn) => fn());
    },
  };
});

import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { fdxCoworkFileFor, fdxScriptOrderFor, getFdxSyncSnapshot } from '../../lib/fdxSync';
import { FdxCoworkLockBar, useFdxCoworkLock } from './FdxCoworkLockBar';

function Harness({ storyId }: { storyId: string }): JSX.Element {
  const lock = useFdxCoworkLock(storyId);
  return (
    <div>
      <span data-testid="ro">{String(lock.readOnly)}</span>
      <FdxCoworkLockBar lock={lock} theme="dark" />
    </div>
  );
}

beforeEach(() => {
  sessionStorage.clear();
  (getFdxSyncSnapshot as jest.Mock).mockImplementation(() => ({}));
  (fdxCoworkFileFor as jest.Mock).mockReturnValue('pilot.fdx');
  (fdxScriptOrderFor as jest.Mock).mockReturnValue(['e1']);
});

describe('useFdxCoworkLock + FdxCoworkLockBar', () => {
  it('sem cowork: nada travado, nenhuma barra', () => {
    (fdxCoworkFileFor as jest.Mock).mockReturnValue(null);
    render(<Harness storyId="s1" />);
    expect(screen.getByTestId('ro').textContent).toBe('false');
    expect(screen.queryByTestId('cowork-lock-bar')).toBeNull();
  });

  it('cowork ligado: read-only com o arquivo na barra; destravar pede confirmação com o aviso de conflito; voltar a travar', () => {
    render(<Harness storyId="s1" />);
    expect(screen.getByTestId('ro').textContent).toBe('true');
    expect(screen.getByTestId('cowork-lock-bar')).toHaveTextContent('Read-only');
    expect(screen.getByTestId('cowork-lock-bar')).toHaveTextContent('pilot.fdx');

    fireEvent.click(screen.getByText('Enable editing…'));
    expect(screen.getByRole('dialog')).toHaveTextContent(/conflict/i);
    expect(screen.getByRole('dialog')).toHaveTextContent(/follow the board again/);
    fireEvent.click(screen.getByText('Keep read-only'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('ro').textContent).toBe('true');

    fireEvent.click(screen.getByText('Enable editing…'));
    fireEvent.click(screen.getByText('Enable editing anyway'));
    expect(screen.getByTestId('ro').textContent).toBe('false');
    expect(screen.getByTestId('cowork-lock-bar')).toHaveTextContent(/overwrite each other/);
    expect(screen.getByTestId('cowork-lock-bar')).toHaveTextContent(/card order shapes this screenplay again/);
    expect(sessionStorage.getItem('ff-fdx-edit-unlock-s1')).toBe('1');

    fireEvent.click(screen.getByText('Back to read-only'));
    expect(screen.getByTestId('ro').textContent).toBe('true');
    expect(sessionStorage.getItem('ff-fdx-edit-unlock-s1')).toBeNull();
  });

  it('cowork com um .fountain: a barra e o aviso nomeiam o arquivo, não o Final Draft', () => {
    (fdxCoworkFileFor as jest.Mock).mockReturnValue('tide.fountain');
    render(<Harness storyId="s1" />);
    const bar = screen.getByTestId('cowork-lock-bar');
    expect(bar).toHaveTextContent('Read-only. This screenplay follows tide.fountain: its text, scenes and scene order. Rearranging cards on the board doesn’t change it.');
    fireEvent.click(screen.getByText('Enable editing…'));
    expect(screen.getByRole('dialog')).toHaveTextContent('being written in tide.fountain and synced to the board after every save');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Final Draft');
  });

  it('cowork com um .fdx: os textos do Final Draft ficam', () => {
    render(<Harness storyId="s1" />);
    expect(screen.getByTestId('cowork-lock-bar')).toHaveTextContent('follows pilot.fdx in Final Draft: its text, scenes and scene order.');
  });

  it('antes do primeiro sync pousar (mapa vazio): a barra não promete a ordem do arquivo', () => {
    (fdxScriptOrderFor as jest.Mock).mockReturnValue(null);
    render(<Harness storyId="s1" />);
    expect(screen.getByTestId('cowork-lock-bar')).toHaveTextContent('will follow the file once the first sync lands');
    expect(screen.getByTestId('cowork-lock-bar')).not.toHaveTextContent('Rearranging cards');
  });

  it('duas telas com a trava (editor e Focus > Draft) destravam juntas', () => {
    render(<><Harness storyId="s1" /><Harness storyId="s1" /></>);
    fireEvent.click(screen.getAllByText('Enable editing…')[0]);
    fireEvent.click(screen.getByText('Enable editing anyway'));
    expect(screen.getAllByTestId('ro').map((n) => n.textContent)).toEqual(['false', 'false']);
  });

  it('a escolha é por story e por sessão', () => {
    sessionStorage.setItem('ff-fdx-edit-unlock-s1', '1');
    const { rerender } = render(<Harness storyId="s1" />);
    expect(screen.getByTestId('ro').textContent).toBe('false');
    rerender(<Harness storyId="s2" />);
    expect(screen.getByTestId('ro').textContent).toBe('true');
  });
});
