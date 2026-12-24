/**********************************************************************
 *  PORTAL DE DOCUMENTOS · Revisión automática de Gmail
 *  Corre sola cada pocas horas en los servidores de Google (gratis).
 *  Lee los correos con adjuntos de ESTA cuenta, abre los ZIP, lee el
 *  contenido (PDF, Excel, Word, XML), reconoce la empresa, importa al
 *  portal y deja en el panel lo que no pudo reconocer.
 *
 *  INSTALACIÓN (una sola vez por cuenta de Gmail):
 *   1. En el menú izquierdo: Servicios (+) → "Drive API" → Agregar.
 *   2. Arriba elige la función "instalar" y pulsa ▶ Ejecutar. Autoriza.
 *  Para detenerla: ejecuta "desinstalar".
 **********************************************************************/
const CFG = {
  apiKey: "__APIKEY__",
  proyecto: "__PROYECTO__",
  usuario: "__USUARIO__",          // usuario del panel con el que se importa
  contrasena: "__PASS__",
  linkPanel: "__PANEL__",
  cadaMinutos: 30,                 // cada cuántos minutos revisa (Google solo permite 1, 5, 10, 15 o 30)
  diasPrimeraVez: 7,               // la primera vez revisa los últimos N días
  maxArchivosPorVuelta: 40,        // para no pasar el límite de 6 minutos de Google
  maxMB: 10,
  etiqueta: "Portal de Documentos" // etiqueta que se pone en Gmail a lo procesado
};

/* ===================== Instalar / desinstalar ===================== */
function instalar() {
  desinstalar();
  ScriptApp.newTrigger("revisar").timeBased().everyMinutes(CFG.cadaMinutos).create();
  etiquetaGmail_();
  token_(true); // valida usuario y contraseña
  Logger.log("✓ Instalado. Revisará esta cuenta cada " + CFG.cadaMinutos + " min. Primera revisión ahora…");
  revisar();
}
function desinstalar() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === "revisar").forEach(t => ScriptApp.deleteTrigger(t));
  Logger.log("Revisión automática detenida.");
}

/* ===================== Revisión ===================== */
function revisar() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  const inicio = Date.now(), cuenta = Session.getEffectiveUser().getEmail().toLowerCase();
  const props = PropertiesService.getScriptProperties();
  const resumen = { importados: {}, pendientes: 0, ocultos: 0, errores: [] };
  try {
    const empresas = listar_("empresas").filter(e => e.activo);
    const general = (leer_("ajustes/general") || {}).checklist || [];
    const gcfg = leer_("gmail/config") || {};
    const ctx = { empresas, general, bloqueados: gcfg.bloqueados || [], cuenta };

    const desde = Number(props.getProperty("desde")) || Math.floor((Date.now() - CFG.diasPrimeraVez * 864e5) / 1000);
    const q = "has:attachment after:" + desde + " -in:sent -in:chats -category:promotions -category:social -category:forums";
    const hilos = GmailApp.search(q, 0, 100);
    const msgs = [];
    hilos.forEach(h => h.getMessages().forEach(m => { if (m.getDate().getTime() / 1000 >= desde - 60) msgs.push(m); }));
    msgs.sort((a, b) => a.getDate() - b.getDate());

    let archivos = 0, ultimaFecha = desde, cortado = false;
    for (const m of msgs) {
      if (Date.now() - inicio > 4.5 * 60000 || archivos >= CFG.maxArchivosPorVuelta) { cortado = true; break; }
      const id = m.getId(), vid = vistoId_(cuenta, id);
      if (leer_("gmail/config/vistos/" + vid)) { ultimaFecha = Math.max(ultimaFecha, Math.floor(m.getDate().getTime() / 1000)); continue; }
      try {
        const n = procesarCorreo_(m, ctx, resumen);
        archivos += n;
        crear_("gmail/config/vistos", vid, { cuenta, msgId: id, fecha: new Date(), auto: true });
        m.getThread().addLabel(etiquetaGmail_());
      } catch (e) { resumen.errores.push(e.message); Logger.log(e.stack); }
      ultimaFecha = Math.max(ultimaFecha, Math.floor(m.getDate().getTime() / 1000));
    }
    if (!cortado) props.setProperty("desde", String(ultimaFecha));
    else props.setProperty("desde", String(ultimaFecha)); // la siguiente vuelta sigue donde se quedó

    const imp = Object.values(resumen.importados).reduce((a, b) => a + b, 0);
    actualizar_("gmail/config", ["auto"], { auto: { [claveCampo_(cuenta)]: {
      cuenta, ultima: new Date(), importados: imp, pendientes: resumen.pendientes, ocultos: resumen.ocultos, errores: resumen.errores.slice(0, 3).join(" · ") } } }, "auto.`" + claveCampo_(cuenta) + "`");
    if (imp || resumen.pendientes) avisarTelegram_(cuenta, resumen);
    Logger.log("Importados: " + JSON.stringify(resumen.importados) + " · Por revisar: " + resumen.pendientes + " · Ocultos: " + resumen.ocultos + (cortado ? " · (continúa en la siguiente vuelta)" : ""));
  } finally { lock.releaseLock(); }
}

