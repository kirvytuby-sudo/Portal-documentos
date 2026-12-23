// =====================================================================
//  Vista previa de lo que llega por Gmail (Portal de Documentos).
//  Muestra el ARCHIVO (imagen, PDF, XML, CSV, Excel, Word, texto) y el CORREO
//  completo (asunto, remitente y cuerpo) antes de importar a la bandeja.
//  Todo corre en el navegador: no se sube nada ni se guarda nada.
// =====================================================================
export function montarVistaPrevia({ esc, toast, api, activa, b64u, extDe, textoDe, XLSX }) {
  const IMG = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
  const tam = b => b < 1048576 ? (b / 1024).toFixed(0) + " KB" : (b / 1048576).toFixed(1) + " MB";
  const cacheCorreo = new Map();     // cuenta|msgId → { html, texto }
  let urls = [], overlay = null, estado = { lista: [], i: 0, pestana: "archivo" };

  const blobUrl = (bytes, tipo) => { const u = URL.createObjectURL(new Blob([bytes], { type: tipo })); urls.push(u); return u; };
  const liberar = () => { urls.forEach(u => URL.revokeObjectURL(u)); urls = []; };

  // ---------- Estilos y ventana (se crean una sola vez) ----------
  function crearVentana() {
    if (overlay) return;
    const st = document.createElement("style");
    st.textContent = `
      #vpOv[hidden]{display:none!important}
      #vpOv{position:fixed;inset:0;background:rgba(15,23,42,.62);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px}
      #vpOv .vp{background:#fff;color:#0f172a;border-radius:14px;width:min(1040px,100%);height:min(92vh,900px);display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.35);overflow:hidden;font-family:inherit}
      #vpOv .vp-h{padding:12px 16px;border-bottom:1px solid #e2e8f0;display:flex;gap:10px;align-items:flex-start;justify-content:space-between}
      #vpOv .vp-t{font-weight:700;font-size:15px;word-break:break-all}
      #vpOv .vp-s{font-size:12px;color:#64748b;margin-top:2px;line-height:1.4}
      #vpOv .vp-b{display:flex;gap:6px;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end}
      #vpOv button,#vpOv a.vp-btn{border:1px solid #cbd5e1;background:#fff;color:#0f172a;border-radius:8px;padding:6px 10px;font-size:13px;cursor:pointer;text-decoration:none;font-family:inherit}
      #vpOv button:hover,#vpOv a.vp-btn:hover{background:#eff6ff}
      #vpOv button[disabled]{opacity:.4;cursor:default}
      #vpOv .vp-tabs{display:flex;gap:4px;padding:8px 16px 0;border-bottom:1px solid #e2e8f0}
      #vpOv .vp-tabs button{border:0;border-bottom:3px solid transparent;border-radius:0;background:none;padding:8px 12px;font-weight:600;color:#64748b}
      #vpOv .vp-tabs button.on{color:#1d4ed8;border-bottom-color:#1d4ed8}
      #vpOv .vp-c{flex:1;overflow:auto;padding:14px 16px;background:#f8fafc}
      #vpOv .vp-c img{max-width:100%;max-height:70vh;display:block;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:8px}
      #vpOv .vp-c iframe{width:100%;height:100%;min-height:60vh;border:1px solid #e2e8f0;border-radius:8px;background:#fff}
      #vpOv pre{white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.5;background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:12px;margin:0}
      #vpOv table{border-collapse:collapse;font-size:12px;background:#fff}
      #vpOv td,#vpOv th{border:1px solid #e2e8f0;padding:3px 7px;white-space:nowrap}
      #vpOv .vp-aviso{background:#fffbeb;border:1px solid #fde68a;color:#92400e;border-radius:8px;padding:10px 12px;font-size:13px}
      #vpOv .vp-cfdi{display:flex;gap:14px;flex-wrap:wrap;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:8px 12px;margin-bottom:10px;font-size:12px}
      #vpOv .vp-pie{padding:8px 16px;border-top:1px solid #e2e8f0;display:flex;justify-content:space-between;align-items:center;font-size:12px;color:#64748b}`;
    document.head.appendChild(st);
    overlay = document.createElement("div");
    overlay.id = "vpOv"; overlay.hidden = true;
    overlay.innerHTML = `<div class="vp" role="dialog" aria-modal="true">
      <div class="vp-h"><div><div class="vp-t" id="vpTitulo"></div><div class="vp-s" id="vpSub"></div></div>
        <div class="vp-b"><a class="vp-btn" id="vpBajar" download>⬇ Descargar</a><button id="vpCerrar">✕ Cerrar</button></div></div>
      <div class="vp-tabs"><button data-vp="archivo">📎 Archivo</button><button data-vp="correo">✉️ Correo</button></div>
      <div class="vp-c" id="vpCuerpo"></div>
      <div class="vp-pie"><span id="vpPos"></span><span><button id="vpAnt">◀ Anterior</button> <button id="vpSig">Siguiente ▶</button></span></div>
    </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener("click", ev => { if (ev.target === overlay) cerrar(); });
    overlay.querySelector("#vpCerrar").onclick = cerrar;
    overlay.querySelector("#vpAnt").onclick = () => ir(-1);
    overlay.querySelector("#vpSig").onclick = () => ir(1);
    overlay.querySelector(".vp-tabs").onclick = ev => { const b = ev.target.closest("[data-vp]"); if (b) { estado.pestana = b.dataset.vp; pintar(); } };
    document.addEventListener("keydown", ev => {
      if (overlay.hidden) return;
      if (ev.key === "Escape") cerrar();
      else if (ev.key === "ArrowLeft") ir(-1);
      else if (ev.key === "ArrowRight") ir(1);
    });
  }
  const cerrar = () => { if (!overlay) return; overlay.hidden = true; overlay.querySelector("#vpCuerpo").innerHTML = ""; liberar(); };
  function ir(d) {
    const j = estado.i + d;
    if (j < 0 || j >= estado.lista.length) return;
    estado.i = j; pintar();
  }

  // ---------- Contenido del archivo ----------
  async function htmlArchivo(r) {
    const x = extDe(r.nombre);
    if (r.error) return `<div class="vp-aviso">⚠ ${esc(r.error)}. El archivo no se puede mostrar.</div>`;
    if (IMG[x]) return `<img src="${blobUrl(r.bytes, IMG[x])}" alt="${esc(r.nombre)}">`;
    if (x === "heic" || x === "heif") return `<div class="vp-aviso">Las fotos HEIC/HEIF no se pueden mostrar en el navegador. Usa «Descargar» para verla.</div>`;
    if (x === "pdf") return `<iframe src="${blobUrl(r.bytes, "application/pdf")}" title="${esc(r.nombre)}"></iframe>`;
    if (x === "xml") {
      const texto = new TextDecoder().decode(r.bytes.subarray(0, 250000));
      const c = r.cfdi;
      const resumen = c ? `<div class="vp-cfdi"><span><b>CFDI</b> tipo ${esc(c.tipo)}</span><span><b>Fecha</b> ${esc((c.fecha || "").slice(0, 10))}</span>
        <span><b>Emisor</b> ${esc(c.emisor)} ${esc(c.nomEmisor)}</span><span><b>Receptor</b> ${esc(c.receptor)}</span><span><b>Total</b> $${esc(c.total)}</span></div>` : "";
      return resumen + `<pre>${esc(texto)}</pre>`;
    }
    if (x === "csv" || x === "txt") return `<pre>${esc(new TextDecoder().decode(r.bytes.subarray(0, 250000)))}</pre>`;
    if (x === "xlsx" || x === "xls") {
      try {
        const X = await XLSX(), wb = X.read(r.bytes, { type: "array", sheetRows: 200 });
        return wb.SheetNames.slice(0, 5).map(n => `<div style="margin-bottom:14px"><div class="vp-s" style="margin-bottom:4px"><b>Hoja:</b> ${esc(n)} (primeras 200 filas)</div>
          <div style="overflow:auto;max-height:60vh">${X.utils.sheet_to_html(wb.Sheets[n], { header: "", footer: "" }).replace(/<\/?(html|head|body|meta)[^>]*>/gi, "")}</div></div>`).join("");
      } catch (e) { return `<div class="vp-aviso">No se pudo abrir el Excel: ${esc(e.message)}</div>`; }
    }
    if (x === "docx" || x === "doc") {
      const t = x === "docx" ? (r.texto || await textoDe(r.nombre, r.bytes)) : "";
      return t ? `<pre>${esc(t)}</pre>` : `<div class="vp-aviso">Este formato de Word no se puede mostrar aquí. Usa «Descargar».</div>`;
    }
    return `<div class="vp-aviso">No hay vista previa para archivos .${esc(x)}. Usa «Descargar».</div>`;
  }

  // ---------- Contenido del correo (se pide a Gmail al momento; solo lectura) ----------
  async function cuerpoCorreo(r) {
    const k = r.cuenta + "|" + r.msgId;
    if (cacheCorreo.has(k)) return cacheCorreo.get(k);
    if (!activa(r.cuenta)) throw new Error(`Para ver el correo, activa la cuenta ${r.cuenta} (botón 🔑 Activar en la pestaña Gmail).`);
    const m = await api(r.cuenta, `messages/${r.msgId}?format=full`);
    const partes = [];
    const rec = p => { if (/^text\/(html|plain)$/.test(p.mimeType || "") && !p.filename) partes.push(p); (p.parts || []).forEach(rec); };
    rec(m.payload || {});
    const leer = async p => {
      const d = p.body?.data || (p.body?.attachmentId ? (await api(r.cuenta, `messages/${r.msgId}/attachments/${p.body.attachmentId}`)).data : "");
      return d ? new TextDecoder("utf-8").decode(b64u(d)) : "";
    };
    const ph = partes.find(p => p.mimeType === "text/html"), pt = partes.find(p => p.mimeType === "text/plain");
    const res = { html: ph ? await leer(ph) : "", texto: pt ? await leer(pt) : "" };
    cacheCorreo.set(k, res);
    return res;
  }
  async function htmlCorreo(r) {
    try {
      const c = await cuerpoCorreo(r);
      if (c.html) {
        // Sin scripts y sin cargar nada externo (imágenes remotas, rastreadores): solo se ve el texto y el formato
        const doc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"><base target="_blank">` + c.html;
        return `<iframe sandbox="" srcdoc="${doc.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}" title="Correo"></iframe>`;
      }
      if (c.texto) return `<pre>${esc(c.texto)}</pre>`;
      return `<div class="vp-aviso">Este correo no trae texto, solo adjuntos.</div>`;
    } catch (e) { return `<div class="vp-aviso">${esc(e.message)}</div>`; }
  }

  // ---------- Pintar ----------
  async function pintar() {
    const r = estado.lista[estado.i]; if (!r) return;
    liberar();
    const q = s => overlay.querySelector(s);
    q("#vpTitulo").textContent = r.nombre;
    q("#vpSub").innerHTML = `${tam(r.bytes.length)}${r.zip ? " · 📦 " + esc(r.zip) : ""} · De ${esc(r.deNombre || r.de)} &lt;${esc(r.de)}&gt;<br>${esc(r.asunto || "(sin asunto)")} · ${r.fechaCorreo.toLocaleDateString("es-MX")} · 📧 ${esc(r.cuenta)}`;
    q("#vpPos").textContent = `${estado.i + 1} de ${estado.lista.length}`;
    q("#vpAnt").disabled = estado.i === 0; q("#vpSig").disabled = estado.i === estado.lista.length - 1;
    overlay.querySelectorAll("[data-vp]").forEach(b => b.classList.toggle("on", b.dataset.vp === estado.pestana));
    const bajar = q("#vpBajar"); bajar.href = blobUrl(r.bytes, "application/octet-stream"); bajar.download = r.nombre;
    const cuerpo = q("#vpCuerpo"), mia = r;
    cuerpo.innerHTML = '<div class="vp-s">Cargando…</div>';
    const html = estado.pestana === "correo" ? await htmlCorreo(r) : await htmlArchivo(r);
    if (estado.lista[estado.i] !== mia) return;          // se cambió de documento mientras cargaba
    cuerpo.innerHTML = html; cuerpo.scrollTop = 0;
  }

  return {
    /** Abre la vista previa de `r`; `lista` permite pasar al anterior/siguiente con los botones o las flechas del teclado. */
    abrir(r, lista, pestana = "archivo") {
      crearVentana();
      estado = { lista: lista && lista.length ? lista : [r], i: 0, pestana };
      estado.i = Math.max(0, estado.lista.indexOf(r));
      overlay.hidden = false; pintar();
    },
    cerrar
  };
}
