// FdxCoworkLockBar — trava do roteiro enquanto um arquivo (.fdx ou .fountain)
// cowork a story. Com a trava ligada o ARQUIVO é o roteiro: (1) o editor fica
// READ-ONLY — dois escritores de save-scene-text (o arquivo, via motor, e o
// editor daqui) sobrescreveriam um ao outro, o último save vence; (2) o roteiro
// do app segue a ordem e as cenas do arquivo, não a ordem dos cards no board —
// o board fica livre para rearranjar sem mexer no roteiro. Destravar
// ("Enable editing…", com o aviso do risco) solta as duas coisas juntas. A
// escolha vale para esta sessão do app (sessionStorage, em lib/fdxSync): ao
// reabrir, volta a travado — o padrão seguro.
import React, { useCallback, useMemo, useState } from 'react';
import { fdxCoworkFileFor, fdxEditUnlocked, fdxScriptOrderFor, setFdxEditUnlocked } from '../../lib/fdxSync';
import { isFountainFile } from '../../lib/fountainCowork';
import { useFdxSync } from './useFdxSync';

export interface FdxCoworkLock {
  /** Nome do .fdx que cowork a story, ou null (sem cowork: nada a travar). */
  coworkFile: string | null;
  /** Travado: cowork ligado e edição não destravada. */
  readOnly: boolean;
  unlocked: boolean;
  /** Travado E o mapa do arquivo já tem cenas: o roteiro segue o arquivo. Antes
   *  do primeiro sync pousar, o roteiro ainda mostra a ordem do board. */
  followingFile?: boolean;
  unlock: () => void;
  relock: () => void;
}

