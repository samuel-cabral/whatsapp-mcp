import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, sep } from "node:path";

/** Teto do arquivo que dá para mandar como documento. O WhatsApp aceita até ~100 MB. */
export const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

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
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/**
 * Pastas que nunca viram documento, relativas ao home (ou absolutas, como /etc).
 * Conferido DEPOIS do realpath, então um symlink para dentro delas também é barrado.
 * Arquivos ocultos (qualquer componente começando com ".") são barrados à parte.
 */
export const SENSITIVE_DIRS = [
  ".whatsapp-mcp",
  ".ssh",
  ".gnupg",
  ".aws",
  ".config",
  "Library/Keychains",
  "Library/Application Support",
  "/etc",
];

async function sensitiveRoots(): Promise<string[]> {
  const home = homedir();
  const roots: string[] = [];
  for (const d of SENSITIVE_DIRS) {
    const abs = isAbsolute(d) ? d : `${home}${sep}${d}`;
    roots.push(abs);
    // O próprio diretório pode ser um symlink (ex.: /etc é /private/etc no macOS).
    try {
      roots.push(await realpath(abs));
    } catch {
      /* não existe: o caminho literal já cobre */
    }
  }
  return roots;
}

async function whySensitive(real: string): Promise<string | null> {
  for (const root of await sensitiveRoots()) {
    if (real === root || real.startsWith(root + sep)) return `fica em uma pasta protegida (${root})`;
  }
  if (real.split(sep).some((part) => part.startsWith("."))) return "é um arquivo oculto ou está dentro de uma pasta oculta";
  return null;
}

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
  const why = await whySensitive(real);
  if (why) return { ok: false, error: `recusado: ${real} ${why}. Documentos sensíveis não são enviados.` };
  const st = await stat(real);
  if (!st.isFile()) return { ok: false, error: `não é um arquivo regular: ${path}` };
  if (st.size === 0) return { ok: false, error: `arquivo vazio: ${path}` };
  if (st.size > MAX_DOCUMENT_BYTES) {
    return { ok: false, error: `arquivo grande demais (${formatBytes(st.size)}); o limite é ${formatBytes(MAX_DOCUMENT_BYTES)}.` };
  }

  const buf = await readFile(real);
  const name = fileName?.trim() || basename(real);
  // O nome que o destinatário vê não pode se passar por outro tipo de arquivo; o
  // mimetype sai do arquivo real, nunca do nome.
  if (extname(name).toLowerCase() !== extname(real).toLowerCase()) {
    return {
      ok: false,
      error: `a extensão de fileName (${extname(name) || "nenhuma"}) difere da do arquivo real (${extname(real) || "nenhuma"}): ${real}.`,
    };
  }
  return {
    ok: true,
    doc: { path: real, fileName: name, mimetype: mimetypeFor(real), bytes: buf.length, sha256: sha256(buf) },
  };
}

/** Use the document path and hash checks, then require actual image bytes. */
export async function freezeImage(
  path: string,
): Promise<{ ok: true; image: FrozenDocument } | { ok: false; error: string }> {
  const frozen = await freezeDocument(path);
  if (!frozen.ok) return frozen;
  const image = frozen.doc;
  if (image.bytes > MAX_IMAGE_BYTES) {
    return { ok: false, error: `imagem grande demais (${formatBytes(image.bytes)}); o limite é ${formatBytes(MAX_IMAGE_BYTES)}.` };
  }
  const checked = await verifyFrozen(image);
  if (!checked.ok) return checked;
  const buffer = checked.buffer;
  const jpeg = buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  const png = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const gif = buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a";
  const webp = buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP";
  const valid = (image.mimetype === "image/jpeg" && jpeg) ||
    (image.mimetype === "image/png" && png) ||
    (image.mimetype === "image/gif" && gif) ||
    (image.mimetype === "image/webp" && webp);
  if (!valid) return { ok: false, error: "arquivo não é uma imagem JPEG, PNG, GIF ou WebP válida para envio." };
  return { ok: true, image };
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
