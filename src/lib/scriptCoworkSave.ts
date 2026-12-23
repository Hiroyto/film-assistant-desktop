// scriptCoworkSave — o estado do save do editor de roteiro (freeform-script)
// enquanto um arquivo cowork a story, sem a trava: o editor e o motor do cowork
// (lib/fdxSync) gravam as mesmas páginas.
//
// 1. Um save que termina só diz "saved" se nada foi digitado DURANTE ele: senão
//    o "dirty" que a digitação marcou ficaria por baixo de um "saved", e a
//    página, que se reconstrói do servidor quando nada espera gravar (depois de
//    o motor escrever páginas), desmontaria o editor com o texto sem gravar.
// 2. Cada região (a cena de um card) sabe de quando é a base dela: lida com o
//    documento ou gravada por último. Se o motor gravou a cena DEPOIS disso
//    (fdxCoworkWroteSince), o save da região é por cima da escrita dele, e o
//    motor precisa saber (rebaseFdxCardToScript) — vira conflito, nada some.
// 3. O estado do save: uma parte que não chegou ao servidor (o rascunho solto,
//    uma cena esvaziada) é 'error', nunca 'saved' (stateAfterSave); o documento
//    reconstruído do servidor não herda o 'dirty' de um que saiu da tela, mas
//    guarda o 'error' (stateAfterLoad); a página que sai solta a espera do
//    motor só depois do último save (releaseAfterFinalSave); a escavação do
//    rascunho espera o cowork (carveVerdict).

export type ScriptSaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

/**
 * O estado do editor quando um save termina. `failed` = alguma parte não chegou
 * ao servidor (o rascunho solto — texto depois da última cena —, uma cena
 * esvaziada, uma região); `wrote` = gravou páginas de cena; `settled` = o
 * tracker (nada digitado durante o save = 'saved'). Falha é 'error': com
 * 'saved', o motor do cowork deixaria de segurar as escritas e a página se
 * reconstruiria do servidor por cima do texto que não foi gravado.
 */
export function stateAfterSave(
  prev: ScriptSaveState,
  outcome: { failed: boolean; wrote: boolean; settled: 'saved' | 'dirty' },
): ScriptSaveState {
  if (outcome.failed) return 'error';
  if (outcome.wrote) return outcome.settled;
  return prev === 'dirty' || prev === 'error' ? outcome.settled : prev;
}

/**
 * O estado quando a página termina de se reconstruir do servidor (o reload
 * depois de uma escavação do rascunho, de uma escrita do cowork…): o documento
 * novo é o do servidor, então o 'dirty' do que saiu da tela não vale mais —
 * preso, ele segurava as escritas do cowork para sempre. 'error' fica: um save
 * que falhou levou texto que o documento novo não tem, e o aviso ("copy your
 * text") é tudo o que o roteirista tem dele (a escavação e o reload do cowork
 * não reconstroem com um save pendente; isto é o cinto). Um save armado
 * (`saveArmed`) ou em voo decide o estado ele mesmo.
 */
export function stateAfterLoad(prev: ScriptSaveState, saveArmed: boolean): ScriptSaveState {
  if (saveArmed || prev === 'saving' || prev === 'error') return prev;
  return prev === 'dirty' ? 'idle' : prev;
}

/**
 * A página sai (o editor desmonta): a espera do motor do cowork
 * (setFdxScriptPending) só sai quando o último save assentou — dando certo ou
 * não. Soltar antes faz a rodada segurada rodar junto do save, e quem grava por
 * último apaga o texto do outro sem cópia.
 */
export async function releaseAfterFinalSave(save: () => Promise<unknown>, release: () => void): Promise<void> {
  try {
    await save();
  } catch {
    /* o save mostra o próprio erro */
  } finally {
    release();
  }
}

/** Quantas vezes a página de roteiro de cada story abriu. */
const openings = new Map<string, number>();

/**
 * A página de roteiro desta story abriu: devolve "nenhuma mais nova abriu?". Uma
 * página que saiu no meio das escritas de uma escavação só as termina enquanto
 * isso for verdade — depois, elas iriam por cima do que a página nova gravou.
 */
export function openScriptPage(storyId: string): () => boolean {
  const n = (openings.get(storyId) ?? 0) + 1;
  openings.set(storyId, n);
  return () => openings.get(storyId) === n;
}

/**
 * A escavação do rascunho (a geração da IA pousou) pode gravar agora? Espera
 * ('wait') com um diálogo do cowork aberto (o reload da escavação o
 * desmontaria), com escritas do motor que a página ainda não mostra (ela se
 * reconstrói antes, e a carga completa a escavação com o texto novo), ou quando
 * o motor gravou a cena que a continuação estende depois de a região dela ser
 * lida (a continuação iria por cima do texto do Final Draft).
 */
export function carveVerdict(s: { dialogOpen: boolean; coworkWrotePages: boolean; tailWrittenByCowork: boolean }): 'go' | 'wait' {
  return s.dialogOpen || s.coworkWrotePages || s.tailWrittenByCowork ? 'wait' : 'go';
}

export interface ScriptSaveTracker {
  /** Uma edição no editor (cada update do TipTap). */
  edited(): void;
  /** Um save começa: a marca das edições que ele vê. */
  begin(): number;
  /** O save que começou em `token` gravou tudo o que viu: 'saved' só se não
   *  houve edição depois de ele começar. */
  settle(token: number): 'saved' | 'dirty';
  /** Documento novo, lido do servidor a partir de `at` (ms). */
  loaded(at: number): void;
  /** A região foi gravada com um save que começou em `at` (ms). */
  regionSaved(eventId: string, at: number): void;
  /** De quando é a base da região (ms): a leitura do documento ou o último save dela. */
  regionBaseAt(eventId: string): number;
}

export function createScriptSaveTracker(loadedAt: number = Date.now()): ScriptSaveTracker {
  let edits = 0;
  let docAt = loadedAt;
  const savedAt = new Map<string, number>();
  return {
    edited: () => { edits++; },
    begin: () => edits,
    settle: (token) => (edits === token ? 'saved' : 'dirty'),
    loaded: (at) => { docAt = at; savedAt.clear(); },
    regionSaved: (eventId, at) => { savedAt.set(eventId, at); },
    regionBaseAt: (eventId) => savedAt.get(eventId) ?? docAt,
  };
}
