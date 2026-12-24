// =====================================================================
//  Módulo Gmail: lee los correos de varias cuentas, descomprime ZIP,
//  clasifica por empresa / tipo / periodo, importa a la bandeja y
//  dice qué le falta a cada empresa.
//  Todo corre en el navegador: los permisos de Gmail son de solo lectura
//  y el acceso dura 1 hora (luego se vuelve a "Activar" la cuenta).
// =====================================================================
import { doc, getDoc, setDoc, updateDoc, arrayUnion, serverTimestamp, collection, getDocs, writeBatch } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { etiquetaPeriodo, periodoAnterior, opcionesTipo, estadoChecklist, opcionesPeriodoHTML, esOtros } from "./comun.js";
import { montarVistaPrevia } from "./vistaprevia.js?v=2";

const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const API = "https://gmail.googleapis.com/gmail/v1/users/me/";
const MESES = ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"];
const MES_CORTO = ["ene","feb","mar","abr","may","jun","jul","ago","sep","oct","nov","dic"];
const TIPOS = { pdf:"application/pdf", xml:"text/xml", csv:"text/csv", xls:"application/vnd.ms-excel",
  xlsx:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", doc:"application/msword",
  docx:"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg:"image/jpeg", jpeg:"image/jpeg", png:"image/png", heic:"image/heic", heif:"image/heif", webp:"image/webp", zip:"application/zip" };
const extDe = n => (n.split(".").pop() || "").toLowerCase();
const norm = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const clave = p => `${p.getFullYear()}-${String(p.getMonth() + 1).padStart(2, "0")}`;
const sinSociedad = n => norm(n).replace(/[.,]/g, " ").replace(/\b(s ?a|s ?c|s ?de ?r ?l|de|c ?v|sapi|sas|cv|rl)\b/g, " ").replace(/\s+/g, " ").trim();

export function montarGmail(ctx) {
  const { db, $, esc, toast, fmt, empresas, checklist, archivos, subir, telWa } = ctx;
  const cfgRef = doc(db, "gmail", "config");
  let cfg = { clientId: "", cuentas: [], ultima: {} };
  const tokens = new Map();          // correo → { t, exp }
  // El acceso se guarda en este navegador para que al actualizar la página (F5) las cuentas sigan activas mientras no pase su hora de vigencia
  const LS_TOK = "portalGmailTokens";
  try { for (const [k, v] of Object.entries(JSON.parse(localStorage.getItem(LS_TOK) || "{}"))) if (v?.exp > Date.now() + 60000) tokens.set(k, v); } catch {}
  const guardarTokens = () => { try { localStorage.setItem(LS_TOK, JSON.stringify(Object.fromEntries([...tokens].filter(([, v]) => v.exp > Date.now())))); } catch {} };
  let resultados = [];               // documentos encontrados
  let trabajando = false;

  // ---------- Carga de librerías ----------
  let gisP, zipP;
  const cargarGIS = () => gisP ??= new Promise((ok, mal) => {
    if (window.google?.accounts?.oauth2) return ok();
    const s = document.createElement("script"); s.src = "https://accounts.google.com/gsi/client";
    s.onload = ok; s.onerror = () => mal(new Error("No cargó el inicio de sesión de Google")); document.head.appendChild(s);
  });
  const JSZip = () => zipP ??= import("https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm").then(m => m.default);

  // ---------- Configuración ----------
  // ---------- Entrada de la revisión automática (lo que no se pudo reconocer) ----------
  let entrada = [];
  async function cargarEntradaInfo() {
    try { entrada = (await getDocs(collection(db, "gmail", "config", "entrada"))).docs.map(d => ({ id: d.id, ...d.data() })); }
    catch { entrada = []; }
    const pend = entrada.filter(e => !resultados.some(r => r.entradaId === e.id));
    $("gmEntrada").classList.toggle("hidden", !pend.length);
    $("gmEntradaTxt").innerHTML = `📥 La revisión automática dejó <b>${pend.length}</b> documento${pend.length === 1 ? "" : "s"} sin empresa reconocida.`;
  }
  $("gmEntradaVer").onclick = async () => {
    const pend = entrada.filter(e => !resultados.some(r => r.entradaId === e.id));
    $("gmEntradaVer").disabled = true;
    let i = 0;
    for (const e of pend) {
      $("gmEntradaTxt").textContent = `Cargando ${++i} de ${pend.length}…`;
      try {
        const ps = (await getDocs(collection(db, "gmail", "config", "entrada", e.id, "partes"))).docs.sort((a, b) => a.id - b.id);
        const trozos = ps.map(d => b64u(d.data().d.replace(/\+/g, "-").replace(/\//g, "_")));
        const bytes = new Uint8Array(trozos.reduce((n, t) => n + t.length, 0)); let o = 0; trozos.forEach(t => { bytes.set(t, o); o += t.length; });
        const r = await analizar({ cuenta: e.cuenta, msgId: e.msgId, de: e.de, deNombre: e.deNombre, asunto: e.asunto,
          fechaCorreo: e.fecha?.toDate?.() || new Date(), nombre: e.nombre, ruta: e.ruta || undefined, zip: e.zip || undefined, bytes });
        r.entradaId = e.id; if (!r.posibles && e.posibles?.length) r.posibles = e.posibles;
        resultados.push(r);
      } catch (err) { console.error(err); }
    }
    $("gmEntradaVer").disabled = false;
    pintarResultados(); cargarEntradaInfo();
    $("gmResBox").scrollIntoView({ behavior: "smooth" });
  };
  async function borrarEntrada(id) {
    try {
      const ps = await getDocs(collection(db, "gmail", "config", "entrada", id, "partes"));
      const wb = writeBatch(db); ps.docs.forEach(d => wb.delete(d.ref)); wb.delete(doc(db, "gmail", "config", "entrada", id));
      await wb.commit(); entrada = entrada.filter(e => e.id !== id);
    } catch (e) { console.error(e); }
  }

  async function cargarCfg() {
    cargarEntradaInfo();
    try { const s = await getDoc(cfgRef); cfg = { clientId: "", cuentas: [], ultima: {}, ...(s.data() || {}) }; }
    catch (e) { console.error(e); $("gmMsg").textContent = "Sin permiso para leer la configuración: publica las reglas nuevas (firestore.rules)."; }
    $("gmClient").value = cfg.clientId || "";
    if (document.activeElement !== $("gmBloqTxt")) $("gmBloqTxt").value = (cfg.bloqueados || []).join("\n");
    $("gmBloqCuenta").textContent = (cfg.bloqueados || []).length ? `(${cfg.bloqueados.length})` : "";
    $("gmCfgBox").open = !cfg.clientId;
    if (!$("gmDesde").value) $("gmDesde").value = fechaInicial();
    pintarCuentas();
  }
  const guardarCfg = parcial => setDoc(cfgRef, parcial, { merge: true });
  // La revisión es del MISMO DÍA: por defecto "Desde" = hoy (fecha local, no UTC). Se puede cambiar a mano.
  const hoyISO = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
  let desdeManual = false;
  function fechaInicial() { return hoyISO(); }
  $("gmDesde").addEventListener("change", () => { desdeManual = $("gmDesde").value !== hoyISO(); });
  $("gmGuardarCfg").onclick = async () => {
    const id = $("gmClient").value.trim();
    if (!/\.apps\.googleusercontent\.com$/.test(id)) return toast("El ID de cliente termina en .apps.googleusercontent.com");
    await guardarCfg({ clientId: id }); cfg.clientId = id; toast("ID de cliente guardado");
  };

  // ---------- Cuentas ----------
  const activa = c => (tokens.get(c)?.exp || 0) > Date.now() + 60000;
  function pintarCuentas() {
    $("gmCuentas").innerHTML = cfg.cuentas.length ? cfg.cuentas.map(c => {
      const t = tokens.get(c), ult = cfg.ultima?.[c.replace(/\./g, "_")]?.toDate?.();
      return `<div class="item">
        <div class="info"><div class="nm">${esc(c)}</div>
          <div class="muted small">${activa(c) ? `🟢 Activa hasta ${new Date(t.exp).toLocaleTimeString("es-MX", { timeStyle: "short" })}` : "⚪ Sin activar"}${ult ? " · última revisión: " + fmt(ult) : ""}</div></div>
        <div class="acciones">
          ${activa(c) ? "" : `<button class="btn sm primary" data-gm="activar" data-c="${esc(c)}">🔑 Activar</button>`}
          <button class="btn sm danger" data-gm="quitar" data-c="${esc(c)}">Quitar</button>
        </div></div>`;
    }).join("") : '<div class="card muted" style="text-align:center">Aún no conectas cuentas de Gmail.</div>';
    const n = cfg.cuentas.filter(activa).length;
    $("gmRevisar").disabled = trabajando || !n;
    $("gmRevisar").textContent = n ? `🔎 Revisar ${n} cuenta${n > 1 ? "s" : ""} activa${n > 1 ? "s" : ""}` : "🔎 Activa al menos una cuenta";
  }
  setInterval(() => { if (!$("tGmail").classList.contains("hidden")) pintarCuentas(); }, 60000);

  // Debe llamarse directo desde el clic (si no, el navegador bloquea la ventana de Google)
  function pedirToken(hint) {
    if (!cfg.clientId) { $("gmCfgBox").open = true; toast("Primero guarda el ID de cliente de Google (paso 1)."); return Promise.reject(new Error("sin clientId")); }
    if (!window.google?.accounts?.oauth2) { cargarGIS(); toast("Cargando Google… vuelve a dar clic en un segundo."); return Promise.reject(new Error("gis")); }
    return new Promise((ok, mal) => {
      const cli = google.accounts.oauth2.initTokenClient({
        client_id: cfg.clientId, scope: SCOPE, hint: hint || undefined, prompt: hint ? "" : "select_account consent",
        callback: r => r.error ? mal(new Error(r.error_description || r.error)) : ok(r),
        error_callback: e => mal(new Error(e.type === "popup_closed" ? "Cerraste la ventana de Google" : (e.message || e.type)))
      });
      cli.requestAccessToken();
    }).then(async r => {
      if (!google.accounts.oauth2.hasGrantedAllScopes(r, SCOPE)) throw new Error("No se dio permiso para leer el correo (marca la casilla de Gmail).");
      const perfil = await (await fetch(API + "profile", { headers: { Authorization: "Bearer " + r.access_token } })).json();
      const correo = (perfil.emailAddress || "").toLowerCase();
      if (!correo) throw new Error(perfil.error?.message || "No se pudo leer la cuenta (¿activaste la Gmail API?)");
      tokens.set(correo, { t: r.access_token, exp: Date.now() + (r.expires_in || 3600) * 1000 });
      guardarTokens();
      return correo;
    });
  }
  $("gmConectar").onclick = () => pedirToken().then(async correo => {
    if (!cfg.cuentas.includes(correo)) { cfg.cuentas.push(correo); await guardarCfg({ cuentas: cfg.cuentas }); }
    toast("Cuenta conectada: " + correo); pintarCuentas();
  }).catch(e => e.message !== "gis" && e.message !== "sin clientId" && toast(e.message));
  $("gmCuentas").onclick = async ev => {
    const b = ev.target.closest("[data-gm]"); if (!b) return;
    const c = b.dataset.c;
    if (b.dataset.gm === "activar") return pedirToken(c).then(correo => {
      if (correo !== c) toast(`Entraste con ${correo}, no con ${c}. Vuelve a intentar con la cuenta correcta.`);
      if (!cfg.cuentas.includes(correo)) { cfg.cuentas.push(correo); guardarCfg({ cuentas: cfg.cuentas }); }
      pintarCuentas();
    }).catch(e => e.message !== "gis" && toast(e.message));
    if (b.dataset.gm === "quitar" && confirm(`¿Quitar ${c}? Ya no se revisará esa cuenta.`)) {
      const t = tokens.get(c); if (t && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(t.t, () => {});
      tokens.delete(c); guardarTokens(); cfg.cuentas = cfg.cuentas.filter(x => x !== c);
      await guardarCfg({ cuentas: cfg.cuentas }); pintarCuentas();
    }
  };

  // ---------- Mantener las cuentas activas ----------
  // Google solo da 1 hora de acceso a una página web y abrir su ventana de permiso exige un clic tuyo.
  // Con esta opción, mientras tengas abierta la pestaña Gmail, cada vez que haces clic en cualquier parte
  // se renueva sola UNA cuenta que esté vencida o sin activar (la ventana de Google se abre y cierra sola).
  const LS_MANTENER = "portalGmailMantener";
  let mantener = true;
  try { mantener = localStorage.getItem(LS_MANTENER) !== "0"; } catch {}
  const ultimoIntento = new Map();
  let renovando = false;
  const caja = document.createElement("label");
  caja.className = "chk small"; caja.style.cssText = "display:flex;gap:8px;align-items:flex-start;margin:6px 0 10px";
  caja.innerHTML = '<input type="checkbox" id="gmMantener"><span>🔄 <b>Mantener mis cuentas activas</b> — se renuevan solas con tu siguiente clic mientras tengas abierta esta pestaña <span class="muted">(para la revisión sin tocar nada usa 🤖 Revisión automática)</span></span>';
  $("gmCuentas").before(caja);
  $("gmMantener").checked = mantener;
  $("gmMantener").onchange = e => { mantener = e.target.checked; try { localStorage.setItem(LS_MANTENER, mantener ? "1" : "0"); } catch {} };
  const cuentaARenovar = () => cfg.cuentas.find(c => (tokens.get(c)?.exp || 0) < Date.now() + 10 * 60000 && Date.now() - (ultimoIntento.get(c) || 0) > 2 * 60000);
  document.addEventListener("click", ev => {
    if (!mantener || renovando || !cfg.clientId || $("tGmail").classList.contains("hidden")) return;
    if (ev.target.closest("[data-gm],#gmConectar,#gmMantener")) return;     // esos botones ya manejan su propia ventana
    const c = cuentaARenovar(); if (!c) return;
    ultimoIntento.set(c, Date.now()); renovando = true;
    pedirToken(c).then(() => pintarCuentas()).catch(() => {}).finally(() => { renovando = false; });
  }, true);

  // ---------- Lectura de Gmail ----------
  async function api(cuenta, ruta) {
    const r = await fetch(API + ruta, { headers: { Authorization: "Bearer " + tokens.get(cuenta)?.t } });
    if (r.status === 401) { tokens.delete(cuenta); guardarTokens(); throw new Error(`El acceso a ${cuenta} venció: vuelve a "Activar".`); }
    if (r.status === 429) { await new Promise(x => setTimeout(x, 2000)); return api(cuenta, ruta); }
    const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || "Gmail " + r.status);
    return j;
  }
  const b64u = s => { const b = atob(s.replace(/-/g, "+").replace(/_/g, "/")); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
  const adjuntos = (p, out = []) => { if (p.filename && (p.body?.attachmentId || p.body?.data)) out.push(p); (p.parts || []).forEach(x => adjuntos(x, out)); return out; };
  const cab = (m, n) => (m.payload?.headers || []).find(h => h.name.toLowerCase() === n)?.value || "";

  async function expandirZip(bytes, nombreZip, nivel = 0) {
    const Z = await JSZip(), zip = await Z.loadAsync(bytes), out = [];
    for (const e of Object.values(zip.files)) {
      if (e.dir || /(^|\/)(__MACOSX|\.)/.test(e.name)) continue;
      const nombre = e.name.split("/").pop(), datos = await e.async("uint8array");
      if (extDe(nombre) === "zip" && nivel < 2) { (await expandirZip(datos, nombre, nivel + 1)).forEach(x => out.push({ ...x, ruta: e.name + "/" + x.ruta })); continue; }
      if (!TIPOS[extDe(nombre)]) continue;
      out.push({ nombre, ruta: e.name, bytes: datos, zip: nombreZip });
    }
    return out;
  }

  // ---------- Leer el contenido de los archivos (PDF, Excel, Word, XML, CSV) ----------
  const cargarScript = (src, glob) => new Promise((ok, mal) => {
    if (window[glob]) return ok(window[glob]);
    const s = document.createElement("script"); s.src = src; s.onload = () => ok(window[glob]); s.onerror = () => mal(new Error("No cargó " + src)); document.head.appendChild(s);
  });
  let pdfP, xlsP;
  const PDFJS = () => pdfP ??= cargarScript("https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js", "pdfjsLib")
    .then(p => { p.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js"; return p; });
  const XLSX = () => xlsP ??= cargarScript("https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js", "XLSX");
  async function textoDe(nombre, bytes) {
    const x = extDe(nombre);
    try {
      if (x === "pdf") {
        const d = await (await PDFJS()).getDocument({ data: bytes.slice() }).promise; let t = "";
        for (let i = 1; i <= Math.min(d.numPages, 3); i++) t += (await (await d.getPage(i)).getTextContent()).items.map(it => it.str).join(" ") + "\n";
        d.destroy(); return t.slice(0, 40000);
      }
      if (["xml", "csv", "txt"].includes(x)) return new TextDecoder().decode(bytes.subarray(0, 300000));
      if (["xlsx", "xls"].includes(x)) {
        const X = await XLSX(), wb = X.read(bytes, { type: "array", sheetRows: 300 });
        return wb.SheetNames.slice(0, 4).map(n => X.utils.sheet_to_csv(wb.Sheets[n])).join("\n").slice(0, 40000);
      }
      if (x === "docx") {
        const z = await (await JSZip()).loadAsync(bytes);
        return ((await z.file("word/document.xml")?.async("string")) || "").replace(/<[^>]+>/g, " ").slice(0, 40000);
      }
    } catch (e) { console.warn("No se pudo leer", nombre, e); }
    return "";
  }
  // Busca dentro del texto referencias de cada empresa y elige la que más coincide
  function empresaPorContenido(texto) {
    if (!texto || texto.length < 20) return { e: null };
    const T = texto.toUpperCase(), Tj = T.replace(/[\s-]/g, ""), n = " " + norm(texto).replace(/[^a-z0-9& ]/g, " ").replace(/\s+/g, " ") + " ";
    const pts = [];
    for (const e of [...empresas().values()].filter(e => e.activo)) {
      let p = 0; const por = new Set();
      if (e.rfc && e.rfc.length >= 12 && Tj.includes(e.rfc.toUpperCase())) { p += 10; por.add("RFC"); }
      if ((e.regPatronal || []).some(r => r.length >= 8 && Tj.includes(r))) { p += 10; por.add("registro patronal"); }
      if ((e.cuentas || []).some(c => c.length >= 6 && Tj.includes(c))) { p += 8; por.add("cuenta bancaria"); }
      const nom = sinSociedad(e.nombre);
      if (nom.length >= 4 && n.includes(" " + nom + " ")) { p += 6; por.add("nombre"); }
      if ((e.alias || []).some(a => { a = sinSociedad(a); return a.length >= 4 && n.includes(" " + a + " "); })) { p += 5; por.add("otro nombre"); }
      if (p) pts.push({ e, p, por: [...por].join(" + ") });
    }
    pts.sort((a, b) => b.p - a.p);
    if (!pts.length) return { e: null };
    if (pts[1] && pts[1].p === pts[0].p) return { e: null, posibles: pts.filter(x => x.p === pts[0].p).map(x => x.e.nombre) };
    return { e: pts[0].e, por: "contenido (" + pts[0].por + ")" };
  }
  // Palabras clave del contenido que ayudan a saber el tipo de documento
  function pistas(texto) {
    const t = norm(texto).slice(0, 15000), out = [];
    if (/estado de cuenta|saldo anterior|saldo inicial|resumen de movimientos/.test(t)) out.push("estado de cuenta");
    if (/sipare|cuotas obrero|registro patronal|imss|infonavit|sua\b/.test(t)) out.push("imss sua sipare");
    if (/recibo de nomina|percepciones|deducciones/.test(t)) out.push("nomina");
    if (/declaracion|acuse de recibo|opinion de cumplimiento/.test(t)) out.push("declaracion acuse sat");
    return out.join(" ");
  }
  async function analizar(r) {
    if (!r.error && ["pdf", "xlsx", "xls", "csv", "txt", "docx"].includes(extDe(r.nombre))) r.texto = await textoDe(r.nombre, r.bytes);
    return clasificar(r);
  }

  // ---------- Filtros: publicidad / apps / bloqueados / solo empresas ----------
  const APPS = ["facebookmail.com", "facebook.com", "instagram.com", "linkedin.com", "twitter.com", "x.com", "tiktok.com", "pinterest.com",
    "uber.com", "didiglobal.com", "didi.com", "rappi.com", "cabify.com", "mercadolibre.com", "mercadolibre.com.mx", "mercadopago.com",
    "amazon.com", "amazon.com.mx", "aliexpress.com", "shein.com", "temu.com", "ebay.com", "walmart.com.mx", "liverpool.com.mx", "coppel.com",
    "google.com", "youtube.com", "apple.com", "icloud.com", "microsoft.com", "netflix.com", "spotify.com", "paypal.com", "airbnb.com",
    "booking.com", "despegar.com", "canva.com", "zoom.us", "slack.com", "notion.so", "github.com", "mailchimp.com", "hubspot.com"];
  const PUBLI = /(^|[._+-])(no-?reply|noreply|donotreply|do-?not-?reply|no-?responder|noresponder|notificaciones|notificacion|notifications?|notify|alertas?|alerts?|newsletters?|boletin(es)?|marketing|promo(ciones|cion|s)?|ofertas|news|mailer-daemon|postmaster|bounces?)([._+-]|$)/;
  const deEmpresa = de => { const dom = "@" + (de.split("@")[1] || ""); return [...empresas().values()].some(e => (e.correos || []).some(c => norm(c) === de || norm(c) === dom)); };
  function bloqueado(de, nombre) {
    const t = norm(`${de} ${nombre}`), dom = "@" + (de.split("@")[1] || "");
    return (cfg.bloqueados || []).some(b => { b = norm(b).trim(); return b && (b === de || (b.startsWith("@") && dom.endsWith(b)) || (!b.includes("@") && t.includes(b))); });
  }
  function esPubli(de, m) {
    const [local, dom = ""] = de.split("@");
    if (APPS.some(d => dom === d || dom.endsWith("." + d))) return true;
    if (PUBLI.test(local)) return true;
    if (cab(m, "list-unsubscribe") || /bulk|list/i.test(cab(m, "precedence"))) return true;
    return (m.labelIds || []).some(l => /CATEGORY_(PROMOTIONS|SOCIAL|FORUMS)/.test(l));
  }
  $("gmBloqGuardar").onclick = async () => {
    const l = [...new Set($("gmBloqTxt").value.split("\n").map(x => x.trim().toLowerCase()).filter(Boolean))];
    cfg.bloqueados = l; await guardarCfg({ bloqueados: l });
    $("gmBloqCuenta").textContent = l.length ? `(${l.length})` : ""; toast("Bloqueados guardados");
  };

  $("gmRevisar").onclick = async () => {
    const cuentas = cfg.cuentas.filter(activa); if (!cuentas.length || trabajando) return;
    const desde = $("gmDesde").value; if (!desde) return toast("Elige desde qué fecha revisar");
    trabajando = true; pintarCuentas(); resultados = []; pintarResultados();
    const sinPubli = $("gmSinPubli").checked, soloEmp = $("gmSoloEmpresas").checked;
    const q = `has:attachment after:${desde.replace(/-/g, "/")} -in:sent -in:chats${sinPubli ? " -category:promotions -category:social -category:forums" : ""} ${$("gmFiltro").value.trim()}`;
    const ocultos = { publi: 0, otros: 0, bloq: 0 };
    const errores = [];
    for (const cuenta of cuentas) {
      try {
        $("gmMsg").textContent = `Buscando en ${cuenta}…`;
        let ids = [], page = "";
        do {
          const j = await api(cuenta, `messages?maxResults=100&q=${encodeURIComponent(q)}${page ? "&pageToken=" + page : ""}`);
          ids.push(...(j.messages || []).map(m => m.id)); page = j.nextPageToken;
        } while (page && ids.length < 1000);
        let i = 0;
        for (const id of ids) {
          i++; $("gmMsg").textContent = `${cuenta}: correo ${i} de ${ids.length}…`;
          if ($("gmOmitirVistos").checked && (await getDoc(doc(db, "gmail", "config", "vistos", vistoId(cuenta, id)))).exists()) continue;
          const m = await api(cuenta, `messages/${id}?format=full`);
          const deTxt = cab(m, "from"), de = (deTxt.match(/<([^>]+)>/)?.[1] || deTxt).trim().toLowerCase();
          const base = { cuenta, msgId: id, de, deNombre: deTxt.replace(/<[^>]+>/, "").replace(/"/g, "").trim(), asunto: cab(m, "subject"), fechaCorreo: new Date(+m.internalDate) };
          const adj = adjuntos(m.payload);
          const esZip = p => extDe(p.filename) === "zip" || /zip/.test(p.mimeType), esXml = p => extDe(p.filename) === "xml";
          const conocido = deEmpresa(de);
          if (!conocido && bloqueado(de, base.deNombre)) { ocultos.bloq++; continue; }
          // Publicidad / apps: no se aplica si el correo trae XML o ZIP (puede ser un CFDI de una empresa)
          if (sinPubli && !conocido && !adj.some(p => esXml(p) || esZip(p)) && esPubli(de, m)) { ocultos.publi++; continue; }
          // ¿Se relaciona con una empresa solo por remitente, asunto o nombres de archivo?
          const relacionado = !soloEmp || !!empresaDe({ ...base, nombre: adj.map(p => p.filename).join(" "), zip: "" }, null)[0];
          const bajar = async p => {
            const bytes = p.body.data ? b64u(p.body.data) : b64u((await api(cuenta, `messages/${id}/attachments/${p.body.attachmentId}`)).data);
            if (esZip(p)) {
              let dentro;
              try { dentro = await expandirZip(bytes, p.filename); }
              catch (e) { return [clasificar({ ...base, nombre: p.filename, bytes, error: "ZIP dañado o con contraseña" })]; }
              const out = []; for (const x of dentro) out.push(await analizar({ ...base, ...x }));
              // ZIP que trae una CARPETA: se guarda completo (el .zip tal cual) para que tú decidas qué hacer con él
              if (dentro.some(x => (x.ruta || "").includes("/"))) {
                const texto = out.map(x => x.texto || "").join("\n").slice(0, 30000);
                const emps = [...new Set(out.filter(x => x.empId).map(x => x.empId))];
                const c = clasificar({ ...base, nombre: p.filename, bytes, texto, esCarpeta: true, nArch: dentro.length });
                if (!c.empId && emps.length === 1) {
                  const e = empresas().get(emps[0]);
                  c.empId = emps[0]; c.por = "contenido de la carpeta"; c.incluir = true;
                  c.categoria = categoria(checklist(e), `${c.asunto} ${c.nombre}`, null, e);
                }
                return [c];
              }
              return out;
            }
            return TIPOS[extDe(p.filename)] ? [await analizar({ ...base, nombre: p.filename, bytes })] : [];
          };
          // Se lee cada archivo (también dentro de los ZIP) para reconocer a qué empresa pertenece
          let items = [];
          for (const p of adj) items.push(...await bajar(p));
          heredarEmpresa(items);
          if (soloEmp && !relacionado && !items.some(x => x.empId)) { ocultos.otros++; continue; }
          resultados.push(...items);
          if (i % 5 === 0) pintarResultados();
        }
        await guardarCfg({ ultima: { [cuenta.replace(/\./g, "_")]: serverTimestamp() } });
      } catch (e) { console.error(e); errores.push(e.message); }
    }
    trabajando = false;
    await cargarCfg();
    pintarResultados();
    $("gmMsg").textContent = (resultados.length ? `✓ ${resultados.length} documento${resultados.length > 1 ? "s" : ""} encontrados. Revisa la clasificación e importa.` : "No hay documentos nuevos en ese periodo.")
      + (ocultos.publi + ocultos.otros + ocultos.bloq ? ` · Se ocultaron ${[ocultos.otros && ocultos.otros + " correos que no son de empresas dadas de alta", ocultos.publi && ocultos.publi + " de publicidad o apps", ocultos.bloq && ocultos.bloq + " de remitentes bloqueados"].filter(Boolean).join(", ")}.` : "")
      + (errores.length ? " ⚠ " + errores.join(" · ") : "");
  };
  const vistoId = (cuenta, id) => (cuenta + "_" + id).replace(/[^\w@.-]/g, "_");

  // ---------- Clasificación ----------
  function leerCfdi(bytes) {
    try {
      const x = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "text/xml");
      const g = n => x.getElementsByTagNameNS("*", n)[0];
      const c = g("Comprobante"); if (!c) return null;
      return { fecha: c.getAttribute("Fecha") || "", tipo: c.getAttribute("TipoDeComprobante") || "",
        emisor: (g("Emisor")?.getAttribute("Rfc") || "").toUpperCase(), receptor: (g("Receptor")?.getAttribute("Rfc") || "").toUpperCase(),
        total: c.getAttribute("Total") || "", nomEmisor: g("Emisor")?.getAttribute("Nombre") || "" };
    } catch { return null; }
  }
  function periodoDeTexto(t, ref) {
    const s = norm(t);
    let m = s.match(/(20\d\d)[-_. /]?(0[1-9]|1[0-2])(?!\d)/); if (m) return `${m[1]}-${m[2]}`;
    m = s.match(/(?<!\d)(0[1-9]|1[0-2])[-_. /](20\d\d)/); if (m) return `${m[2]}-${m[1]}`;
    for (let i = 0; i < 12; i++) {
      const r = new RegExp(`\\b(${MESES[i]}|${MES_CORTO[i]})\\b[^\\d]{0,6}(20\\d\\d|\\d\\d)?`).exec(s);
      if (r) {
        let y = r[2] ? (r[2].length === 2 ? "20" + r[2] : r[2]) : String(ref.getFullYear() - (i > ref.getMonth() ? 1 : 0));
        return `${y}-${String(i + 1).padStart(2, "0")}`;
      }
    }
    return null;
  }
  function itemDe(lista, patron) { return lista.find(x => !esOtros(x) && patron.test(norm(x))); }
  function categoria(lista, texto, cfdi, emp) {
    const t = norm(texto);
    if (cfdi) {
      if (cfdi.tipo === "N" || /nomina/.test(t)) { const n = itemDe(lista, /nomin/); if (n) return n; }
      const rfc = (emp?.rfc || "").toUpperCase();
      if (rfc && cfdi.emisor === rfc) { const e = itemDe(lista, /emitid|venta|ingreso/); if (e) return e; }
      if (rfc && cfdi.receptor === rfc) { const r = itemDe(lista, /recibid|compra|gasto|proveedor/); if (r) return r; }
      const f = itemDe(lista, /factur|xml|cfdi/); if (f) return f;
    }
    if (/estado.?de.?cuenta|edo\.? ?de ?cta|edo\.? ?cta|edocta|estadocuenta|statement/.test(t)) { const e = itemDe(lista, /estado|banco|cuenta/); if (e) return e; }
    if (/nomina|recibo.?de.?nomina|lista.?de.?raya/.test(t)) { const n = itemDe(lista, /nomin/); if (n) return n; }
    if (/imss|sua|idse|infonavit|sipare/.test(t)) { const n = itemDe(lista, /imss|sua|seguro/); if (n) return n; }
    if (/declaraci|acuse|opinion.?de.?cumpl|sat\b/.test(t)) { const n = itemDe(lista, /declara|acuse|sat|impuesto/); if (n) return n; }
    // Genérico: todas las palabras del renglón del checklist aparecen en el texto
    const g = lista.find(x => !esOtros(x) && norm(x).split(/\W+/).filter(w => w.length > 3).every(w => t.includes(w.slice(0, -1))));
    return g || opcionesTipo(lista).find(esOtros);
  }
  function empresaDe(r, cfdi) {
    const lista = [...empresas().values()].filter(e => e.activo);
    if (cfdi) {
      const e = lista.find(e => e.rfc && (e.rfc.toUpperCase() === cfdi.receptor || e.rfc.toUpperCase() === cfdi.emisor));
      if (e) return [e, "RFC del XML"];
    }
    // 1) Lo que dice el propio documento (RFC, registro patronal, cuenta, nombre)
    const c = empresaPorContenido(r.texto);
    if (c.e) return [c.e, c.por];
    if (c.posibles) r.posibles = c.posibles;
    // 2) Carpeta o nombre del archivo dentro del ZIP
    if (r.ruta) {
      const f = empresaPorContenido(r.ruta.replace(/[\/_.-]/g, " ") + " " + r.ruta);
      if (f.e) return [f.e, "carpeta o nombre del archivo"];
    }
    const dom = r.de.split("@")[1] || "";
    let e = lista.find(e => (e.correos || []).some(c => norm(c) === r.de));
    if (e) return [e, "remitente"];
    e = lista.find(e => (e.correos || []).some(c => c.startsWith("@") && norm(c).slice(1) === dom));
    if (e) return [e, "dominio"];
    const texto = norm(`${r.asunto} ${r.nombre} ${r.zip || ""} ${r.deNombre}`), textoU = texto.toUpperCase();
    e = lista.find(e => e.rfc && e.rfc.length >= 12 && textoU.includes(e.rfc.toUpperCase()));
    if (e) return [e, "RFC en el texto"];
    e = lista.filter(e => sinSociedad(e.nombre).length >= 4).sort((a, b) => sinSociedad(b.nombre).length - sinSociedad(a.nombre).length)
      .find(e => texto.includes(sinSociedad(e.nombre)));
    if (e) return [e, "nombre"];
    // Otros nombres (siglas, nombre corto como "RIO"): se buscan como palabra completa en asunto, remitente y nombre del archivo
    const tp = " " + texto.replace(/[^a-z0-9& ]/g, " ").replace(/\s+/g, " ") + " ";
    e = lista.find(e => (e.alias || []).some(al => { al = sinSociedad(al); return al.length >= 3 && tp.includes(" " + al + " "); }));
    if (e) return [e, "otro nombre"];
    return [null, ""];
  }
  // Archivos sin empresa toman la de sus compañeros: primero misma carpeta del ZIP, luego mismo correo (si solo hay una)
  function heredarEmpresa(items) {
    const carpeta = x => (x.zip || "") + "|" + (x.ruta || "").split("/").slice(0, -1).join("/");
    const poner = (x, ref, por) => {
      const e = empresas().get(ref.empId);
      x.empId = ref.empId; x.por = por; x.incluir = !x.error;
      x.categoria = categoria(checklist(e), `${x.asunto} ${x.ruta || x.nombre} ${x.zip || ""} ${pistas(x.texto || "")}`, x.cfdi, e);
    };
    for (const x of items.filter(x => !x.empId)) {
      const mismos = new Set(items.filter(y => y.empId && carpeta(y) === carpeta(x) && (x.ruta || "").includes("/")).map(y => y.empId));
      if (mismos.size === 1) poner(x, items.find(y => y.empId && carpeta(y) === carpeta(x)), "misma carpeta del ZIP");
    }
    const emps = new Set(items.filter(y => y.empId).map(y => y.empId));
    if (emps.size === 1) { const ref = items.find(y => y.empId); items.filter(x => !x.empId).forEach(x => poner(x, ref, "mismo correo")); }
  }
  let sec = 0;
  function clasificar(r) {
    const cfdi = extDe(r.nombre) === "xml" ? leerCfdi(r.bytes) : null;
    const [emp, por] = empresaDe(r, cfdi);
    const texto = `${r.asunto} ${r.ruta || r.nombre} ${r.zip || ""} ${pistas(r.texto || "")}`;
    const per = (cfdi?.fecha && /^\d{4}-\d\d/.test(cfdi.fecha) ? cfdi.fecha.slice(0, 7) : null)
      || periodoDeTexto(`${r.ruta || r.nombre} ${r.zip || ""}`, r.fechaCorreo) || periodoDeTexto((r.texto || "").slice(0, 3000), r.fechaCorreo) || periodoDeTexto(r.asunto, r.fechaCorreo)
      || (() => { const d = new Date(r.fechaCorreo); d.setDate(1); d.setMonth(d.getMonth() - 1); return clave(d); })();
    return { ...r, n: ++sec, cfdi, empId: emp?.id || "", por, manual: false, periodo: per,
      categoria: emp ? categoria(checklist(emp), texto, cfdi, emp) : "", incluir: !r.error && !!emp, estado: "" };
  }

  // ---------- Vista previa del archivo y del correo ----------
  let ordenVista = [];               // mismo orden que se ve en pantalla (para ◀ ▶)
  const vista = montarVistaPrevia({ esc, toast, api, activa, b64u, extDe, textoDe, XLSX });

  // ---------- Resultados ----------
  const tamTxt =b => b < 1048576 ? (b / 1024).toFixed(0) + " KB" : (b / 1048576).toFixed(1) + " MB";
  function pintarResultados() {
    const box = $("gmResultados");
    $("gmResBox").classList.toggle("hidden", !resultados.length);
    if (!resultados.length) { box.innerHTML = ""; return; }
    const sinEmp = resultados.filter(r => !r.empId && r.estado !== "ok").length;
    const pend = resultados.filter(r => r.incluir && r.empId && !r.error && r.estado !== "ok").length;
    $("gmResInfo").innerHTML = `${resultados.length} documentos · <b>${pend}</b> listos para importar` + (sinEmp ? ` · <span class="falta-txt">${sinEmp} sin empresa (elígela a mano o quítalos)</span>` : "");
    pintarBarraSel();
    $("gmImportar").disabled = trabajando || !pend;
    $("gmImportar").textContent = pend ? `⬇ Importar ${pend} a la bandeja` : "⬇ Importar";
    const emps = [...empresas().values()].filter(e => e.activo).sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
    const orden = [...resultados].sort((a, b) => (!!a.empId - !!b.empId) || (empresas().get(a.empId)?.nombre || "").localeCompare(empresas().get(b.empId)?.nombre || "", "es"));
    ordenVista = orden;
    box.innerHTML = orden.map(r => {
      const e = empresas().get(r.empId), lista = e ? opcionesTipo(checklist(e)) : [];
      if (r.categoria && e && !lista.includes(r.categoria)) lista.push(r.categoria);
      return `<div class="item gm-item ${r.empId ? "" : "nuevo"} ${r.estado === "ok" ? "gm-ok" : ""}" data-n="${r.n}">
        <label class="chk"><input type="checkbox" data-f="incluir" ${r.incluir ? "checked" : ""} ${r.estado === "ok" ? "disabled" : ""}></label>
        <div class="info">
          <div class="nm">${esc(r.nombre)} <span class="muted small">${tamTxt(r.bytes.length)}</span>
            ${r.esCarpeta ? `<span class="tag gris">📦 carpeta completa · ${r.nArch} archivos</span>` : ""}
            ${r.zip ? `<span class="tag gris">📦 ${esc(r.zip)}${r.ruta && r.ruta.includes("/") ? " / " + esc(r.ruta.split("/").slice(0, -1).join("/")) : ""}</span>` : ""}
            ${r.cfdi ? `<span class="tag azul">CFDI ${esc(r.cfdi.tipo)} ${r.cfdi.total ? "$" + esc(r.cfdi.total) : ""}</span>` : ""}
            ${r.estado === "ok" ? '<span class="tag ok">✓ Importado</span>' : r.estado === "dup" ? '<span class="tag gris">Ya estaba</span>' : r.estado ? `<span class="tag off">${esc(r.estado)}</span>` : ""}
            ${r.error ? `<span class="tag off">${esc(r.error)}</span>` : ""}</div>
          <div class="muted small">De ${esc(r.deNombre || r.de)} &lt;${esc(r.de)}&gt; · ${esc(r.asunto || "(sin asunto)")} · ${r.fechaCorreo.toLocaleDateString("es-MX")} · 📧 ${esc(r.cuenta)}</div>
          <div class="gm-sel">
            <select data-f="empId"><option value="">— Elegir empresa —</option>${emps.map(x => `<option value="${x.id}" ${x.id === r.empId ? "selected" : ""}>${esc(x.nombre)}</option>`).join("")}</select>
            <select data-f="categoria" ${e ? "" : "disabled"}>${lista.map(t => `<option ${t === r.categoria ? "selected" : ""}>${esc(t)}</option>`).join("")}</select>
            <select data-f="periodo">${opcionesPeriodoHTML(r.periodo)}${opcionesPeriodoHTML("").includes(`"${r.periodo}"`) ? "" : `<option value="${r.periodo}" selected>${etiquetaPeriodo(r.periodo)}</option>`}</select>
          </div>
          <div class="row between" style="margin-top:4px">
            <span class="muted small">${r.por ? `Empresa detectada por ${esc(r.por)}` : r.posibles ? `<span class="falta-txt">Coincide con varias: ${esc(r.posibles.join(", "))}</span>` : r.texto === "" && /pdf/.test(extDe(r.nombre)) ? "PDF escaneado (imagen): no se pudo leer el texto" : ""}</span>
            <span style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="btn sm" data-ver="${r.n}" title="Ver el archivo y el correo antes de importar">👁 Ver</button>
              ${r.estado === "ok" ? "" : `<button class="btn sm ghost" data-bloq="${esc(r.de)}" title="No volver a mostrar correos de este remitente">🚫 Bloquear remitente</button>`}
            </span>
          </div>
        </div></div>`;
    }).join("");
  }
  $("gmResultados").onchange = ev => {
    const el = ev.target.closest("[data-f]"), it = el && resultados.find(r => r.n === +el.closest("[data-n]").dataset.n); if (!it) return;
    if (el.dataset.f === "incluir") it.incluir = el.checked;
    else if (el.dataset.f === "empId") {
      it.empId = el.value; it.manual = true; it.por = el.value ? "elección manual" : "";
      const e = empresas().get(it.empId);
      it.categoria = e ? categoria(checklist(e), `${it.asunto} ${it.nombre} ${it.zip || ""}`, it.cfdi, e) : "";
      it.incluir = !!e && !it.error;
      // Mismo remitente sin empresa → aplicar la misma elección
      resultados.filter(r => r !== it && !r.empId && r.de === it.de && r.estado !== "ok").forEach(r => {
        r.empId = it.empId; r.manual = true; r.por = "mismo remitente"; r.incluir = !!e && !r.error;
        r.categoria = e ? categoria(checklist(e), `${r.asunto} ${r.nombre} ${r.zip || ""}`, r.cfdi, e) : "";
      });
    } else it[el.dataset.f] = el.value;
    pintarResultados();
  };
  // ---------- Selección: todo, asignar empresa, quitar ----------
  const activos = () => resultados.filter(r => r.estado !== "ok");
  function pintarBarraSel() {
    const act = activos(), sel = act.filter(r => r.incluir).length;
    $("gmTodos").checked = act.length > 0 && sel === act.length;
    $("gmTodos").indeterminate = sel > 0 && sel < act.length;
    $("gmTodosTxt").textContent = `Seleccionar todo (${act.length})`;
    $("gmSelInfo").textContent = sel ? `${sel} seleccionado${sel > 1 ? "s" : ""}` : "";
    $("gmQuitarSel").disabled = trabajando || !sel;
    $("gmQuitarTodo").disabled = trabajando || !resultados.length;
    $("gmQuitarTodo").textContent = `🗑 Quitar todos (${resultados.length})`;
    $("gmAsignar").disabled = trabajando || !sel;
    const emps = [...empresas().values()].filter(e => e.activo).sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
    $("gmAsignar").innerHTML = '<option value="">Asignar empresa a seleccionados…</option>' + emps.map(e => `<option value="${e.id}">${esc(e.nombre)}</option>`).join("");
  }
  $("gmResultados").addEventListener("click", ev => {
    const n = ev.target.closest("[data-ver]")?.dataset.ver; if (!n) return;
    const it = resultados.find(r => r.n === +n); if (it) vista.abrir(it, ordenVista);
  });
  $("gmResultados").addEventListener("click", async ev => {
    const de = ev.target.closest("[data-bloq]")?.dataset.bloq; if (!de) return;
    if (!confirm(`¿Bloquear ${de}? Sus correos ya no aparecerán al revisar.`)) return;
    cfg.bloqueados = [...new Set([...(cfg.bloqueados || []), de])];
    await guardarCfg({ bloqueados: cfg.bloqueados });
    $("gmBloqTxt").value = cfg.bloqueados.join("\n"); $("gmBloqCuenta").textContent = `(${cfg.bloqueados.length})`;
    const n = resultados.filter(r => r.de === de && r.estado !== "ok").length;
    resultados = resultados.filter(r => r.de !== de || r.estado === "ok");
    pintarResultados(); toast(`Bloqueado. Se quitaron ${n} documento${n === 1 ? "" : "s"}.`);
  });
  $("gmTodos").onchange = e => { activos().forEach(r => { r.incluir = e.target.checked; }); pintarResultados(); };
  $("gmAsignar").onchange = e => {
    const id = e.target.value, emp = empresas().get(id); if (!emp) return;
    const sel = activos().filter(r => r.incluir);
    sel.forEach(r => {
      r.empId = id; r.manual = true; r.por = "elección manual";
      r.categoria = categoria(checklist(emp), `${r.asunto} ${r.nombre} ${r.zip || ""}`, r.cfdi, emp);
    });
    toast(`${sel.length} asignado${sel.length > 1 ? "s" : ""} a ${emp.nombre}`);
    pintarResultados();
  };
  // Quitar de la lista; los correos que se quedan sin pendientes se marcan como vistos para que no vuelvan
  async function quitar(lista, texto) {
    if (!lista.length) return;
    if (!confirm(`¿Quitar ${texto} (${lista.length}) de la lista?\n\nNo se borra nada de tu Gmail. Esos correos ya no volverán a aparecer al revisar.`)) return;
    const fuera = new Set(lista);
    resultados = resultados.filter(r => !fuera.has(r));
    for (const r of lista) if (r.entradaId) await borrarEntrada(r.entradaId);
    const msgs = new Set(lista.map(r => r.cuenta + "|" + r.msgId));
    for (const k of msgs) {
      const [cuenta, msgId] = k.split("|");
      if (resultados.some(r => r.cuenta === cuenta && r.msgId === msgId && r.estado !== "ok" && r.estado !== "dup")) continue;
      await setDoc(doc(db, "gmail", "config", "vistos", vistoId(cuenta, msgId)), { cuenta, msgId, fecha: serverTimestamp(), descartado: true }).catch(console.error);
    }
    pintarResultados();
    toast(`${lista.length} quitado${lista.length > 1 ? "s" : ""} de la lista`);
  }
  $("gmQuitarSel").onclick = () => quitar(activos().filter(r => r.incluir), "los seleccionados");
  $("gmQuitarTodo").onclick = () => quitar([...resultados], "todos los documentos");

  async function huella(r) {
    const h = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${r.cuenta}|${r.msgId}|${r.zip || ""}|${r.nombre}`));
    return "gm_" + [...new Uint8Array(h)].slice(0, 12).map(x => x.toString(16).padStart(2, "0")).join("");
  }
  $("gmImportar").onclick = async () => {
    const lista = resultados.filter(r => r.incluir && r.empId && !r.error && r.estado !== "ok"); if (!lista.length) return;
    trabajando = true; pintarResultados(); pintarCuentas();
    let ok = 0, dup = 0, mal = 0; const recordar = new Map();
    for (const r of lista) {
      $("gmMsg").textContent = `Importando ${ok + dup + mal + 1} de ${lista.length}…`;
      try {
        const id = await huella(r);
        if ((await getDoc(doc(db, "empresas", r.empId, "archivos", id))).exists()) { r.estado = "dup"; dup++; if (r.entradaId) await borrarEntrada(r.entradaId); continue; }
        const file = new File([r.bytes], r.nombre, { type: TIPOS[extDe(r.nombre)] || "application/octet-stream" });
        const nota = `📧 ${r.deNombre || r.de} · ${r.asunto || "(sin asunto)"}${r.zip ? " · de " + r.zip : ""}`.slice(0, 300);
        await subir(r.empId, { file, pct: 0 }, nota, r.periodo, r.categoria, { id, revisado: false, origen: "gmail" });
        r.estado = "ok"; ok++;
        if (r.entradaId) await borrarEntrada(r.entradaId);
        if (r.manual && $("gmRecordar").checked) (recordar.get(r.empId) ?? recordar.set(r.empId, new Set()).get(r.empId)).add(r.de);
      } catch (e) { console.error(e); r.estado = e.message === "Archivo muy grande" ? "Muy grande" : "Error"; mal++; }
    }
    // Remitentes aprendidos y correos ya procesados
    for (const [empId, s] of recordar) {
      const ya = empresas().get(empId)?.correos || [];
      const nuevos = [...s].filter(c => c && !ya.includes(c));
      if (nuevos.length) await updateDoc(doc(db, "empresas", empId), { correos: arrayUnion(...nuevos) }).catch(console.error);
    }
    const msgs = new Set(resultados.filter(r => r.estado === "ok" || r.estado === "dup").map(r => r.cuenta + "|" + r.msgId));
    for (const k of msgs) {
      const [cuenta, msgId] = k.split("|");
      if (resultados.some(r => r.cuenta === cuenta && r.msgId === msgId && r.estado !== "ok" && r.estado !== "dup" && !r.error)) continue;
      await setDoc(doc(db, "gmail", "config", "vistos", vistoId(cuenta, msgId)), { cuenta, msgId, fecha: serverTimestamp() }).catch(console.error);
    }
    trabajando = false; pintarResultados(); pintarCuentas(); pintarFaltantes();
    $("gmMsg").textContent = `✓ ${ok} importados${dup ? `, ${dup} ya estaban` : ""}${mal ? `, ${mal} con error` : ""}. Abajo ves lo que falta.`;
    if (ok) $("gmFaltBox").scrollIntoView({ behavior: "smooth" });
  };

  // ---------- Qué falta ----------
  $("gmFPer").innerHTML = opcionesPeriodoHTML(periodoAnterior());
  $("gmFPer").onchange = () => pintarFaltantes();
  $("gmFBuscar").oninput = () => pintarFaltantes();
  function faltantes() {
    const per = $("gmFPer").value, porEmp = {};
    archivos().forEach(a => (porEmp[a.empresaId] ??= []).push(a));
    return [...empresas().values()].filter(e => e.activo).map(e => {
      const c = estadoChecklist(checklist(e), porEmp[e.id] || [], per);
      return { e, tot: c.length, faltan: c.filter(x => !x.ok).map(x => x.item) };
    }).filter(x => x.faltan.length).sort((a, b) => a.e.nombre.localeCompare(b.e.nombre, "es"));
  }
  const textoFalta = (x, per) => `Hola, ${x.e.nombre}. Para cerrar ${etiquetaPeriodo(per)} aún nos falta:\n${x.faltan.map(f => "• " + f).join("\n")}\n\n¡Gracias!`;
  function pintarFaltantes() {
    const per = $("gmFPer").value, txt = norm($("gmFBuscar").value.trim()), todas = faltantes();
    const lista = todas.filter(x => !txt || norm(x.e.nombre + " " + (x.e.rfc || "")).includes(txt));
    const activas = [...empresas().values()].filter(e => e.activo).length;
    $("gmFInfo").textContent = `${activas - todas.length} de ${activas} empresas completas en ${etiquetaPeriodo(per)}`;
    $("gmFaltantes").innerHTML = lista.length ? lista.map(x => `<div class="item">
      <div class="info"><div class="nm">${esc(x.e.nombre)} <span class="tag ${x.faltan.length === x.tot ? "falta" : "warn"}">${x.tot - x.faltan.length}/${x.tot}</span></div>
        <div class="small falta-txt">Falta: ${esc(x.faltan.join(", "))}</div></div>
      <div class="acciones">
        <button class="btn sm" data-fc="${x.e.id}">Copiar</button>
        ${x.e.telefono ? `<button class="btn sm wa" data-fw="${x.e.id}">WhatsApp</button>` : ""}
      </div></div>`).join("") : `<div class="card muted" style="text-align:center">${todas.length ? "Ninguna coincide." : "🎉 Todas las empresas activas están completas."}</div>`;
  }
  $("gmFaltantes").onclick = async ev => {
    const per = $("gmFPer").value, x = faltantes().find(f => f.e.id === (ev.target.dataset.fc || ev.target.dataset.fw)); if (!x) return;
    if (ev.target.dataset.fc) { await navigator.clipboard.writeText(textoFalta(x, per)); toast("Mensaje copiado"); }
    else window.open(`https://wa.me/${telWa(x.e.telefono)}?text=${encodeURIComponent(textoFalta(x, per))}`, "_blank");
  };
  $("gmFCopiar").onclick = async () => {
    const per = $("gmFPer").value, l = faltantes();
    await navigator.clipboard.writeText(`Faltantes de ${etiquetaPeriodo(per)}\n\n` + l.map(x => `${x.e.nombre}: ${x.faltan.join(", ")}`).join("\n"));
    toast(`Lista de ${l.length} empresas copiada`);
  };

  // ---------- Entrada a la pestaña ----------
  let listo = false;
  return {
    abrir() { cargarGIS().catch(e => toast(e.message)); if (!listo) { listo = true; cargarCfg(); } if (!desdeManual) $("gmDesde").value = hoyISO(); pintarCuentas(); pintarFaltantes(); },
    refrescar() { if (!$("tGmail").classList.contains("hidden")) { pintarFaltantes(); if (resultados.length && !trabajando) pintarResultados(); } }
  };
}
