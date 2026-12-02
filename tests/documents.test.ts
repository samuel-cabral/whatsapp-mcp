import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync, truncateSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { migrate, type DB } from "../src/shared/migrations.js";
import { DraftStore, DRAFT_TTL_MS } from "../src/daemon/drafts.js";
import { handleCommand } from "../src/daemon/control.js";
import { MAX_DOCUMENT_BYTES, mimetypeFor } from "../src/daemon/documents.js";

const IGOR = "5511999@s.whatsapp.net";

let db: DB;
let drafts: DraftStore;
let sendText: ReturnType<typeof vi.fn>;
let sendDocument: ReturnType<typeof vi.fn>;
let sendImage: ReturnType<typeof vi.fn>;
let deps: any;
let dir: string;
let now: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-doc-"));
  db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO chats (jid, name) VALUES (?, ?)").run(IGOR, "Igor");
  now = 1_000_000;
  drafts = new DraftStore(() => now);
  sendText = vi.fn(async () => "T1");
  sendDocument = vi.fn(async () => "DOC1");
  sendImage = vi.fn(async () => "IMG1");
  deps = {
    db,
    drafts,
    sender: { sendText, sendDocument, sendImage, fetchOlder: vi.fn() },
    connected: () => true,
  };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = (name: string, content: string | Buffer = "conteudo") => {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
};
const draft = (path: string, extra: object = {}) =>
  handleCommand({ cmd: "draft_document", jid: IGOR, path, ...extra }, deps) as Promise<any>;
const draftImage = (path: string, extra: object = {}) =>
  handleCommand({ cmd: "draft_image", jid: IGOR, path, ...extra }, deps) as Promise<any>;

describe("draft_image e confirm", () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2]);

  it("mostra a imagem sem enviar e confirma os bytes aprovados uma única vez", async () => {
    const d = await draftImage(file("foto.png", png), { caption: "Olha isso" });
    expect(d).toMatchObject({ ok: true, result: { to: "Igor", mimetype: "image/png", caption: "Olha isso" } });
    expect(sendImage).not.toHaveBeenCalled();
    const res = await handleCommand({ cmd: "confirm", draftId: d.result.draftId, jid: "outro", caption: "troca" }, deps);
    expect(res).toMatchObject({ ok: true, result: { msgId: "IMG1", jid: IGOR } });
    expect(sendImage).toHaveBeenCalledWith(IGOR, { buffer: png, mimetype: "image/png", caption: "Olha isso" });
    expect((await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps)).ok).toBe(false);
    expect(sendImage).toHaveBeenCalledTimes(1);
  });

  it("recusa conteúdo falso e alteração depois do rascunho", async () => {
    expect((await draftImage(file("falsa.png", "não é png"))).ok).toBe(false);
    const path = file("verdadeira.png", png);
    const d = await draftImage(path);
    expect(d.ok).toBe(true);
    writeFileSync(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 9, 9]));
    const res = await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps);
    expect(res.ok).toBe(false);
    expect(sendImage).not.toHaveBeenCalled();
  });
});

describe("mimetypeFor", () => {
  it("infere pela extensão, sem diferenciar maiúsculas", () => {
    expect(mimetypeFor("a.pdf")).toBe("application/pdf");
    expect(mimetypeFor("A.PDF")).toBe("application/pdf");
    expect(mimetypeFor("a.docx")).toContain("wordprocessingml");
    expect(mimetypeFor("a.xlsx")).toContain("spreadsheetml");
    expect(mimetypeFor("a.pptx")).toContain("presentationml");
    expect(mimetypeFor("a.txt")).toBe("text/plain");
    expect(mimetypeFor("a.csv")).toBe("text/csv");
    expect(mimetypeFor("a.zip")).toBe("application/zip");
    expect(mimetypeFor("a.png")).toBe("image/png");
    expect(mimetypeFor("a.jpg")).toBe("image/jpeg");
  });
  it("cai em octet-stream para o desconhecido", () => {
    expect(mimetypeFor("a.xyz")).toBe("application/octet-stream");
    expect(mimetypeFor("semextensao")).toBe("application/octet-stream");
  });
});

