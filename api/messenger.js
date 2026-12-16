// Receptor de mensajes de Messenger (webhook de la app de Meta "CRM Asistente RE").
// GET: verificación del webhook. POST: mensajes entrantes → se reenvían a Make,
// que los guarda en el almacén que lee el CRM. Se guarda un registro breve para diagnóstico.
const { redis, configured } = require("./_redis");

// Se configuran en Vercel → Settings → Environment Variables (no van en el código)
const VERIFY_TOKEN = process.env.MESSENGER_VERIFY_TOKEN || "";
const MAKE_HOOK = process.env.MAKE_MESSENGER_HOOK || "";
const LOG_KEY = "pda:msgr:log";

async function log(entry) {
  if (!configured()) return;
  try {
    await redis(["LPUSH", LOG_KEY, JSON.stringify(Object.assign({ t: new Date().toISOString() }, entry))]);
    await redis(["LTRIM", LOG_KEY, "0", "49"]);
  } catch (e) {}
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const q = req.query || {};

  if (req.method === "GET") {
    // Verificación de Meta
    if (q["hub.mode"] === "subscribe") {
      const ok = Boolean(VERIFY_TOKEN) && q["hub.verify_token"] === VERIFY_TOKEN;
      await log({ tipo: "verificacion", ok });
      if (ok) { res.setHeader("Content-Type", "text/plain"); return res.status(200).send(String(q["hub.challenge"] || "")); }
      return res.status(403).send("token_incorrecto");
    }
    // Diagnóstico (solo con el token)
    if (VERIFY_TOKEN && q.diag === VERIFY_TOKEN && configured()) {
      const items = (await redis(["LRANGE", LOG_KEY, "0", "49"])) || [];
      return res.status(200).json(items.map(x => { try { return JSON.parse(x); } catch (e) { return x; } }));
    }
    return res.status(200).json({ ok: true, servicio: "messenger" });
  }

  if (req.method !== "POST") { res.setHeader("Allow", "GET, POST"); return res.status(405).end(); }

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};

  const registros = [];
  (body.entry || []).forEach(en => {
    (en.messaging || []).concat(en.standby || []).forEach(ev => {
      const m = ev.message;
      if (!m || m.is_echo || !ev.sender || !ev.sender.id) return;
      const adj = (m.attachments || []).map(a => a && a.payload && a.payload.url).filter(Boolean)[0] || "";
      registros.push({
        key: String(m.mid || (ev.sender.id + "-" + ev.timestamp)).replace(/[^\w.-]/g, "_").slice(0, 120),
        canal: "Messenger",
        remitente: String(ev.sender.id),
        nombre: "",
        texto: String(m.text || (adj ? "(Envió un archivo)" : "")).slice(0, 2000),
        adjunto: adj,
        fecha: String(ev.timestamp || Date.now())
      });
    });
  });

  let enviados = 0, fallos = 0;
  for (const r of registros) {
    if (!MAKE_HOOK) { fallos++; continue; }
    try {
      const resp = await fetch(MAKE_HOOK, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(r) });
      if (resp.ok) enviados++; else fallos++;
    } catch (e) { fallos++; }
  }
  await log({ tipo: "evento", objeto: body.object || "", entradas: (body.entry || []).length, mensajes: registros.length, enviados, fallos });
  return res.status(200).send("EVENT_RECEIVED");
};
