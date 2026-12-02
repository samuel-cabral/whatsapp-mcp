import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { migrate, type DB } from "../src/shared/migrations.js";
import { ingestChats } from "../src/daemon/ingest.js";
import { createServer } from "../src/mcp/index.js";

const IGOR = "5511999@s.whatsapp.net";

let db: DB;
let send: ReturnType<typeof vi.fn>;

beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
  ingestChats(db, [{ id: IGOR, name: "Igor" }]);
  send = vi.fn(async (cmd: any) => {
    if (cmd.cmd === "draft") return { ok: true, result: { draftId: "D1", jid: cmd.jid, to: "Igor", text: cmd.text } };
    if (cmd.cmd === "confirm") return { ok: true, result: { sent: true, msgId: "S1", jid: IGOR } };
    if (cmd.cmd === "backfill") return { ok: true, result: { fetched: 50 } };
    return { ok: false, error: "?" };
  });
});

async function connectClient() {
  const server = createServer({ db, client: { send } as any });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const textOf = (res: any) => res.content.map((c: any) => c.text).join("\n");

/** Same wiring as connectClient, but with the daemon's reply written per test. */
async function connectWith(reply: (cmd: any) => Promise<unknown>) {
  const server = createServer({ db, client: { send: reply } as any });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("tools de escrita", () => {
  it("draft_message não envia e mostra o texto exato para revisão", async () => {
    const client = await connectClient();
    const res = await client.callTool({ name: "draft_message", arguments: { jid: IGOR, text: "oi Igor" } });
    expect(send).toHaveBeenCalledWith({ cmd: "draft", jid: IGOR, text: "oi Igor" });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ cmd: "confirm" }));
    expect(textOf(res)).toContain("oi Igor");
    expect(textOf(res)).toContain("D1");
  });

  it("draft_message de primeiro contato mostra o aviso e o número", async () => {
    send.mockImplementation(async (cmd: any) =>
      cmd.cmd === "draft"
        ? { ok: true, result: { draftId: "D3", jid: cmd.jid, to: "Jaelyson M. (+55 85 9710-6819), sem conversa anterior", firstContact: true, text: cmd.text } }
        : { ok: true, result: {} },
    );
    const client = await connectClient();
    const out = textOf(await client.callTool({ name: "draft_message", arguments: { jid: "558597106819", text: "oi" } }));
    expect(out).toContain("Para: Jaelyson M. (+55 85 9710-6819), sem conversa anterior");
    expect(out).toContain("primeira mensagem para essa pessoa");
  });

  it("draft_document mostra destinatário, arquivo, tamanho, tipo e legenda, sem enviar", async () => {
    send.mockImplementation(async (cmd: any) =>
      cmd.cmd === "draft_document"
        ? {
            ok: true,
            result: { draftId: "D2", jid: cmd.jid, to: "Igor", path: "/Users/x/docs/cv.pdf", fileName: "cv.pdf", size: "1.5 KB", bytes: 1536, mimetype: "application/pdf", caption: "Segue o CV" },
          }
        : { ok: false, error: "?" },
    );
    const client = await connectClient();
    const res = await client.callTool({
      name: "draft_document",
      arguments: { jid: IGOR, path: "/tmp/cv.pdf", caption: "Segue o CV" },
    });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ cmd: "draft_document", jid: IGOR, path: "/tmp/cv.pdf", caption: "Segue o CV" }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ cmd: "confirm" }));
    const t = textOf(res);
    for (const piece of ["nada foi enviado", "Igor", "Caminho: /Users/x/docs/cv.pdf", "Nome para o destinatário: cv.pdf", "1.5 KB", "application/pdf", "Segue o CV", "D2"]) {
      expect(t).toContain(piece);
    }
  });

  it("confirm_send manda só o draftId ao daemon", async () => {
    const client = await connectClient();
    await client.callTool({ name: "confirm_send", arguments: { draftId: "D1" } });
    expect(send).toHaveBeenCalledWith({ cmd: "confirm", draftId: "D1" });
  });

  it("draft_image está exposto, mostra a imagem e não confirma o envio", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-preview-"));
    const path = join(dir, "foto.png");
    writeFileSync(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    send.mockImplementation(async (cmd: any) => cmd.cmd === "draft_image"
      ? { ok: true, result: { draftId: "IMG1", jid: IGOR, to: "Igor", path, size: "1 KB", bytes: 1024, mimetype: "image/png", caption: "Foto" } }
      : { ok: false, error: "?" });
    const client = await connectClient();
    const result = await client.callTool({ name: "draft_image", arguments: { jid: IGOR, path, caption: "Foto" } });
    rmSync(dir, { recursive: true, force: true });
    const out = textOf(result);
    expect(result.content[0].type).toBe("image");
    expect(send).toHaveBeenCalledWith({ cmd: "draft_image", jid: IGOR, path, caption: "Foto" });
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ cmd: "confirm" }));
    for (const piece of ["Igor", path, "Foto", "IMG1"]) expect(out).toContain(piece);
  });

  it("o schema de confirm_send não aceita texto", async () => {
    const client = await connectClient();
    const tool = (await client.listTools()).tools.find((t) => t.name === "confirm_send")!;
    expect(Object.keys((tool.inputSchema as any).properties ?? {})).toEqual(["draftId"]);
  });

  it("erro do daemon vira mensagem legível, não exceção", async () => {
    send = vi.fn(async () => ({ ok: false, error: "daemon fora do ar" }));
    const client = await connectClient();
    const res = await client.callTool({ name: "confirm_send", arguments: { draftId: "X" } });
    expect(textOf(res)).toContain("daemon fora do ar");
  });

  it("backfill_chat repassa jid e páginas", async () => {
    const client = await connectClient();
    await client.callTool({ name: "backfill_chat", arguments: { jid: IGOR, pages: 3 } });
    expect(send).toHaveBeenCalledWith({ cmd: "backfill", jid: IGOR, pages: 3 });
  });
});

