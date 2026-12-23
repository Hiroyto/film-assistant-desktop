// Os bytes do cowork no shell (fase 0 do "Send to Final Draft"): a meta de cada
// leitura (shell/src/fdx/fileMeta.ts) e a cópia fixa do roteiro
// (shell/src/fdx/backups.ts). Módulos puros: fs/crypto reais, numa pasta nova
// de os.tmpdir(); nada de electron.
import { Buffer } from 'buffer';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ensurePinned, pinBackup } from '../../shell/src/fdx/backups';
import { decodeFdxBytes, decodeTextBytes, fileMetaOf } from '../../shell/src/fdx/fileMeta';

const sha256 = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');
const utf16be = (s: string): Buffer => Buffer.from(s, 'utf16le').swap16();
const FIXTURE = path.join(__dirname, '__fixtures__', 'lighthouse-fd13.fdx');

describe('fileMetaOf', () => {
  it('sha256 dos bytes exatos, tamanho, mtime e encodingOk como vieram', () => {
    const buf = fs.readFileSync(FIXTURE);
    const meta = fileMetaOf(buf, 1234.5, true);
    expect(meta.sha256).toBe(sha256(buf));
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(meta.size).toBe(buf.length);
    expect(meta.mtimeMs).toBe(1234.5);
    expect(meta.encodingOk).toBe(true);
    expect(fileMetaOf(buf, 0, false).encodingOk).toBe(false);
    expect(meta.bom).toBe(false);
  });

  it.each([
    ['a\nb\n', 'lf'],
    ['a\r\nb\r\n', 'crlf'],
    ['a\r\nb\nc', 'mixed'],
    ['sem quebra', 'none'],
    ['', 'none'],
    ['a\rb', 'none'], // CR solto não é fim de linha que o app conte
  ])('fim de linha de %j = %s', (text, eol) => {
    expect(fileMetaOf(Buffer.from(text, 'utf8'), 0, true).eol).toBe(eol);
  });

  it('BOM: UTF-8 (EF BB BF) e UTF-16 (FF FE / FE FF)', () => {
    expect(fileMetaOf(Buffer.from('﻿<?xml?>', 'utf8'), 0, true).bom).toBe(true);
    expect(fileMetaOf(Buffer.from('<?xml?>', 'utf8'), 0, true).bom).toBe(false);
    expect(fileMetaOf(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('x', 'utf16le')]), 0, true).bom).toBe(true);
    expect(fileMetaOf(Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be('x')]), 0, true).bom).toBe(true);
    expect(fileMetaOf(Buffer.from([0xef, 0xbb]), 0, true).bom).toBe(false);
  });

  it('UTF-16 com BOM conta o fim de linha por unidade de 2 bytes', () => {
    const le = (s: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
    const be = (s: string): Buffer => Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be(s)]);
    expect(fileMetaOf(le('a\r\nb\r\n'), 0, true).eol).toBe('crlf');
    expect(fileMetaOf(le('a\nb'), 0, true).eol).toBe('lf');
    expect(fileMetaOf(be('a\r\nb\n'), 0, true).eol).toBe('mixed');
    expect(fileMetaOf(be('ab'), 0, true).eol).toBe('none');
  });
});

describe('decodeFdxBytes', () => {
  it('UTF-8 válido: decodifica estrito, tira o BOM, encodingOk', () => {
    const out = decodeFdxBytes(Buffer.from('﻿<FinalDraft>that’s</FinalDraft>', 'utf8'));
    expect(out).toEqual({ text: '<FinalDraft>that’s</FinalDraft>', encodingOk: true });
  });

  it('bytes que não são UTF-8: segue lendo (U+FFFD, como o readFile utf8) com encodingOk:false', () => {
    const buf = Buffer.concat([Buffer.from('<FinalDraft>Caf', 'utf8'), Buffer.from([0xe9]), Buffer.from('</FinalDraft>', 'utf8')]);
    const out = decodeFdxBytes(buf);
    expect(out.encodingOk).toBe(false);
    expect(out.text).toBe(buf.toString('utf8'));
    expect(out.text).toContain('�');
  });
});

describe('decodeTextBytes (.fountain)', () => {
  it('UTF-8 e UTF-16 com BOM são limpos', () => {
    expect(decodeTextBytes(Buffer.from('INT. CASA — DIA', 'utf8'))).toEqual({ text: 'INT. CASA — DIA', encodingOk: true });
    expect(decodeTextBytes(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('INT. CASA', 'utf16le')]))).toEqual({
      text: 'INT. CASA',
      encodingOk: true,
    });
    expect(decodeTextBytes(Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be('EXT. RUA')]))).toEqual({
      text: 'EXT. RUA',
      encodingOk: true,
    });
  });

  it('não-UTF-8 cai no Windows-1252 e marca encodingOk:false', () => {
    expect(decodeTextBytes(Buffer.from([0x43, 0x61, 0x66, 0xe9]))).toEqual({ text: 'Café', encodingOk: false });
  });
});