/** O estado da trava para uma story: cowork ligado? destravado nesta sessão? */
export function useFdxCoworkLock(storyId: string | undefined): FdxCoworkLock {
  const snap = useFdxSync();
  // `snap` entra só para recomputar a cada emit do motor (bind/open/stop/
  // resume, e o destravar, que também emite); a fonte é o motor, se vinculado
  // à story, senão o store persistido; o destravar vem do sessionStorage.
  const coworkFile = useMemo(() => (storyId && snap ? fdxCoworkFileFor(storyId) : null), [storyId, snap]);
  const unlocked = useMemo(() => (snap ? fdxEditUnlocked(storyId) : false), [storyId, snap]);
  const followingFile = useMemo(
    () => !!storyId && !!coworkFile && !unlocked && fdxScriptOrderFor(storyId) !== null,
    [storyId, coworkFile, unlocked, snap], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const unlock = useCallback(() => setFdxEditUnlocked(storyId, true), [storyId]);
  const relock = useCallback(() => setFdxEditUnlocked(storyId, false), [storyId]);
  return { coworkFile, readOnly: !!coworkFile && !unlocked, unlocked, followingFile, unlock, relock };
}

const FONT = 'system-ui, sans-serif';

/** A faixa acima do roteiro (travado: aviso + "Enable editing…"; destravado:
 *  alerta + "Back to read-only") e o diálogo de confirmação do destravar. */
export function FdxCoworkLockBar({ lock, theme }: { lock: FdxCoworkLock; theme: 'dark' | 'light' }): JSX.Element | null {
  const [confirming, setConfirming] = useState(false);
  if (!lock.coworkFile) return null;
  // Um .fountain não é "do Final Draft": o texto nomeia só o arquivo.
  const fountain = isFountainFile(lock.coworkFile);
  const dark = theme === 'dark';
  const bar: React.CSSProperties = {
    flexShrink: 0, display: 'flex', alignItems: 'center', gap: 12, padding: '7px 18px', fontSize: 12.5, fontFamily: FONT,
    borderBottom: `1px solid ${dark ? '#232328' : '#e8e0d2'}`, lineHeight: 1.4,
  };
  const btn: React.CSSProperties = {
    border: `1px solid ${dark ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.18)'}`, background: 'transparent', color: 'inherit',
    borderRadius: 7, padding: '4px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap',
  };
  return (
    <>
      {lock.readOnly ? (
        <div
          role="status"
          data-testid="cowork-lock-bar"
          style={{ ...bar, background: dark ? 'rgba(93,212,200,0.08)' : 'rgba(15,127,159,0.08)', color: dark ? '#c9c9d1' : '#2c2c28' }}
        >
          <span>
            {lock.followingFile === false ? (
              <>
                Read-only. This screenplay is coworking with <strong>{lock.coworkFile}</strong>{fountain ? '' : ' in Final Draft'}.
                Its scenes and order will follow the file once the first sync lands.
              </>
            ) : (
              <>
                Read-only. This screenplay follows <strong>{lock.coworkFile}</strong>{fountain ? '' : ' in Final Draft'}: its text, scenes and scene order.
                Rearranging cards on the board doesn&rsquo;t change it.
              </>
            )}
          </span>
          <button type="button" style={{ ...btn, marginLeft: 'auto' }} onClick={() => setConfirming(true)}>Enable editing…</button>
        </div>
      ) : (
        <div
          role="status"
          data-testid="cowork-lock-bar"
          style={{ ...bar, background: dark ? 'rgba(234,179,8,0.1)' : 'rgba(194,65,12,0.08)', color: dark ? '#eab308' : '#9a3412' }}
        >
          <span aria-hidden>⚠</span>
          <span>
            Editing enabled while the cowork is on. Changes here and saves from <strong>{lock.coworkFile}</strong> can overwrite each other,
            and the board&rsquo;s card order shapes this screenplay again.
          </span>
          <button type="button" style={{ ...btn, marginLeft: 'auto' }} onClick={lock.relock}>Back to read-only</button>
        </div>
      )}
      {confirming ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Edit while coworking?"
          style={{
            position: 'fixed', inset: 0, zIndex: 400, display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: 'rgba(0,0,0,0.55)', fontFamily: FONT,
          }}
        >
          <div
            style={{
              width: 440, maxWidth: 'calc(100vw - 32px)', background: dark ? '#1f1f22' : '#fffdf8', color: dark ? 'rgba(255,255,255,0.9)' : '#2c2c28',
              border: `1px solid ${dark ? 'rgba(255,255,255,0.1)' : '#e8e0d2'}`, borderRadius: 12, padding: 18, fontSize: 13, boxShadow: '0 12px 40px rgba(0,0,0,0.5)',
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>Edit while coworking?</div>
            <p style={{ margin: '0 0 8px', lineHeight: 1.5 }}>
              {fountain
                ? <>This screenplay is being written in <strong>{lock.coworkFile}</strong> and synced to the board after every save.</>
                : <>This screenplay is being written in Final Draft (<strong>{lock.coworkFile}</strong>) and synced to the board on every save.</>}
            </p>
            <p style={{ margin: '0 0 8px', lineHeight: 1.5 }}>
              If you also edit here, the two copies can conflict: the file and the app write the same scenes, and the last save wins.
              Text you type here may be replaced by the next {fountain ? 'save of the file' : 'Final Draft save'}, or overwrite it.
            </p>
            <p style={{ margin: '0 0 8px', lineHeight: 1.5 }}>
              The screenplay here will also follow the board again: moving, trashing or parking cards changes its scene order
              and which scenes it shows, so it can drift from the file.
            </p>
            <p style={{ margin: 0, lineHeight: 1.5, opacity: 0.75 }}>Safer: edit {fountain ? 'the file' : 'in Final Draft'}, or stop the cowork first.</p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16, flexWrap: 'wrap' }}>
              <button type="button" style={btn} onClick={() => setConfirming(false)}>Keep read-only</button>
              <button
                type="button"
                style={{ ...btn, background: '#b45309', borderColor: '#b45309', color: '#fff' }}
                onClick={() => { lock.unlock(); setConfirming(false); }}
              >
                Enable editing anyway
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

export default FdxCoworkLockBar;