describe("transcribe_audio", () => {
  it("repassa jid, msgId e force ao daemon", async () => {
    const sent: any[] = [];
    const client = await connectWith(async (cmd: any) => {
      sent.push(cmd);
      return { ok: true, result: { state: "done", text: "abacaxi" } };
    });
    const out = textOf(
      await client.callTool({ name: "transcribe_audio", arguments: { jid: IGOR, msgId: "A1", force: true } }),
    );
    expect(sent[0]).toEqual({ cmd: "transcribe", jid: IGOR, msgId: "A1", force: true });
    expect(out).toContain("(áudio, transcrito) abacaxi");
  });

  it("force é opcional e vira false", async () => {
    const sent: any[] = [];
    const client = await connectWith(async (cmd: any) => {
      sent.push(cmd);
      return { ok: true, result: { state: "done", text: "x" } };
    });
    await client.callTool({ name: "transcribe_audio", arguments: { jid: IGOR, msgId: "A1" } });
    expect(sent[0].force).toBe(false);
  });

  it("áudio sem fala não vira linha vazia", async () => {
    const client = await connectWith(async () => ({ ok: true, result: { state: "done", text: "" } }));
    const out = textOf(await client.callTool({ name: "transcribe_audio", arguments: { jid: IGOR, msgId: "A1" } }));
    expect(out).toContain("sem fala reconhecida");
  });

  it("ainda em andamento diz para reler, não mente dizendo que falhou", async () => {
    const client = await connectWith(async () => ({ ok: true, result: { state: "running" } }));
    const out = textOf(await client.callTool({ name: "transcribe_audio", arguments: { jid: IGOR, msgId: "A1" } }));
    expect(out).toContain("Ainda transcrevendo");
  });

  it("a recusa do daemon chega como texto legível, não como stack trace", async () => {
    const client = await connectWith(async () => ({
      ok: false,
      error: "esse áudio é anterior à transcrição automática, então o daemon não guardou a mídia dele.",
    }));
    const out = textOf(await client.callTool({ name: "transcribe_audio", arguments: { jid: IGOR, msgId: "OLD" } }));
    expect(out).toContain("anterior à transcrição automática");
  });
});

describe("download_document", () => {
  it("devolve o caminho salvo", async () => {
    const client = await connectWith(async (cmd) => {
      expect(cmd).toEqual({ cmd: "download_document", jid: IGOR, msgId: "D1" });
      return { ok: true, result: { path: "/x/D1_a.pdf", mimetype: "application/pdf", bytes: 2048, fileName: "a.pdf" } };
    });
    const res: any = await client.callTool({ name: "download_document", arguments: { jid: IGOR, msgId: "D1" } });
    expect(textOf(res)).toContain("/x/D1_a.pdf");
  });

  it("repassa a recusa do daemon", async () => {
    const client = await connectWith(async () => ({ ok: false, error: "essa mensagem não é um documento (é text)." }));
    const res: any = await client.callTool({ name: "download_document", arguments: { jid: IGOR, msgId: "T1" } });
    expect(textOf(res)).toContain("não é um documento");
  });
});

describe("download_image", () => {
  it("devolve a imagem para o modelo ver e diz onde salvou", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const file = join(mkdtempSync(join(tmpdir(), "wa-img-")), "I1.jpg");
    writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff]));
    const client = await connectWith(async (cmd) => {
      expect(cmd).toEqual({ cmd: "download_image", jid: IGOR, msgId: "I1" });
      return { ok: true, result: { path: file, mimetype: "image/jpeg", bytes: 3 } };
    });
    const res: any = await client.callTool({ name: "download_image", arguments: { jid: IGOR, msgId: "I1" } });
    expect(res.content[0]).toEqual({ type: "image", data: "/9j/", mimeType: "image/jpeg" });
    expect(res.content[1].text).toContain(file);
  });

  it("repassa a recusa do daemon como texto", async () => {
    const client = await connectWith(async () => ({ ok: false, error: "essa mensagem não é uma imagem (é text)." }));
    const res: any = await client.callTool({ name: "download_image", arguments: { jid: IGOR, msgId: "T1" } });
    expect(textOf(res)).toContain("não é uma imagem");
  });
});
