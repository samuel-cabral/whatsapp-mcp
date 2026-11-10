import { aliasesOf, canonicalJid } from "../mcp/queries.js";
import type { DB } from "../shared/migrations.js";
import { isGroupJid, normalizeJid } from "../shared/jid.js";

/** Confirma no WhatsApp que um número existe. undefined = a consulta não respondeu. */
export type NumberLookup = (phone: string) => Promise<{ jid: string; exists: boolean } | undefined>;

export type Recipient =
  | { ok: true; jid: string; name: string | null; firstContact: boolean; to: string }
  | { ok: false; error: string };

/** Nome só pelo que o banco sabe de chats, pela agenda ou pelo nome que a pessoa escolheu. */
function chatName(db: DB, aliases: string): string | null | undefined {
  const row = db
    .prepare(`
      SELECT COALESCE(c.name, ct.name, ct.push_name) AS name
        FROM chats c
        LEFT JOIN contacts ct ON ct.jid = c.jid
       WHERE c.jid IN (SELECT value FROM json_each(?))
       ORDER BY (COALESCE(c.name, ct.name, ct.push_name) IS NOT NULL) DESC
       LIMIT 1
    `)
    .get(aliases) as { name: string | null } | undefined;
  return row ? row.name : undefined;
}

/** Existe linha de contato (agenda ou push name) sob algum alias da pessoa? */
function contactInfo(db: DB, aliases: string): { known: boolean; name: string | null } {
  const row = db
    .prepare(`
      SELECT COALESCE(name, push_name) AS name
        FROM contacts
       WHERE jid IN (SELECT value FROM json_each(?))
       ORDER BY (COALESCE(name, push_name) IS NOT NULL) DESC
       LIMIT 1
    `)
    .get(aliases) as { name: string | null } | undefined;
  return { known: row !== undefined, name: row?.name ?? null };
}

/** "+55 85 98211-7065" para números brasileiros; "+<dígitos>" para o resto. */
export function formatPhone(digits: string): string {
  const br = /^55(\d{2})(9?\d{4})(\d{4})$/.exec(digits);
  if (br) return `+55 ${br[1]} ${br[2]}-${br[3]}`;
  return `+${digits}`;
}

/** Aceita só dígitos com DDI, com "+", espaços, hífens e parênteses soltos. */
function phoneFromRaw(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\+/, "").replace(/[\s\-().]/g, "");
  return /^[1-9]\d{9,14}$/.test(cleaned) ? cleaned : null;
}

/**
 * Quem pode receber um rascunho.
 *
 * Caminho antigo, intacto: o jid (ou algum alias dele) já tem conversa no banco. Daí em
 * diante é só gente sem conversa: grupo desconhecido continua recusado, e uma pessoa só
 * entra se o WhatsApp confirmar o número com onWhatsApp, e o jid usado é o que ele devolve.
 */
export async function resolveRecipient(
  db: DB,
  rawJid: string,
  lookup: NumberLookup | undefined,
): Promise<Recipient> {
  const input = rawJid.trim();
  const bare = !input.includes("@");
  const digits = bare ? phoneFromRaw(input) : null;
  if (bare && !digits) {
    return {
      ok: false,
      error: `jid desconhecido: ${rawJid}. Use get_contact para achar o destinatário certo, ou passe o número com código do país (só dígitos).`,
    };
  }
  const jid = bare ? `${digits}@s.whatsapp.net` : normalizeJid(input);

  // Caminho antigo: conversa existente, resposta idêntica à de sempre.
  const existing = chatName(db, JSON.stringify(aliasesOf(db, jid)));
  if (existing !== undefined) {
    return { ok: true, jid, name: existing, firstContact: false, to: existing ?? jid };
  }

  const unknown = (extra = ""): Recipient => ({
    ok: false,
    error: `jid desconhecido: ${rawJid}. Use get_contact para achar o destinatário certo.${extra}`,
  });

  if (isGroupJid(jid)) return unknown();
  if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) return unknown();

  const aliases = aliasesOf(db, jid);
  const contact = contactInfo(db, JSON.stringify(aliases));
  const pn = canonicalJid(db, jid);

  if (!pn.endsWith("@s.whatsapp.net")) {
    // Um lid sem número conhecido não tem como ser conferido no WhatsApp.
    return unknown(" O contato só é conhecido pelo lid, sem número para conferir; passe o número com código do país.");
  }
  const phone = pn.split("@")[0];
  if (!lookup) {
    return { ok: false, error: "não foi possível conferir o número no WhatsApp neste daemon; nada foi preparado." };
  }
  let found: Awaited<ReturnType<NumberLookup>>;
  try {
    found = await lookup(phone);
  } catch (err) {
    return {
      ok: false,
      error: `não consegui conferir o número ${formatPhone(phone)} no WhatsApp (${err instanceof Error ? err.message : String(err)}). Tente de novo.`,
    };
  }
  if (!found) {
    return { ok: false, error: `o WhatsApp não respondeu à conferência do número ${formatPhone(phone)}. Tente de novo.` };
  }
  if (!found.exists) {
    return { ok: false, error: `o número ${formatPhone(phone)} não tem WhatsApp. Nada foi preparado.` };
  }

  const resolved = normalizeJid(found.jid);
  if (!resolved.endsWith("@s.whatsapp.net") && !resolved.endsWith("@lid")) {
    return { ok: false, error: `o WhatsApp devolveu um endereço inesperado para ${formatPhone(phone)}. Nada foi preparado.` };
  }
  const shown = formatPhone(resolved.endsWith("@lid") ? phone : resolved.split("@")[0]);
  const name = contact.name;
  return {
    ok: true,
    jid: resolved,
    name,
    firstContact: true,
    to: `${name ? `${name} (${shown})` : shown}, sem conversa anterior`,
  };
}
