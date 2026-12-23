// fdxClient — acesso do renderer ao cowork de roteiro do shell: um .fdx ou um
// .fountain observado no disco, e (fase 1 do "Send to Final Draft") a escrita
// no .fdx observado — envio, sonda, cópias, restauração, mostrar na pasta.
// Degrada na web (sem shell): openFdx retorna null, onFdxChanged é no-op, o
// envio/restauração devolvem uma recusa, a sonda null, as cópias [] e o
// "mostrar na pasta" false.
// FdxPayload/FdxScene são tipos globais (src/electron.d.ts).
//
// É aqui que um .fountain vira cenas: o shell manda o texto cru e o parser
// Fountain vive só no renderer (hydrateFountainPayload). Quem consome o cliente
// (o motor lib/fdxSync, o FdxCoworkPanel) recebe sempre o payload completo.
import { isDesktop } from './ipcClient';
import { hydrateFountainPayload } from './fountainCowork';

/** Abre o seletor de roteiro (.fdx / .fountain) e começa a observá-lo. Retorna
 *  o snapshot inicial (ou null). */
export function openFdx(): Promise<FdxPayload | null> {
  if (isDesktop() && window.electronAPI?.openFdx) return window.electronAPI.openFdx().then(hydrateFountainPayload);
  return Promise.resolve(null);
}

/** Volta a observar um arquivo conhecido, sem seletor (reconexão do cowork ao
 *  reabrir o app). null = o arquivo não está mais lá — ou não há shell. */
export function watchFdx(path: string): Promise<FdxPayload | null> {
  if (isDesktop() && window.electronAPI?.watchFdx) return window.electronAPI.watchFdx(path).then(hydrateFountainPayload);
  return Promise.resolve(null);
}

/** Para de observar o arquivo atual. */
export function closeFdx(): Promise<void> {
  if (isDesktop() && window.electronAPI?.closeFdx) return window.electronAPI.closeFdx();
  return Promise.resolve();
}

/** Inscreve um handler para mudanças do arquivo observado. Retorna unsubscribe. */
export function onFdxChanged(handler: (payload: FdxPayload) => void): () => void {
  if (isDesktop() && window.electronAPI?.onFdxChanged) {
    return window.electronAPI.onFdxChanged((payload) => handler(hydrateFountainPayload(payload)));
  }
  return () => {};
}

/** A recusa de quem não tem shell (web). */
const noShell = (): FdxSendResult => ({ ok: false, refusal: 'io', message: 'Sending needs the desktop app.', scenes: [] });

/** O payload da releitura que volta num resultado de envio/restauração passa
 *  pelo mesmo hidrato dos pushes (um .fountain viraria cenas aqui). */
function hydrateResult(result: FdxSendResult): FdxSendResult {
  if (!result?.payload) return result;
  return { ...result, payload: hydrateFountainPayload(result.payload) };
}

/** Remenda o .fdx observado (ou só confere, com dryRun). */
export function sendFdx(req: FdxSendRequest): Promise<FdxSendResult> {
  if (isDesktop() && window.electronAPI?.sendFdx) return window.electronAPI.sendFdx(req).then(hydrateResult);
  return Promise.resolve(noShell());
}

/** Sonda o arquivo observado (aberto no Final Draft? marcadores). null = sem shell. */
export function probeFdx(path: string): Promise<FdxProbeResult | null> {
  if (isDesktop() && window.electronAPI?.probeFdx) return window.electronAPI.probeFdx(path);
  return Promise.resolve(null);
}

/** As cópias que o shell guardou do arquivo observado, da mais nova à mais antiga. */
export function listFdxBackups(path: string): Promise<FdxBackupEntry[]> {
  if (isDesktop() && window.electronAPI?.listFdxBackups) return window.electronAPI.listFdxBackups(path);
  return Promise.resolve([]);
}

/** Restaura uma cópia por cima do arquivo observado (o shell guarda os bytes atuais antes). */
export function restoreFdxBackup(req: FdxRestoreRequest): Promise<FdxSendResult> {
  if (isDesktop() && window.electronAPI?.restoreFdxBackup) return window.electronAPI.restoreFdxBackup(req).then(hydrateResult);
  return Promise.resolve(noShell());
}

/** Mostra na pasta o arquivo observado, a cópia visível ou uma cópia dele. */
export function revealFdxFile(path: string): Promise<boolean> {
  if (isDesktop() && window.electronAPI?.revealFdxFile) return window.electronAPI.revealFdxFile(path);
  return Promise.resolve(false);
}