describe("draft_document", () => {
  it("congela o arquivo, mostra os dados e não envia", async () => {
    const res = await draft(file("cv.pdf", "pdf!"), { caption: "Segue o CV" });
    expect(res.ok).toBe(true);
    expect(res.result).toMatchObject({
      to: "Igor",
      path: realpathSync(join(dir, "cv.pdf")),
      fileName: "cv.pdf",
      mimetype: "application/pdf",
      caption: "Segue o CV",
      bytes: 4,
    });
    expect(res.result.draftId).toBeTruthy();
    expect(sendDocument).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it("fileName customizado vale para nome e mimetype", async () => {
    const res = await draft(file("raw.docx"), { fileName: "Contrato.docx" });
    expect(res.result.fileName).toBe("Contrato.docx");
    expect(res.result.mimetype).toContain("wordprocessingml");
  });

  it("recusa arquivo inexistente", async () => {
    const res = await draft(join(dir, "nao-existe.pdf"));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("não encontrado");
  });

  it("recusa diretório", async () => {
    const sub = join(dir, "pasta");
    mkdirSync(sub);
    const res = await draft(sub);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("não é um arquivo regular");
  });

  it("resolve symlink para o arquivo real e recusa symlink para diretório", async () => {
    const real = file("real.pdf");
    symlinkSync(real, join(dir, "link.pdf"));
    expect((await draft(join(dir, "link.pdf"))).ok).toBe(true);
    const sub = join(dir, "pasta");
    mkdirSync(sub);
    symlinkSync(sub, join(dir, "linkdir"));
    expect((await draft(join(dir, "linkdir"))).ok).toBe(false);
  });

  it("recusa caminho relativo", async () => {
    const res = await draft("relativo.pdf");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("absoluto");
  });

  it("recusa arquivo acima do limite", async () => {
    const big = file("big.zip");
    truncateSync(big, MAX_DOCUMENT_BYTES + 1); // arquivo esparso, não ocupa disco
    const res = await draft(big);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("grande demais");
  });

  it("recusa jid desconhecido e desconectado", async () => {
    const p = file("a.pdf");
    expect((await handleCommand({ cmd: "draft_document", jid: "x@s.whatsapp.net", path: p }, deps)).ok).toBe(false);
    deps.connected = () => false;
    expect((await draft(p)).ok).toBe(false);
  });
});

describe("draft_document: segurança do que o usuário aprova", () => {
  it("mostra o caminho real resolvido, não o que foi passado", async () => {
    const real = file("real.pdf");
    symlinkSync(real, join(dir, "bonito.pdf"));
    const res = await draft(join(dir, "bonito.pdf"));
    expect(res.result.path).toBe(realpathSync(real));
  });

  const SENSITIVE = [".whatsapp-mcp", ".ssh", ".gnupg", ".aws", ".config", "Library/Keychains", "Library/Application Support"];

  it.each(SENSITIVE)("recusa ~/%s (caminho direto e via symlink)", async (rel) => {
    const base = join(homedir(), rel);
    // Não toca em nada real: o realpath falha se não existe, então o teste usa o
    // symlink só quando o alvo existe; o caminho direto é checado pela lista.
    const direct = await draft(join(base, "segredo.pdf"));
    expect(direct.ok).toBe(false);
    let exists = true;
    try {
      realpathSync(base);
    } catch {
      exists = false;
    }
    if (exists) {
      // symlink num diretório livre apontando para o diretório sensível real
      symlinkSync(base, join(dir, "atalho"));
      const viaLink = await draft(join(dir, "atalho"));
      expect(viaLink.ok).toBe(false);
    }
  });

  it("recusa /etc, direto e via symlink", async () => {
    symlinkSync("/etc/hosts", join(dir, "hosts.txt"));
    const res = await draft(join(dir, "hosts.txt"));
    expect(res.ok).toBe(false);
    expect(res.error).toContain("protegida");
    expect((await draft("/etc/hosts")).ok).toBe(false);
    expect(sendDocument).not.toHaveBeenCalled();
  });

  it("recusa arquivo oculto e pasta oculta", async () => {
    expect((await draft(file(".segredo.pdf"))).ok).toBe(false);
    mkdirSync(join(dir, ".escondida"));
    expect((await draft(file(".escondida/a.pdf"))).ok).toBe(false);
  });

  it("recusa fileName com extensão diferente da do arquivo real", async () => {
    const res = await draft(file("chave.txt"), { fileName: "CV.pdf" });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("extensão");
  });

  it("aceita extensão igual sem diferenciar maiúsculas e usa o mimetype do arquivo", async () => {
    const res = await draft(file("a.pdf"), { fileName: "CV.PDF" });
    expect(res.ok).toBe(true);
    expect(res.result.mimetype).toBe("application/pdf");
  });
});

describe("confirm de documento", () => {
  it("envia com o payload certo e só uma vez", async () => {
    const p = file("cv.pdf", "pdf!");
    const d = await draft(p, { caption: "Segue" });
    const res: any = await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps);
    expect(res).toMatchObject({ ok: true, result: { sent: true, msgId: "DOC1", jid: IGOR } });
    expect(sendDocument).toHaveBeenCalledTimes(1);
    const [jid, payload] = sendDocument.mock.calls[0];
    expect(jid).toBe(IGOR);
    expect(payload).toMatchObject({ mimetype: "application/pdf", fileName: "cv.pdf", caption: "Segue" });
    expect(payload.buffer.toString()).toBe("pdf!");
    expect(sendText).not.toHaveBeenCalled();

    const again: any = await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps);
    expect(again.ok).toBe(false);
    expect(sendDocument).toHaveBeenCalledTimes(1);
  });

  it("sem legenda, manda caption indefinida", async () => {
    const d = await draft(file("a.txt"));
    await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps);
    expect(sendDocument.mock.calls[0][1].caption).toBeUndefined();
  });

  it("ignora path/jid/caption anexados ao confirm", async () => {
    const d = await draft(file("a.pdf"), { caption: "ok" });
    await handleCommand(
      { cmd: "confirm", draftId: d.result.draftId, path: "/etc/passwd", jid: "5599@s.whatsapp.net", caption: "x" } as any,
      deps,
    );
    expect(sendDocument.mock.calls[0][0]).toBe(IGOR);
    expect(sendDocument.mock.calls[0][1].caption).toBe("ok");
    expect(sendDocument.mock.calls[0][1].fileName).toBe("a.pdf");
  });

  it("recusa se o conteúdo mudou entre rascunho e confirm", async () => {
    const p = file("a.pdf", "AAAA");
    const d = await draft(p);
    writeFileSync(p, "BBBB"); // mesmo tamanho, outro conteúdo
    const res: any = await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("mudou");
    expect(sendDocument).not.toHaveBeenCalled();
  });

  it("recusa se o tamanho mudou", async () => {
    const p = file("a.pdf", "AAAA");
    const d = await draft(p);
    writeFileSync(p, "AAAAAA");
    const res: any = await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps);
    expect(res.ok).toBe(false);
    expect(sendDocument).not.toHaveBeenCalled();
  });

  it("recusa se o arquivo sumiu", async () => {
    const p = file("a.pdf");
    const d = await draft(p);
    rmSync(p);
    const res: any = await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("sumiu ou mudou");
    expect(sendDocument).not.toHaveBeenCalled();
  });

  it("rascunho de documento vencido não envia", async () => {
    const d = await draft(file("a.pdf"));
    now += DRAFT_TTL_MS + 1;
    const res: any = await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps);
    expect(res.ok).toBe(false);
    expect(sendDocument).not.toHaveBeenCalled();
  });

  it("desconectado no confirm não consome o rascunho", async () => {
    const d = await draft(file("a.pdf"));
    deps.connected = () => false;
    expect(((await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps)) as any).ok).toBe(false);
    deps.connected = () => true;
    expect(((await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps)) as any).ok).toBe(true);
  });
});