describe('pinBackup', () => {
  let tmp: string;
  let srcDir: string;
  let root: string;
  let warn: jest.SpyInstance;
  let log: jest.SpyInstance;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fdx-pin-'));
    srcDir = path.join(tmp, 'roteiros');
    root = path.join(tmp, 'userData', 'cowork');
    fs.mkdirSync(srcDir);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    log.mockRestore();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const writeSource = (name = 'Lighthouse.fdx'): { file: string; bytes: Buffer } => {
    const bytes = fs.readFileSync(FIXTURE);
    const file = path.join(srcDir, name);
    fs.writeFileSync(file, bytes);
    return { file, bytes };
  };
  const pinnedFiles = (dir: string): string[] => fs.readdirSync(dir).filter((f) => f.startsWith('pinned-'));

  it('1ª vez: copia byte a byte para rootDir/<hash>/pinned-<data>.<ext> e grava pinned.json', async () => {
    const { file, bytes } = writeSource();
    const now = new Date(2026, 11, 17, 9, 5, 7);
    const info = await pinBackup(file, root, 'original', now);
    expect(info).not.toBeNull();
    expect(info!.kind).toBe('original');
    expect(info!.pinnedAt).toBe(now.toISOString());
    expect(info!.sha256).toBe(sha256(bytes));
    expect(path.basename(info!.path)).toBe('pinned-20261217-090507.fdx');
    const dir = path.dirname(info!.path);
    expect(path.dirname(dir)).toBe(root);
    expect(path.basename(dir)).toMatch(/^[0-9a-f]{16}$/);
    expect(fs.readFileSync(info!.path).equals(bytes)).toBe(true);

    const rec = JSON.parse(fs.readFileSync(path.join(dir, 'pinned.json'), 'utf8'));
    expect(rec).toEqual({ pins: [{ ...info, source: fs.realpathSync.native(file) }] });
    // nada escrito ao lado do arquivo do roteirista
    expect(fs.readdirSync(srcDir)).toEqual(['Lighthouse.fdx']);
  });

  it('earliest (reconexão) com o arquivo já mudado: devolve a cópia que há, sem copiar de novo', async () => {
    const { file, bytes } = writeSource();
    const first = await pinBackup(file, root, 'original', new Date(2026, 11, 17, 9, 0, 0));
    const changed = Buffer.concat([bytes, Buffer.from('\n<!-- save novo -->', 'utf8')]);
    fs.writeFileSync(file, changed);
    const second = await pinBackup(file, root, 'earliest', new Date(2026, 11, 18, 10, 0, 0), sha256(changed));
    expect(second).toEqual(first);
    const dir = path.dirname(first!.path);
    expect(pinnedFiles(dir)).toEqual([path.basename(first!.path)]);
    expect(fs.readFileSync(first!.path).equals(bytes)).toBe(true);
  });

  it('original de bytes que nenhuma cópia tem (outro roteiro com o mesmo nome): cópia NOVA no histórico, a 1ª fica', async () => {
    const { file, bytes } = writeSource();
    const first = await pinBackup(file, root, 'original', new Date(2026, 0, 10, 9, 0, 0));
    const other = Buffer.from('<?xml version="1.0"?><FinalDraft><Content/></FinalDraft>', 'utf8');
    fs.writeFileSync(file, other);
    const second = await pinBackup(file, root, 'original', new Date(2026, 11, 18, 10, 0, 0), sha256(other));
    expect(second).not.toBeNull();
    expect(second!.kind).toBe('original');
    expect(second!.sha256).toBe(sha256(other));
    expect(second!.path).not.toBe(first!.path);
    expect(fs.readFileSync(second!.path).equals(other)).toBe(true);
    expect(fs.readFileSync(first!.path).equals(bytes)).toBe(true); // a 1ª nunca sai
    const dir = path.dirname(first!.path);
    const rec = JSON.parse(fs.readFileSync(path.join(dir, 'pinned.json'), 'utf8'));
    expect(rec.pins.map((p: { sha256: string }) => p.sha256)).toEqual([first!.sha256, second!.sha256]);

    // Agora: earliest devolve a cópia dos bytes atuais; original dos bytes da 1ª devolve a 1ª.
    expect(await pinBackup(file, root, 'earliest', new Date(), sha256(other))).toEqual(second);
    fs.writeFileSync(file, bytes);
    expect(await pinBackup(file, root, 'original', new Date(), sha256(bytes))).toEqual(first);
    expect(pinnedFiles(dir)).toHaveLength(2);
  });

  it('earliest com bytes que nenhuma cópia tem: a mais nova do histórico', async () => {
    const { file, bytes } = writeSource();
    await pinBackup(file, root, 'original', new Date(2026, 0, 10, 9, 0, 0));
    const v2 = Buffer.concat([bytes, Buffer.from('\n<!-- v2 -->', 'utf8')]);
    fs.writeFileSync(file, v2);
    const second = await pinBackup(file, root, 'original', new Date(2026, 0, 11, 9, 0, 0));
    fs.writeFileSync(file, Buffer.concat([v2, Buffer.from('\n<!-- v3 -->', 'utf8')]));
    expect(await pinBackup(file, root, 'earliest', new Date(2026, 0, 12, 9, 0, 0))).toEqual(second);
  });

  it('pinned.json do formato antigo (um registro só) vira o 1º do histórico', async () => {
    const { file, bytes } = writeSource();
    const first = await pinBackup(file, root, 'original', new Date(2026, 0, 10, 9, 0, 0));
    const dir = path.dirname(first!.path);
    fs.writeFileSync(path.join(dir, 'pinned.json'), JSON.stringify({ ...first, source: fs.realpathSync.native(file) }));
    expect(await pinBackup(file, root, 'earliest', new Date())).toEqual(first);
    const other = Buffer.concat([bytes, Buffer.from('\n<!-- outro -->', 'utf8')]);
    fs.writeFileSync(file, other);
    const second = await pinBackup(file, root, 'original', new Date(2026, 0, 11, 9, 0, 0));
    const rec = JSON.parse(fs.readFileSync(path.join(dir, 'pinned.json'), 'utf8'));
    expect(rec.pins.map((p: { path: string }) => p.path)).toEqual([first!.path, second!.path]);
  });

  it('chamadas ao mesmo tempo (open + watch) fazem UMA cópia', async () => {
    const { file } = writeSource();
    const [a, b] = await Promise.all([
      pinBackup(file, root, 'original', new Date(2026, 11, 17, 9, 0, 0)),
      pinBackup(file, root, 'earliest', new Date(2026, 11, 17, 9, 0, 1)),
    ]);
    expect(a).not.toBeNull();
    expect(b).toEqual(a);
    expect(pinnedFiles(path.dirname(a!.path))).toHaveLength(1);
  });

  it('sem o arquivo de origem: null, sem lançar', async () => {
    await expect(pinBackup(path.join(srcDir, 'sumiu.fdx'), root, 'original')).resolves.toBeNull();
    expect(warn).toHaveBeenCalled();
    expect(fs.existsSync(root)).toBe(false);
  });

  it('expectSha256 que não confere (arquivo mudou desde a leitura): não fixa nada', async () => {
    const { file } = writeSource();
    await expect(pinBackup(file, root, 'original', new Date(), 'f'.repeat(64))).resolves.toBeNull();
    expect(fs.existsSync(root)).toBe(false);
    const ok = await pinBackup(file, root, 'original', new Date(), sha256(fs.readFileSync(file)));
    expect(ok).not.toBeNull();
  });

  it('cópia sumida da pasta: fixa de novo (o pinned.json não aponta para o nada)', async () => {
    const { file } = writeSource();
    const first = await pinBackup(file, root, 'original', new Date(2026, 11, 17, 9, 0, 0));
    fs.unlinkSync(first!.path);
    const again = await pinBackup(file, root, 'earliest', new Date(2026, 11, 17, 9, 30, 0));
    expect(again).not.toBeNull();
    expect(again!.kind).toBe('earliest');
    expect(again!.path).not.toBe(first!.path);
    expect(fs.existsSync(again!.path)).toBe(true);
  });

  it('ensurePinned (antes de uma escrita): devolve a cópia íntegra mais antiga; sem nenhuma, fixa os bytes atuais como earliest', async () => {
    const { file, bytes } = writeSource();
    const real = fs.realpathSync.native(file);
    const first = await pinBackup(file, root, 'original', new Date(2026, 11, 17, 9, 0, 0));
    expect(await ensurePinned(real, root, bytes)).toEqual(first);
    // a cópia fixa foi mexida no disco: não conta; os bytes de agora viram a fixa
    fs.appendFileSync(first!.path, '<!-- mexida -->');
    const now = Buffer.concat([bytes, Buffer.from('\n<!-- v2 -->', 'utf8')]);
    const again = await ensurePinned(real, root, now, new Date(2026, 11, 18, 9, 0, 0));
    expect(again).toMatchObject({ kind: 'earliest', sha256: sha256(now) });
    expect(again!.path).not.toBe(first!.path);
    expect(fs.readFileSync(again!.path).equals(now)).toBe(true);
    const rec = JSON.parse(fs.readFileSync(path.join(path.dirname(first!.path), 'pinned.json'), 'utf8'));
    expect(rec.pins.map((p: { path: string }) => p.path)).toEqual([first!.path, again!.path]); // nada sai do histórico
    expect(await ensurePinned(real, root, bytes)).toEqual(again);
  });

  (process.platform === 'win32' ? it : it.skip)('Windows: o caminho com outra caixa cai na mesma pasta', async () => {
    const { file } = writeSource();
    const first = await pinBackup(file, root, 'original');
    const upper = await pinBackup(path.join(srcDir, 'LIGHTHOUSE.FDX'), root, 'earliest');
    expect(upper).toEqual(first);
  });
});
