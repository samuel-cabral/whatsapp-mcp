import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate, type DB } from "../src/shared/migrations.js";
import { DraftStore } from "../src/daemon/drafts.js";
import { handleCommand } from "../src/daemon/control.js";
import { ingestMessages } from "../src/daemon/ingest.js";
import { listChats } from "../src/mcp/queries.js";

const IGOR = "5511999@s.whatsapp.net";
const JAE_PN = "558597106819@s.whatsapp.net";
const JAE_LID = "276634548601071@lid";
const SAMUEL = "5585982117065";

let db: DB;
let sendText: ReturnType<typeof vi.fn>;
let sendDocument: ReturnType<typeof vi.fn>;
let onWhatsApp: ReturnType<typeof vi.fn>;
let deps: any;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wa-rcpt-"));
  db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO chats (jid, name) VALUES (?, ?)").run(IGOR, "Igor");
  // Jaelyson: só aparece em grupos, então há contato e lid, mas nenhuma conversa 1:1.
  db.prepare("INSERT INTO contacts (jid, name) VALUES (?, ?)").run(JAE_PN, "Jaelyson M.");
  db.prepare("INSERT INTO lid_map (lid, pn) VALUES (?, ?)").run(JAE_LID, JAE_PN);
  sendText = vi.fn(async () => "SENT1");
  sendDocument = vi.fn(async () => "DOC1");
  onWhatsApp = vi.fn(async (phone: string) => ({ jid: `${phone}@s.whatsapp.net`, exists: true }));
  deps = {
    db,
    drafts: new DraftStore(),
    sender: { sendText, sendDocument, fetchOlder: vi.fn(), onWhatsApp },
    connected: () => true,
  };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("rascunho para contato sem conversa", () => {
  it("(a) contato conhecido sem conversa vira rascunho com o aviso 'sem conversa anterior'", async () => {
    for (const jid of [JAE_PN, JAE_LID]) {
      const res: any = await handleCommand({ cmd: "draft", jid, text: "oi" }, deps);
      expect(res.ok).toBe(true);
      expect(res.result.to).toBe("Jaelyson M. (+55 85 9710-6819), sem conversa anterior");
      expect(res.result.firstContact).toBe(true);
      expect(res.result.jid).toBe(JAE_PN);
    }
    expect(onWhatsApp).toHaveBeenCalledWith("558597106819");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("(b) número puro e número com @s.whatsapp.net viram rascunho", async () => {
    for (const jid of [SAMUEL, `${SAMUEL}@s.whatsapp.net`, "+55 85 98211-7065"]) {
      const res: any = await handleCommand({ cmd: "draft", jid, text: "oi" }, deps);
      expect(res.ok).toBe(true);
      expect(res.result.jid).toBe(`${SAMUEL}@s.whatsapp.net`);
      expect(res.result.to).toBe("+55 85 98211-7065, sem conversa anterior");
    }
  });

  it("usa o jid que o WhatsApp devolve", async () => {
    onWhatsApp.mockResolvedValueOnce({ jid: "5585982117065@s.whatsapp.net", exists: true });
    const res: any = await handleCommand({ cmd: "draft", jid: "5585982117065", text: "oi" }, deps);
    expect(res.result.jid).toBe("5585982117065@s.whatsapp.net");
  });

  it("(c) número que o WhatsApp diz que não existe é recusado", async () => {
    onWhatsApp.mockResolvedValueOnce({ jid: `${SAMUEL}@s.whatsapp.net`, exists: false });
    const res = await handleCommand({ cmd: "draft", jid: SAMUEL, text: "oi" }, deps);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/não tem WhatsApp/);
    expect(deps.drafts.size()).toBe(0);
  });

  it("consulta sem resposta ou com erro também recusa", async () => {
    onWhatsApp.mockResolvedValueOnce(undefined);
    expect((await handleCommand({ cmd: "draft", jid: SAMUEL, text: "oi" }, deps)).ok).toBe(false);
    onWhatsApp.mockRejectedValueOnce(new Error("timeout"));
    const res = await handleCommand({ cmd: "draft", jid: SAMUEL, text: "oi" }, deps);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/timeout/);
    expect(deps.drafts.size()).toBe(0);
  });

  it("(d) grupo desconhecido é recusado, sem consultar o WhatsApp", async () => {
    const res = await handleCommand({ cmd: "draft", jid: "120363000000@g.us", text: "oi" }, deps);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/jid desconhecido/);
    expect(onWhatsApp).not.toHaveBeenCalled();
  });

  it("lid sem número conhecido e texto que não é número são recusados", async () => {
    expect((await handleCommand({ cmd: "draft", jid: "999@lid", text: "oi" }, deps)).ok).toBe(false);
    expect((await handleCommand({ cmd: "draft", jid: "Jaelyson", text: "oi" }, deps)).ok).toBe(false);
    expect((await handleCommand({ cmd: "draft", jid: "123", text: "oi" }, deps)).ok).toBe(false);
    expect(onWhatsApp).not.toHaveBeenCalled();
  });

  it("(e) WhatsApp desconectado é recusado e não consome rascunho", async () => {
    deps.connected = () => false;
    const res = await handleCommand({ cmd: "draft", jid: SAMUEL, text: "oi" }, deps);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/desconectado/);
    expect(onWhatsApp).not.toHaveBeenCalled();
    expect(deps.drafts.size()).toBe(0);
  });

  it("(f) conversa existente segue o caminho antigo, sem consultar o WhatsApp", async () => {
    const res: any = await handleCommand({ cmd: "draft", jid: IGOR, text: "oi" }, deps);
    expect(res.ok).toBe(true);
    expect(res.result.to).toBe("Igor");
    expect(res.result.jid).toBe(IGOR);
    expect(res.result.firstContact).toBe(false);
    expect(onWhatsApp).not.toHaveBeenCalled();
  });

  it("(g) draft_document para número sem conversa mostra o caminho real e o aviso", async () => {
    const file = join(dir, "cv.pdf");
    writeFileSync(file, "%PDF-1.4 teste");
    const res: any = await handleCommand({ cmd: "draft_document", jid: SAMUEL, path: file }, deps);
    expect(res.ok).toBe(true);
    expect(res.result.to).toBe("+55 85 98211-7065, sem conversa anterior");
    expect(res.result.firstContact).toBe(true);
    expect(res.result.path).toMatch(/cv\.pdf$/);
    expect(sendDocument).not.toHaveBeenCalled();
  });

  it("(g2) draft_document recusa grupo desconhecido", async () => {
    const file = join(dir, "cv.pdf");
    writeFileSync(file, "%PDF-1.4 teste");
    const res = await handleCommand({ cmd: "draft_document", jid: "120363000000@g.us", path: file }, deps);
    expect(res.ok).toBe(false);
  });

  it("(h) depois do confirm a conversa passa a existir e a mensagem aparece", async () => {
    // O sender real grava a mensagem enviada com ingestMessages; aqui o mock faz o mesmo.
    sendText.mockImplementation(async (jid: string, text: string) => {
      ingestMessages(db, [
        { key: { remoteJid: jid, id: "SENT1", fromMe: true }, messageTimestamp: 1_800_000_000, message: { conversation: text } },
      ]);
      return "SENT1";
    });
    expect(listChats(db, {}).some((c) => c.jid === JAE_PN)).toBe(false);

    const d: any = await handleCommand({ cmd: "draft", jid: JAE_LID, text: "oi Jae" }, deps);
    const res: any = await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps);
    expect(res.ok).toBe(true);
    expect(sendText).toHaveBeenCalledWith(JAE_PN, "oi Jae");

    const row = db.prepare("SELECT text FROM messages WHERE chat_jid = ?").get(JAE_PN) as any;
    expect(row.text).toBe("oi Jae");
    expect(listChats(db, {}).some((c) => c.jid === JAE_PN)).toBe(true);

    // O próximo rascunho para a mesma pessoa já é o caminho normal.
    onWhatsApp.mockClear();
    const next: any = await handleCommand({ cmd: "draft", jid: JAE_PN, text: "de novo" }, deps);
    expect(next.result.firstContact).toBe(false);
    expect(onWhatsApp).not.toHaveBeenCalled();
  });

  it("(h2) mesmo se o sender não gravar nada, o confirm cria a conversa", async () => {
    const d: any = await handleCommand({ cmd: "draft", jid: SAMUEL, text: "oi" }, deps);
    await handleCommand({ cmd: "confirm", draftId: d.result.draftId }, deps);
    expect(db.prepare("SELECT 1 FROM chats WHERE jid = ?").get(`${SAMUEL}@s.whatsapp.net`)).toBeTruthy();
  });

  it("confirm continua sem aceitar troca de destinatário", async () => {
    const d: any = await handleCommand({ cmd: "draft", jid: SAMUEL, text: "oi" }, deps);
    await handleCommand({ cmd: "confirm", draftId: d.result.draftId, jid: IGOR, text: "injetado" } as any, deps);
    expect(sendText).toHaveBeenCalledWith(`${SAMUEL}@s.whatsapp.net`, "oi");
  });
});
