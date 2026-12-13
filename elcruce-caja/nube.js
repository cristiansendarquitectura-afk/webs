'use strict';
/* Caja El Cruce · ETAPA 2 (13-dic-2026): subir las ventas a la nube (Firebase Firestore) para verlas en vivo desde el celular.
   La caja SIEMPRE vende sin internet: esto corre aparte. Cada venta pendiente (subida = 0) se escribe con su propio id
   (set idempotente: si se reenvía, se pisa a sí misma y no se duplica) y recién después se marca subida = 1.
   También sube los productos que cambiaron (stock), los borrados, los cierres de caja y un resumen (stock bajo + latido). */
const FB_VER = '10.12.2', FB_URL = `https://www.gstatic.com/firebasejs/${FB_VER}/`;
let FB = null, SYNC_ON = false, OTRA_VEZ = false, ULTIMA_OK = 0;

async function nubeCfg() { return getMeta('nube', null); }   // {config, tienda, email, emulador?}
function leerConfigPegada(txt) {
  const o = {}; for (const m of String(txt).matchAll(/["']?(\w+)["']?\s*:\s*["']([^"']+)["']/g)) o[m[1]] = m[2];
  return o.apiKey && o.projectId ? o : null;
}
async function cargarFB(cfg) {
  if (FB) return FB;
  const [app, auth, fs] = await Promise.all([import(FB_URL + 'firebase-app.js'), import(FB_URL + 'firebase-auth.js'), import(FB_URL + 'firebase-firestore.js')]);
  const a = app.initializeApp(cfg.config, 'caja');
  const au = auth.getAuth(a), db = fs.getFirestore(a);
  if (cfg.emulador) { auth.connectAuthEmulator(au, 'http://127.0.0.1:9099', {disableWarnings: true}); fs.connectFirestoreEmulator(db, '127.0.0.1', 8080); }
  FB = {A: auth, F: fs, auth: au, db}; return FB;
}
async function nubeEntrar(cfg, pass) { const fb = await cargarFB(cfg); await fb.A.signInWithEmailAndPassword(fb.auth, cfg.email, pass); }
async function nubeSalir() { if (FB) await FB.A.signOut(FB.auth); }
const conPlazo = (p, ms) => Promise.race([p, new Promise((_, mal) => setTimeout(() => mal(new Error('plazo')), ms))]);

async function sincronizar() {
  if (SYNC_ON) { OTRA_VEZ = true; return; } const cfg = await nubeCfg();
  if (!cfg) return estadoNube('sin configurar');
  if (!navigator.onLine) return estadoNube('sin internet');
  SYNC_ON = true;
  try {
    const fb = await conPlazo(cargarFB(cfg), 20000); await fb.auth.authStateReady();
    if (!fb.auth.currentUser) return estadoNube('falta iniciar sesión');
    const {F, db} = fb, T = ['tiendas', cfg.tienda];
    // 1) ventas pendientes (nuevas o anuladas después)
    const pend = await rq(st('ventas').index('subida').getAll(0));
    for (let i = 0; i < pend.length; i += 400) {
      const lote = pend.slice(i, i + 400), b = F.writeBatch(db);
      lote.forEach(v => { const {subida, ...limpia} = v; b.set(F.doc(db, ...T, 'ventas', v.id), {...limpia, subidaT: F.serverTimestamp()}); });
      await conPlazo(b.commit(), 30000);
      for (const v of lote) { const ahora = await rq(st('ventas').get(v.id)); if (ahora && ahora.anulada === v.anulada) { ahora.subida = 1; await poner('ventas', ahora); } }
    }
    // 2) productos que cambiaron desde la última vez + los borrados
    const desde = await getMeta('nubeProdT', 0), t0 = Date.now();
    const camb = PROD.filter(p => (p.actualizado || 0) > desde);
    for (let i = 0; i < camb.length; i += 400) { const b = F.writeBatch(db); camb.slice(i, i + 400).forEach(p => b.set(F.doc(db, ...T, 'productos', p.id), p)); await conPlazo(b.commit(), 30000); }
    const borr = await getMeta('prodBorrados', []);
    if (borr.length) { const b = F.writeBatch(db); borr.forEach(id => b.delete(F.doc(db, ...T, 'productos', id))); await conPlazo(b.commit(), 30000); await setMeta('prodBorrados', []); }
    await setMeta('nubeProdT', t0);
    // 3) cierres y fondos de caja que cambiaron
    const diasCierre = await getMeta('cierresPend', []);
    for (const d of diasCierre) await conPlazo(F.setDoc(F.doc(db, ...T, 'cierres', d), {dia: d, fondo: await getMeta('fondo:' + d, 0), cierre: await getMeta('cierre:' + d, null)}), 20000);
    if (diasCierre.length) await setMeta('cierresPend', []);
    // 4) resumen: stock bajo + latido (cada 5 min o si hubo cambios), para que el panel sepa que la caja está viva
    const hubo = pend.length || camb.length || borr.length || diasCierre.length;
    if (hubo || Date.now() - (await getMeta('nubeLatido', 0)) > 5 * 60 * 1000) {
      const bajos = PROD.filter(p => (p.minimo || 0) > 0 && (p.stock ?? 0) <= p.minimo).sort((a, b) => (a.stock ?? 0) - (b.stock ?? 0)).slice(0, 200).map(p => ({n: p.nombre, s: p.stock ?? 0, m: p.minimo}));
      await conPlazo(F.setDoc(F.doc(db, ...T, 'resumen', 'caja'), {latido: Date.now(), productos: PROD.length, bajos, version: 'v0.2'}), 20000);
      await setMeta('nubeLatido', Date.now());
    }
    ULTIMA_OK = Date.now(); estadoNube('ok');
  } catch (e) { console.error('sync', e); estadoNube('error', e); }
  finally { SYNC_ON = false; if (OTRA_VEZ) { OTRA_VEZ = false; setTimeout(sincronizar, 300); } }
}
async function estadoNube(est, e) {
  const n = (await rq(st('ventas').index('subida').getAll(0))).length, el = $('sync'); if (!el) return;
  const pend = n ? `${n} venta${n === 1 ? '' : 's'} por subir` : '';
  el.textContent = est === 'ok' ? (n ? pend : `☁ Al día · ${hora(ULTIMA_OK)}`)
    : est === 'sin configurar' ? (pend ? pend + ' · nube sin conectar' : 'Nube sin conectar')
    : est === 'sin internet' ? `Sin internet${pend ? ' · ' + pend : ''} (se suben solas al volver)`
    : est === 'falta iniciar sesión' ? 'Nube: falta iniciar sesión (Ajustes)'
    : `Nube con error · ${pend || 'reintentando'}`;
  el.style.background = est === 'ok' && !n ? 'rgba(18,128,92,.55)' : 'rgba(255,255,255,.15)';
}
window.addEventListener('online', () => sincronizar());
window.addEventListener('offline', () => estadoNube('sin internet'));
setInterval(sincronizar, 60 * 1000);
