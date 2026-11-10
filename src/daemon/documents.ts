import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";

/** Teto do arquivo que dá para mandar como documento. O WhatsApp aceita até ~100 MB. */
export const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".zip": "application/zip",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

export function mimetypeFor(fileName: string): string {
  return MIME_BY_EXT[extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

/** O que o rascunho congela: se qualquer um destes mudar até o confirm, nada é enviado. */
export interface FrozenDocument {
  /** Caminho já resolvido (realpath): um symlink trocado depois não redireciona o envio. */
  path: string;
  fileName: string;
  mimetype: string;
  bytes: number;
  sha256: string;
}

const sha256 = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

/** Valida e congela o arquivo. Lê o conteúdo inteiro para tirar o hash. */
export async function freezeDocument(
  path: string,
  fileName?: string,
): Promise<{ ok: true; doc: FrozenDocument } | { ok: false; error: string }> {
  if (!isAbsolute(path)) return { ok: false, error: `o caminho precisa ser absoluto: ${path}` };

  let real: string;
  try {
    real = await realpath(path);
  } catch {
    return { ok: false, error: `arquivo não encontrado: ${path}` };
  }
  const st = await stat(real);
  if (!st.isFile()) return { ok: false, error: `não é um arquivo regular: ${path}` };
  if (st.size === 0) return { ok: false, error: `arquivo vazio: ${path}` };
  if (st.size > MAX_DOCUMENT_BYTES) {
    return { ok: false, error: `arquivo grande demais (${formatBytes(st.size)}); o limite é ${formatBytes(MAX_DOCUMENT_BYTES)}.` };
  }

  const buf = await readFile(real);
  const name = fileName?.trim() || basename(real);
  return {
    ok: true,
    doc: { path: real, fileName: name, mimetype: mimetypeFor(name), bytes: buf.length, sha256: sha256(buf) },
  };
}

/**
 * Relê o arquivo e confere com o que foi congelado. Devolve os bytes verificados:
 * quem envia usa ESTE buffer, não relê o disco, para não abrir janela entre a
 * conferência e o envio.
 */
export async function verifyFrozen(
  doc: FrozenDocument,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; error: string }> {
  let buffer: Buffer;
  try {
    const st = await stat(doc.path);
    if (!st.isFile() || st.size !== doc.bytes) throw new Error("mudou");
    buffer = await readFile(doc.path);
  } catch {
    return { ok: false, error: `o arquivo ${doc.fileName} sumiu ou mudou depois do rascunho — nada foi enviado. Crie outro rascunho.` };
  }
  if (buffer.length !== doc.bytes || sha256(buffer) !== doc.sha256) {
    return { ok: false, error: `o arquivo ${doc.fileName} mudou depois do rascunho — nada foi enviado. Crie outro rascunho.` };
  }
  return { ok: true, buffer };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