function procesarCorreo_(m, ctx, resumen) {
  const deTxt = m.getFrom(), de = ((deTxt.match(/<([^>]+)>/) || [])[1] || deTxt).trim().toLowerCase();
  const base = { cuenta: ctx.cuenta, msgId: m.getId(), de, deNombre: deTxt.replace(/<[^>]+>/, "").replace(/"/g, "").trim(),
    asunto: m.getSubject() || "", fechaCorreo: m.getDate() };
  const adj = m.getAttachments({ includeInlineImages: false, includeAttachments: true })
    .filter(a => !(/^image\//.test(a.getContentType()) && a.getSize() < 25000));
  if (!adj.length) return 0;
  const conocido = deEmpresa_(de, ctx);
  if (!conocido && bloqueado_(de, base.deNombre, ctx)) { resumen.ocultos++; return 0; }
  const tieneXmlZip = adj.some(a => /\.(xml|zip)$/i.test(a.getName()) || /zip/.test(a.getContentType()));
  if (!conocido && !tieneXmlZip && esPubli_(de, m)) { resumen.ocultos++; return 0; }

  // Expandir ZIP y analizar cada archivo
  const items = [];
  adj.forEach(a => {
    if (/\.zip$/i.test(a.getName()) || /zip/.test(a.getContentType())) {
      try {
        const dentro = expandirZip_(a, a.getName(), 0).map(x => analizar_(Object.assign({}, base, x), ctx));
        if (dentro.some(x => (x.ruta || "").indexOf("/") >= 0)) {
          // ZIP con una CARPETA: se guarda completo (el .zip tal cual) para que tú decidas qué hacer con él
          const c = analizar_(Object.assign({}, base, { nombre: a.getName(), blob: a.copyBlob(), texto: dentro.map(x => x.texto || "").join("\n").slice(0, 30000), esCarpeta: true }), ctx);
          const emps = dentro.filter(x => x.empId).map(x => x.empId).filter((v, i, l) => l.indexOf(v) === i);
          if (!c.empId && emps.length === 1) { const d = dentro.find(x => x.empId); c.empId = d.empId; c.empNombre = d.empNombre; c.por = "contenido de la carpeta"; c.categoria = d.categoria; }
          items.push(c);
        } else dentro.forEach(x => items.push(x));
      }
      catch (e) { items.push(Object.assign({}, base, { nombre: a.getName(), blob: a.copyBlob(), error: "ZIP dañado o con contraseña" })); }
    } else if (TIPOS[ext_(a.getName())]) items.push(analizar_(Object.assign({}, base, { nombre: a.getName(), blob: a.copyBlob() }), ctx));
  });
  heredar_(items, ctx);
  // Si no se reconoció la empresa: si el remitente no es publicidad, queda "por revisar" en el panel para elegirla
  // (al elegirla ahí con "Recordar remitente", la próxima vez ya se clasifica sola)
  if (!items.some(x => x.empId) && (conocido === false) && esPubli_(de, m) && !tieneXmlZip) { resumen.ocultos++; return items.length; }

  items.forEach(x => {
    if (x.error || x.blob.getBytes().length > CFG.maxMB * 1048576) return;
    if (x.empId) {
      if (subirArchivo_(x)) resumen.importados[x.empNombre] = (resumen.importados[x.empNombre] || 0) + 1;
    } else { guardarEntrada_(x); resumen.pendientes++; }
  });
  return items.length;
}

/* ===================== Lectura de archivos ===================== */
const TIPOS = { zip: "application/zip", pdf: "application/pdf", xml: "text/xml", csv: "text/csv", txt: "text/plain", xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", heic: "image/heic", webp: "image/webp" };
const ext_ = n => (String(n).split(".").pop() || "").toLowerCase();

function expandirZip_(blob, nombreZip, nivel) {
  const out = [];
  const b = blob.copyBlob(); b.setContentType("application/zip");
  Utilities.unzip(b).forEach(f => {
    const ruta = f.getName(); if (/(^|\/)(__MACOSX|\.)/.test(ruta)) return;
    const nombre = ruta.split("/").pop(); if (!nombre) return;
    if (ext_(nombre) === "zip" && nivel < 2) { expandirZip_(f, nombre, nivel + 1).forEach(x => out.push(Object.assign(x, { ruta: ruta + "/" + x.ruta }))); return; }
    if (!TIPOS[ext_(nombre)]) return;
    f.setName(nombre); f.setContentType(TIPOS[ext_(nombre)]);
    out.push({ nombre, ruta, blob: f, zip: nombreZip });
  });
  return out;
}

// Texto del archivo. PDF y Word se convierten temporalmente en Google Docs (con OCR); Excel en Google Sheets.
function textoDe_(x) {
  const e = ext_(x.nombre);
  try {
    if (["xml", "csv", "txt"].indexOf(e) >= 0) return x.blob.getDataAsString("UTF-8").slice(0, 300000);
    if (["pdf", "docx", "doc"].indexOf(e) >= 0) {
      const f = Drive.Files.create({ name: "tmp-portal-" + x.nombre, mimeType: MimeType.GOOGLE_DOCS }, x.blob, { ocrLanguage: "es", fields: "id" });
      try { return DocumentApp.openById(f.id).getBody().getText().slice(0, 40000); } finally { Drive.Files.remove(f.id); }
    }
    if (["xlsx", "xls"].indexOf(e) >= 0) {
      const f = Drive.Files.create({ name: "tmp-portal-" + x.nombre, mimeType: MimeType.GOOGLE_SHEETS }, x.blob, { fields: "id" });
      try {
        return SpreadsheetApp.openById(f.id).getSheets().slice(0, 4).map(s => {
          const r = s.getDataRange(); const v = s.getRange(1, 1, Math.min(r.getNumRows(), 300), Math.min(r.getNumColumns(), 30)).getDisplayValues();
          return v.map(f => f.join(" ")).join("\n");
        }).join("\n").slice(0, 40000);
      } finally { Drive.Files.remove(f.id); }
    }
  } catch (err) { Logger.log("No se pudo leer " + x.nombre + ": " + err.message); }
  return "";
}

function leerCfdi_(txt) {
  if (!/Comprobante/.test(txt)) return null;
  const g = re => (txt.match(re) || [])[1] || "";
  return { fecha: g(/\sFecha="([^"]+)"/), tipo: g(/TipoDeComprobante="(\w)"/),
    emisor: g(/<[^>]*:?Emisor\b[^>]*\sRfc="([^"]+)"/i).toUpperCase(), receptor: g(/<[^>]*:?Receptor\b[^>]*\sRfc="([^"]+)"/i).toUpperCase() };
}

/* ===================== Clasificación (mismas reglas que el panel) ===================== */
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const MES_CORTO = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const BASE_CK = ["Estados de cuenta", "Facturas emitidas", "Facturas recibidas", "Nómina", "Otros"];
const norm_ = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const sinSoc_ = n => norm_(n).replace(/[.,]/g, " ").replace(/\b(s ?a|s ?c|s ?de ?r ?l|de|c ?v|sapi|sas|cv|rl)\b/g, " ").replace(/\s+/g, " ").trim();
const esOtros_ = x => /^otro/i.test(x || "");
const checklist_ = (e, general) => (e && e.checklist && e.checklist.length) ? e.checklist : (general.length ? general : BASE_CK);
const opciones_ = l => l.some(esOtros_) ? l : l.concat(["Otros"]);
const claveMes_ = d => d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2);

function analizar_(r, ctx) {
  if (!r.error && ["pdf", "xlsx", "xls", "csv", "txt", "docx", "doc", "xml"].indexOf(ext_(r.nombre)) >= 0) r.texto = textoDe_(r);
  r.cfdi = ext_(r.nombre) === "xml" ? leerCfdi_(r.texto || "") : null;
  const emp = empresaDe_(r, ctx);
  r.empId = emp ? emp.e.id : ""; r.empNombre = emp ? emp.e.nombre : ""; r.por = emp ? emp.por : "";
  const ref = r.fechaCorreo;
  r.periodo = (r.cfdi && /^\d{4}-\d\d/.test(r.cfdi.fecha) ? r.cfdi.fecha.slice(0, 7) : null)
    || periodo_((r.ruta || r.nombre) + " " + (r.zip || ""), ref) || periodo_((r.texto || "").slice(0, 3000), ref) || periodo_(r.asunto, ref)
    || (() => { const d = new Date(ref); d.setDate(1); d.setMonth(d.getMonth() - 1); return claveMes_(d); })();
  r.categoria = emp ? categoria_(checklist_(emp.e, ctx.general), r, emp.e) : "";
  return r;
}
function porContenido_(texto, ctx) {
  if (!texto || texto.length < 20) return null;
  const T = texto.toUpperCase(), Tj = T.replace(/[\s-]/g, ""), n = " " + norm_(texto).replace(/[^a-z0-9& ]/g, " ").replace(/\s+/g, " ") + " ";
  const pts = [];
  ctx.empresas.forEach(e => {
    let p = 0; const por = [];
    if (e.rfc && e.rfc.length >= 12 && Tj.indexOf(e.rfc.toUpperCase()) >= 0) { p += 10; por.push("RFC"); }
    if ((e.regPatronal || []).some(x => x.length >= 8 && Tj.indexOf(x) >= 0)) { p += 10; por.push("registro patronal"); }
    if ((e.cuentas || []).some(x => x.length >= 6 && Tj.indexOf(x) >= 0)) { p += 8; por.push("cuenta bancaria"); }
    const nom = sinSoc_(e.nombre); if (nom.length >= 4 && n.indexOf(" " + nom + " ") >= 0) { p += 6; por.push("nombre"); }
    if ((e.alias || []).some(a => { a = sinSoc_(a); return a.length >= 4 && n.indexOf(" " + a + " ") >= 0; })) { p += 5; por.push("otro nombre"); }
    if (p) pts.push({ e, p, por: por.join(" + ") });
  });
  pts.sort((a, b) => b.p - a.p);
  if (!pts.length) return null;
  if (pts[1] && pts[1].p === pts[0].p) return { posibles: pts.filter(x => x.p === pts[0].p).map(x => x.e.nombre) };
  return { e: pts[0].e, por: "contenido (" + pts[0].por + ")" };
}
function empresaDe_(r, ctx) {
  const L = ctx.empresas;
  if (r.cfdi) { const e = L.find(e => e.rfc && (e.rfc.toUpperCase() === r.cfdi.receptor || e.rfc.toUpperCase() === r.cfdi.emisor)); if (e) return { e, por: "RFC del XML" }; }
  const c = porContenido_(r.texto, ctx);
  if (c && c.e) return c; if (c && c.posibles) r.posibles = c.posibles;
  if (r.ruta) { const f = porContenido_(r.ruta.replace(/[\/_.-]/g, " ") + " " + r.ruta, ctx); if (f && f.e) return { e: f.e, por: "carpeta o nombre del archivo" }; }
  const dom = "@" + (r.de.split("@")[1] || "");
  let e = L.find(e => (e.correos || []).some(x => norm_(x) === r.de)); if (e) return { e, por: "remitente" };
  e = L.find(e => (e.correos || []).some(x => norm_(x) === dom)); if (e) return { e, por: "dominio" };
  const t = porContenido_(r.asunto + " " + r.nombre + " " + (r.zip || "") + " " + r.deNombre + " " + r.asunto, ctx);
  if (t && t.e) return { e: t.e, por: "asunto o nombre del archivo" };
  // Otros nombres cortos (siglas, "RIO"): palabra completa en asunto, remitente y nombre del archivo
  const tp = " " + norm_(r.asunto + " " + r.nombre + " " + (r.zip || "") + " " + r.deNombre).replace(/[^a-z0-9& ]/g, " ").replace(/\s+/g, " ") + " ";
  const ea = L.find(e => (e.alias || []).some(al => { al = sinSoc_(al); return al.length >= 3 && tp.indexOf(" " + al + " ") >= 0; }));
  if (ea) return { e: ea, por: "otro nombre" };
  return null;
}
function heredar_(items, ctx) {
  const carpeta = x => (x.zip || "") + "|" + (x.ruta || "").split("/").slice(0, -1).join("/");
  const poner = (x, ref, por) => {
    const e = ctx.empresas.find(e => e.id === ref.empId);
    x.empId = ref.empId; x.empNombre = ref.empNombre; x.por = por; x.categoria = categoria_(checklist_(e, ctx.general), x, e);
  };
  items.filter(x => !x.empId && (x.ruta || "").indexOf("/") >= 0).forEach(x => {
    const ref = items.filter(y => y.empId && carpeta(y) === carpeta(x));
    if (ref.length && ref.every(y => y.empId === ref[0].empId)) poner(x, ref[0], "misma carpeta del ZIP");
  });
  const con = items.filter(y => y.empId);
  if (con.length && con.every(y => y.empId === con[0].empId)) items.filter(x => !x.empId).forEach(x => poner(x, con[0], "mismo correo"));
}
function periodo_(t, ref) {
  const s = norm_(t);
  let m = s.match(/(20\d\d)[-_. /]?(0[1-9]|1[0-2])(?!\d)/); if (m) return m[1] + "-" + m[2];
  m = s.match(/(?<!\d)(0[1-9]|1[0-2])[-_. /](20\d\d)/); if (m) return m[2] + "-" + m[1];
  for (let i = 0; i < 12; i++) {
    const r = new RegExp("\\b(" + MESES[i] + "|" + MES_CORTO[i] + ")\\b[^\\d]{0,6}(20\\d\\d|\\d\\d)?").exec(s);
    if (r) { const y = r[2] ? (r[2].length === 2 ? "20" + r[2] : r[2]) : String(ref.getFullYear() - (i > ref.getMonth() ? 1 : 0)); return y + "-" + ("0" + (i + 1)).slice(-2); }
  }
  return null;
}
function pistas_(texto) {
  const t = norm_(texto).slice(0, 15000), out = [];
  if (/estado de cuenta|saldo anterior|saldo inicial|resumen de movimientos/.test(t)) out.push("estado de cuenta");
  if (/sipare|cuotas obrero|registro patronal|imss|infonavit|\bsua\b/.test(t)) out.push("imss sua sipare");
  if (/recibo de nomina|percepciones|deducciones/.test(t)) out.push("nomina");
  if (/declaracion|acuse de recibo|opinion de cumplimiento/.test(t)) out.push("declaracion acuse sat");
  return out.join(" ");
}
function categoria_(lista, r, emp) {
  const t = norm_(r.asunto + " " + (r.ruta || r.nombre) + " " + (r.zip || "") + " " + pistas_(r.texto || "")), cfdi = r.cfdi;
  const de = re => lista.find(x => !esOtros_(x) && re.test(norm_(x)));
  if (cfdi) {
    if (cfdi.tipo === "N" || /nomina/.test(t)) { const n = de(/nomin/); if (n) return n; }
    const rfc = (emp && emp.rfc || "").toUpperCase();
    if (rfc && cfdi.emisor === rfc) { const e = de(/emitid|venta|ingreso/); if (e) return e; }
    if (rfc && cfdi.receptor === rfc) { const x = de(/recibid|compra|gasto|proveedor/); if (x) return x; }
    const f = de(/factur|xml|cfdi/); if (f) return f;
  }
  if (/estado.?de.?cuenta|edo\.? ?de ?cta|edo\.? ?cta|edocta|estadocuenta|statement/.test(t)) { const e = de(/estado|banco|cuenta/); if (e) return e; }
  if (/nomina|recibo.?de.?nomina|lista.?de.?raya/.test(t)) { const n = de(/nomin/); if (n) return n; }
  if (/imss|sua|idse|infonavit|sipare/.test(t)) { const n = de(/imss|sua|seguro/); if (n) return n; }
  if (/declaraci|acuse|opinion.?de.?cumpl|sat\b/.test(t)) { const n = de(/declara|acuse|sat|impuesto/); if (n) return n; }
  const g = lista.find(x => !esOtros_(x) && norm_(x).split(/\W+/).filter(w => w.length > 3).every(w => t.indexOf(w.slice(0, -1)) >= 0));
  return g || opciones_(lista).find(esOtros_);
}

/* ===================== Filtros ===================== */
const APPS = ["facebookmail.com", "facebook.com", "instagram.com", "linkedin.com", "twitter.com", "x.com", "tiktok.com", "pinterest.com",
  "uber.com", "didiglobal.com", "didi.com", "rappi.com", "cabify.com", "mercadolibre.com", "mercadolibre.com.mx", "mercadopago.com",
  "amazon.com", "amazon.com.mx", "aliexpress.com", "shein.com", "temu.com", "ebay.com", "walmart.com.mx", "liverpool.com.mx", "coppel.com",
  "google.com", "youtube.com", "apple.com", "icloud.com", "microsoft.com", "netflix.com", "spotify.com", "paypal.com", "airbnb.com",
  "booking.com", "despegar.com", "canva.com", "zoom.us", "slack.com", "notion.so", "github.com", "mailchimp.com", "hubspot.com"];
const PUBLI = /(^|[._+-])(no-?reply|noreply|donotreply|do-?not-?reply|no-?responder|noresponder|notificaciones|notificacion|notifications?|notify|alertas?|alerts?|newsletters?|boletin(es)?|marketing|promo(ciones|cion|s)?|ofertas|news|mailer-daemon|postmaster|bounces?)([._+-]|$)/;
function deEmpresa_(de, ctx) { const dom = "@" + (de.split("@")[1] || ""); return ctx.empresas.some(e => (e.correos || []).some(c => norm_(c) === de || norm_(c) === dom)); }
function bloqueado_(de, nombre, ctx) {
  const t = norm_(de + " " + nombre), dom = "@" + (de.split("@")[1] || "");
  return ctx.bloqueados.some(b => { b = norm_(b).trim(); return b && (b === de || (b[0] === "@" && dom.slice(-b.length) === b) || (b.indexOf("@") < 0 && t.indexOf(b) >= 0)); });
}
function esPubli_(de, m) {
  const p = de.split("@"), local = p[0], dom = p[1] || "";
  if (APPS.some(d => dom === d || dom.slice(-d.length - 1) === "." + d)) return true;
  if (PUBLI.test(local)) return true;
  return !!(m.getHeader("List-Unsubscribe") || /bulk|list/i.test(m.getHeader("Precedence") || ""));
}

/* ===================== Guardar en el portal ===================== */
function huella_(x) {
  const d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, x.cuenta + "|" + x.msgId + "|" + (x.zip || "") + "|" + x.nombre, Utilities.Charset.UTF_8);
  return "gm_" + d.slice(0, 12).map(b => ("0" + (b & 255).toString(16)).slice(-2)).join("");
}
function partes_(ruta, bytes) {
  const PARTE = 600000, n = Math.max(1, Math.ceil(bytes.length / PARTE));
  for (let i = 0; i < n; i++) crear_(ruta + "/partes", String(i), { d: Utilities.base64Encode(bytes.slice(i * PARTE, (i + 1) * PARTE)) });
  return n;
}
function nota_(x) { return ("📧 " + (x.deNombre || x.de) + " · " + (x.asunto || "(sin asunto)") + (x.zip ? " · de " + x.zip : "")).slice(0, 300); }
function subirArchivo_(x) {
  const id = huella_(x), ruta = "empresas/" + x.empId + "/archivos/" + id;
  if (leer_(ruta)) return false; // ya estaba
  const bytes = x.blob.getBytes();
  const n = partes_(ruta, bytes);
  crear_("empresas/" + x.empId + "/archivos", id, {
    nombre: x.nombre.slice(0, 200), tipo: TIPOS[ext_(x.nombre)] || "application/octet-stream", nota: nota_(x), fecha: new Date(),
    revisado: false, empresaId: x.empId, origen: "gmail", subidoPor: CFG.usuario.toLowerCase(), periodo: x.periodo, categoria: x.categoria,
    tamano: bytes.length, almacen: "fs", partes: n
  });
  return true;
}
// Lo que no se reconoció queda en el panel (pestaña Gmail) para elegir la empresa
function guardarEntrada_(x) {
  const id = huella_(x), ruta = "gmail/config/entrada/" + id;
  if (leer_(ruta)) return;
  const bytes = x.blob.getBytes();
  const n = partes_(ruta, bytes);
  crear_("gmail/config/entrada", id, {
    cuenta: x.cuenta, msgId: x.msgId, de: x.de, deNombre: x.deNombre, asunto: x.asunto, fecha: x.fechaCorreo,
    nombre: x.nombre, ruta: x.ruta || "", zip: x.zip || "", tamano: bytes.length, partes: n, posibles: x.posibles || [], creado: new Date()
  });
}
function avisarTelegram_(cuenta, r) {
  const av = leer_("ajustes/avisos") || {}, tg = av.telegram || {};
  if (!tg.token) return;
  const destinos = {};
  if (tg.activo && tg.chatId) destinos[tg.chatId] = 1;
  Object.keys(tg.chats || {}).forEach(k => { const c = tg.chats[k]; if (c && c.activo && c.chatId) destinos[c.chatId] = 1; });
  const imp = Object.keys(r.importados).map(k => "• " + k + ": " + r.importados[k]).join("\n");
  const texto = "🤖 Revisión automática de Gmail (" + cuenta + ")\n" + (imp ? "\nImportados:\n" + imp : "")
    + (r.pendientes ? "\n\n⚠️ " + r.pendientes + " por revisar (no se reconoció la empresa)" : "") + "\n\nAbrir el panel: " + CFG.linkPanel;
  Object.keys(destinos).forEach(chat => {
    try { UrlFetchApp.fetch("https://api.telegram.org/bot" + tg.token + "/sendMessage", { method: "post", contentType: "application/json",
      payload: JSON.stringify({ chat_id: chat, text: texto, disable_web_page_preview: true }), muteHttpExceptions: true }); } catch (e) {}
  });
}
function etiquetaGmail_() { return GmailApp.getUserLabelByName(CFG.etiqueta) || GmailApp.createLabel(CFG.etiqueta); }
const vistoId_ = (cuenta, id) => (cuenta + "_" + id).replace(/[^\w@.-]/g, "_");
const claveCampo_ = c => c.replace(/\./g, "_");

/* ===================== Firebase (REST) ===================== */
function token_(forzar) {
  const cache = CacheService.getScriptCache();
  if (!forzar) { const t = cache.get("tok"); if (t) return t; }
  const r = UrlFetchApp.fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + CFG.apiKey, {
    method: "post", contentType: "application/json", muteHttpExceptions: true,
    payload: JSON.stringify({ email: CFG.usuario, password: CFG.contrasena, returnSecureToken: true }) });
  const j = JSON.parse(r.getContentText());
  if (!j.idToken) throw new Error("No se pudo entrar al portal con el usuario " + CFG.usuario + ": " + ((j.error && j.error.message) || r.getResponseCode()));
  cache.put("tok", j.idToken, 3000);
  return j.idToken;
}
const BASE_ = () => "https://firestore.googleapis.com/v1/projects/" + CFG.proyecto + "/databases/(default)/documents/";
function pedir_(url, op) {
  op = Object.assign({ muteHttpExceptions: true, headers: { Authorization: "Bearer " + token_() } }, op || {});
  const r = UrlFetchApp.fetch(url, op), c = r.getResponseCode();
  if (c === 404 || c === 409) return null; // 409 = ya existía
  if (c >= 300) throw new Error("Firestore " + c + ": " + r.getContentText().slice(0, 200));
  return JSON.parse(r.getContentText() || "{}");
}
function leer_(ruta) { const d = pedir_(BASE_() + ruta); return d ? deFs_(d.fields || {}) : null; }
function listar_(col) {
  const out = []; let page = "";
  do {
    const j = pedir_(BASE_() + col + "?pageSize=300" + (page ? "&pageToken=" + page : "")) || {};
    (j.documents || []).forEach(d => out.push(Object.assign(deFs_(d.fields || {}), { id: d.name.split("/").pop() })));
    page = j.nextPageToken || "";
  } while (page);
  return out;
}
function crear_(col, id, obj) {
  return pedir_(BASE_() + col + "?documentId=" + encodeURIComponent(id), { method: "post", contentType: "application/json", payload: JSON.stringify({ fields: aFs_(obj) }) });
}
function actualizar_(ruta, _campos, obj, mascara) {
  return pedir_(BASE_() + ruta + "?updateMask.fieldPaths=" + encodeURIComponent(mascara), { method: "patch", contentType: "application/json", payload: JSON.stringify({ fields: aFs_(obj) }) });
}
function aVal_(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(aVal_) } };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "object") return { mapValue: { fields: aFs_(v) } };
  return { stringValue: String(v) };
}
function aFs_(o) { const f = {}; Object.keys(o).forEach(k => f[k] = aVal_(o[k])); return f; }
function deVal_(v) {
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return new Date(v.timestampValue);
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(deVal_);
  if ("mapValue" in v) return deFs_(v.mapValue.fields || {});
  return null;
}
function deFs_(f) { const o = {}; Object.keys(f).forEach(k => o[k] = deVal_(f[k])); return o; }
