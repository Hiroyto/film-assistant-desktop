// fileMeta.ts — os BYTES de uma leitura do cowork (fase 0 do "Send to Final Draft").
// O app ainda não escreve no roteiro; isto só registra, a cada leitura, o que uma
// escrita futura precisa conferir antes de tocar no arquivo: sha256 dos bytes
// exatos, fim de linha, BOM e se a decodificação foi limpa.
//
// PURO (só crypto/util do node, sem electron): o jest importa direto.
import { createHash } from 'crypto';
import { TextDecoder } from 'util';
import type { FdxFileMeta } from '../ipc/channels';

/** BOM UTF-8 (EF BB BF) ou UTF-16 (FF FE / FE FF) no início dos bytes. */
function hasBom(buf: Buffer): boolean {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return true;
  return buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
}

/** Fim de linha dos bytes: conta CRLF x LF solto. UTF-16 com BOM conta por
 *  unidade de 2 bytes (lá o byte antes do 0x0A é 0x00, não o CR). */
function eolOf(buf: Buffer): FdxFileMeta['eol'] {
  const le = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
  const be = buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff;
  let crlf = 0;
  let lf = 0;
  if (le || be) {
    const unitAt = (i: number): number => (le ? buf[i] | (buf[i + 1] << 8) : (buf[i] << 8) | buf[i + 1]);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      if (unitAt(i) !== 0x0a) continue;
      if (i >= 4 && unitAt(i - 2) === 0x0d) crlf++;
      else lf++;
    }
  } else {
    for (let i = buf.indexOf(0x0a); i !== -1; i = buf.indexOf(0x0a, i + 1)) {
      if (i > 0 && buf[i - 1] === 0x0d) crlf++;
      else lf++;
    }
  }
  if (crlf && lf) return 'mixed';
  if (crlf) return 'crlf';
  if (lf) return 'lf';
  return 'none';
}

/** Meta de uma leitura: sha256 dos bytes exatos + tamanho, mtime, EOL e BOM. */
export function fileMetaOf(buf: Buffer, mtimeMs: number, encodingOk: boolean): FdxFileMeta {
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    size: buf.length,
    mtimeMs,
    eol: eolOf(buf),
    bom: hasBom(buf),
    encodingOk,
  };
}

const stripBom = (s: string): string => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

/** Bytes de um .fdx -> XML. O Final Draft grava UTF-8: decodifica ESTRITO e, se
 *  não for UTF-8 válido, cai no UTF-8 tolerante (caracteres trocados por U+FFFD,
 *  como o readFile 'utf8' de antes) com encodingOk:false — o cowork segue
 *  lendo, mas um arquivo assim nunca é regravado. */
export function decodeFdxBytes(buf: Buffer): { text: string; encodingOk: boolean } {
  try {
    return { text: stripBom(new TextDecoder('utf-8', { fatal: true }).decode(buf)), encodingOk: true };
  } catch {
    return { text: stripBom(buf.toString('utf8')), encodingOk: false };
  }
}

/** Bytes de um arquivo de texto (.fountain) -> string: UTF-8, UTF-16 com BOM (o
 *  "Unicode" do Bloco de Notas) ou Windows-1252 quando não é UTF-8 válido — só
 *  esse último fallback dá encodingOk:false.
 *  ESPELHO de decodeScriptBytes (src/lib/fountain.ts), que o import one-shot usa. */
export function decodeTextBytes(buf: Buffer): { text: string; encodingOk: boolean } {
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buf), encodingOk: true };
  if (buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buf), encodingOk: true };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encodingOk: true };
  } catch {
    return { text: new TextDecoder('windows-1252').decode(buf), encodingOk: false };
  }
}
