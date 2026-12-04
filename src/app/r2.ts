/**
 * Parte de arriba del Radar del artefacto (RADAR2=1), diseño aprobado el 4-dic:
 * tres números (negados, fill rate, preparadas) contra el periodo anterior, motivos en barras,
 * negados por día y dos tablas nuevas (ubicaciones a contar y códigos que se repiten).
 * Todo sale de los mismos datos y reglas de la página: negados = meta.totalNegados, fill rate = fillRateCD,
 * motivos = la regla de la dona (cada línea cuenta una vez, el primer día que se negó).
 */
import type { RadarNegados, VistaAgregada } from '../core/negados/radar';
import { KEEP_DAYS } from '../core/negados/radar';
import type { DiaResumen } from '../core/negados/tipos';
import { addDays } from '../core/comun/fechas';
import { fillRateCD, motLabel } from '../core/negados/motivos';
import type { Resumen } from './resumen';
import * as XLSX from 'xlsx';
import { esc, fmtInt, fmtPct, cCambio } from './ui/formato';
import { aviso, descargar } from './ui/avisos';

export type Tipo = 'dia' | 'semana' | 'mes';
export interface Periodo { tipo: () => Tipo; anterior: () => [string, string] | null }

const FISICO = 'Físico no se encuentra';
const NOMBRE: Record<Tipo, [string, string]> = { dia: ['día anterior', 'en el día'], semana: ['semana anterior', 'en la semana'], mes: ['mes anterior', 'en el mes'] };
const DOW = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const CALC = [
  '<b>Fuente:</b> el Rpt_OrdenesPreparacion del ERP. Se sube por la página de carga y se procesa solo; esta página lee el resultado.',
  '<b>Línea:</b> un código dentro de un pedido. Si el reporte repite el mismo pedido y código, cuenta una sola vez.',
  '<b>Día:</b> la Fecha Actualizado (cuando se cerró la línea); si viene vacía, la Fecha Enviado Revisión. Desde el 12 nov la línea cuenta el primer día que se mandó a revisión, con su último resultado.',
  '<b>Negada:</b> cantidad preparada en 0. <b>Preparada:</b> cantidad preparada mayor que 0. Cada línea cuenta una sola vez, el primer día que se negó.',
  '<b>Motivo:</b> el que anota el preparador en el ERP. «Sin motivo»: la línea se cerró entre dos cargas y el ERP ya había borrado el motivo.',
  '<b>Fill rate</b> = preparadas ÷ (preparadas + negadas − negadas de pedidos en cero). Pedido en cero: todas sus líneas cerradas y ninguna preparada. Se mide por líneas.',
  '<b>Líneas preparadas:</b> las preparadas que se cerraron en el periodo. Los tres números se comparan con el día, la semana o el mes anterior.',
  '<b>Ubicaciones a contar:</b> la Ubicación 1 de las líneas negadas por «Físico no se encuentra»; Días = en cuántos días se negó ahí. <b>Códigos que se repiten:</b> los códigos negados en más días, por cualquier motivo. En Día se ven los últimos 7 días; en Semana y Mes, el periodo.',
  '<b>Zonas:</b> no cuentan las ubicaciones que no son de Nejapa (HC, PV, CL, tránsitos de Bazinni y Matco, Rototec Constru y traslado Mobu).',
];

/** Líneas (pedido|código) del día que se negaron por primera vez, con la misma regla de la dona. */
function nuevas(H: RadarNegados['history'], d: string): string[] {
  const mo = (H[d] as DiaResumen | undefined)?.mot;
  if (!mo || !mo.l) return [];
  const antes = new Set<string>(), desde = addDays(d, -KEEP_DAYS);
  for (const x of Object.keys(H)) if (x < d && x >= desde) { const l = (H[x] as DiaResumen | undefined)?.mot?.l; if (l) Object.keys(l).forEach((k) => antes.add(k)); }
  return Object.keys(mo.l).filter((k) => !antes.has(k));
}

export function montarR2(resumen: Resumen, radar: RadarNegados, per: Periodo) {
  const tab = document.getElementById('tab-resumen');
  if (!tab) return;
  const box = document.createElement('div');
  box.id = 'r2top';
  tab.prepend(box);
  // lo que ahora está arriba no se repite abajo
  ['kpiNegados', 'kpiTotal'].forEach((id) => { const k = document.getElementById(id)?.closest<HTMLElement>('.kpi'); if (k) k.style.display = 'none'; });
  ['motDonaCard', 'historyCard'].forEach((id) => { const e = document.getElementById(id); if (e) e.style.display = 'none'; });
  document.getElementById('vxMotCard')?.classList.add('r2-card');
  // barra fija: secciones, Descargar HTML y el selector de periodo quedan arriba al desplazarse
  const nav = document.querySelector<HTMLElement>('.navrow'), per2 = document.querySelector<HTMLElement>('.per2'), hdr = document.querySelector<HTMLElement>('header.vxh');
  if (nav && per2 && hdr) { const fija = document.createElement('div'); fija.className = 'r2-fija'; hdr.insertAdjacentElement('afterend', fija); fija.append(nav, per2); }
  // «Cómo se calcula»: cerrado, con lo que muestra esta página
  const calc = document.querySelector<HTMLElement>('.vxf-calc');
  if (calc) calc.innerHTML = '<details><summary>Cómo se calcula</summary><ul>' + CALC.map((x) => '<li>' + x + '</li>').join('') + '</ul></details>';
  let ubDet: Map<string, { ub: string; sku: string; n: number; d: Set<string>; u: number }> = new Map(), ubTxt = '';

  const H = radar.history;
  const sumaNeg = (ds: string[]) => ds.reduce((a, d) => a + ((H[d] as DiaResumen | undefined)?.meta?.totalNegados || 0), 0);

  const render = (vm: VistaAgregada) => {
    const t = per.tipo(), [nAnt, nEn] = NOMBRE[t];
    const dias = radar.diasEnRango(vm.rangeFrom, vm.rangeTo);
    const neg = vm.meta.totalNegados || 0, prep = vm.meta.totalPreparados || 0, fr = fillRateCD(H, dias).pct;
    const a = per.anterior(), dA = a ? radar.diasEnRango(a[0], a[1]) : [];
    const negA = dA.length ? sumaNeg(dA) : null, frA = dA.length ? fillRateCD(H, dA).pct : null;
    const dif = negA == null ? '' : (neg - negA <= 0 ? '<span class="r2-ok">' : '<span class="r2-mal">') + (neg - negA > 0 ? '+' : '−') + fmtInt(Math.abs(neg - negA)) + ' vs. ' + nAnt + '</span>';

    // motivos del periodo (misma cuenta que la dona)
    const mot = resumen.motivosRango(dias);
    const filas = Object.keys(mot.cuenta).filter((k) => mot.cuenta[k] > 0).map((k) => ({ n: motLabel(k), v: mot.cuenta[k], g: !k }));
    filas.sort((x, y) => (x.g === y.g ? y.v - x.v : x.g ? 1 : -1));
    if (mot.sd) filas.push({ n: 'Sin dato (antes del registro)', v: mot.sd, g: true });
    const mx = Math.max(1, ...filas.map((f) => f.v));

    // negados por día: en Día los últimos 6 días con datos hasta el elegido; en Semana y Mes, los días del periodo
    const todos = radar.dias();
    const barras = t === 'dia' ? todos.filter((d) => d <= vm.rangeTo).slice(-6) : dias;
    const vals = barras.map((d) => (H[d] as DiaResumen | undefined)?.meta?.totalNegados || 0), bmx = Math.max(1, ...vals);
    const sel = new Set(t === 'dia' ? [vm.rangeTo] : dias);

    // ubicaciones a contar y códigos que se repiten: Día = últimos 7 días hasta el elegido; Semana y Mes = el periodo
    const ventana = t === 'dia' ? todos.filter((d) => d <= vm.rangeTo && d > addDays(vm.rangeTo, -7)) : dias;
    const U = new Map<string, { n: number; d: Set<string> }>(), C = new Map<string, { n: number; d: Set<string> }>();
    const det: typeof ubDet = new Map();
    for (const d of ventana) {
      const mo = (H[d] as DiaResumen | undefined)?.mot;
      if (!mo || !mo.l) continue;
      for (const k of nuevas(H, d)) {
        const r = mo.l[k], cod = k.split('|')[1] || '';
        const c = C.get(cod) || { n: 0, d: new Set<string>() }; c.n++; c.d.add(d); C.set(cod, c);
        const ui = r.length > 4 ? r[4] : null, ub = mo.u && ui != null ? mo.u[ui] : null;
        if (ub && mo.k[r[0]] === FISICO) {
          const u = U.get(ub) || { n: 0, d: new Set<string>() }; u.n++; u.d.add(d); U.set(ub, u);
          const kk = ub + '|' + cod, x = det.get(kk) || { ub, sku: cod, n: 0, d: new Set<string>(), u: 0 }; x.n++; x.d.add(d); x.u += (r.length > 3 ? (r[3] as number | null) : null) || 0; det.set(kk, x);
        }
      }
    }
    const top = (M: Map<string, { n: number; d: Set<string> }>) => [...M].sort((x, y) => y[1].d.size - x[1].d.size || y[1].n - x[1].n).slice(0, 6);
    const tabla = (cab: string, M: Map<string, { n: number; d: Set<string> }>) => {
      const L = top(M);
      return L.length ? '<table class="r2-tb"><tr><th>' + cab + '</th><th class="r">Días</th><th class="r">Negados</th></tr>' +
        L.map(([k, v]) => '<tr><td>' + esc(k) + '</td><td class="r">' + v.d.size + '</td><td class="r">' + fmtInt(v.n) + '</td></tr>').join('') + '</table>'
        : '<p class="q">Sin datos</p>';
    };
    const vtxt = t === 'dia' ? '7 días' : t === 'semana' ? 'la semana' : 'el mes';
    ubDet = det; ubTxt = ventana.length ? ventana[0] + '_a_' + ventana[ventana.length - 1] : '';

    box.innerHTML =
      '<div class="r2-k">' +
        '<div class="r2-kc"><div class="r2-kl">Líneas negadas</div><div class="r2-kv tabular">' + fmtInt(neg) + '</div><div class="r2-ks">' + dif + '</div></div>' +
        '<div class="r2-kc"><div class="r2-kl">Fill rate</div><div class="r2-kv tabular">' + (fr == null ? '—' : fmtPct(fr)) + '</div><div class="r2-ks">' + (frA == null ? '' : nAnt + ' ' + fmtPct(frA)) + '</div></div>' +
        '<div class="r2-kc"><div class="r2-kl">Líneas preparadas</div><div class="r2-kv tabular">' + fmtInt(prep) + '</div><div class="r2-ks">cerradas ' + nEn + '</div></div>' +
      '</div>' +
      '<div class="r2-g2">' +
        '<div class="r2-cd"><p class="r2-ct">Por qué se niega</p>' + (filas.length ? filas.map((f) =>
          '<div class="r2-br"><span>' + esc(f.n) + '</span><div class="r2-bt"><div class="r2-bf' + (f.g ? ' g' : '') + '" style="width:' + Math.max(1, f.v / mx * 100).toFixed(1) + '%"></div></div><span class="r tabular">' + fmtInt(f.v) + '</span></div>').join('')
          : '<p class="q">Sin negados</p>') + '</div>' +
        '<div class="r2-cd"><p class="r2-ct">Negados por día</p><div class="r2-col">' + barras.map((d, i) =>
          '<div class="r2-c"' + (radar.isPartialDay(d) ? ' title="Día en curso"' : '') + '><div class="r2-cv tabular">' + fmtInt(vals[i]) + '</div><div class="r2-cb' + (sel.has(d) ? ' on' : '') + (radar.isPartialDay(d) ? ' pa' : '') +
          '" style="height:' + Math.max(2, vals[i] / bmx * 100).toFixed(1) + 'px"></div><div class="r2-cl' + cCambio(d) + '">' + (barras.length > 8 ? '' : DOW[new Date(d + 'T12:00:00').getDay()] + ' ') + (+d.slice(8, 10)) + '</div></div>').join('') + '</div></div>' +
      '</div>' +
      '<div class="r2-g2 r2-eq">' +
        '<div class="r2-cd"><div class="r2-ch"><p class="r2-ct">Ubicaciones a contar <span>· físico no se encuentra, ' + vtxt + '</span></p>' + (det.size ? '<button type="button" class="r2-dl" id="r2UbDl">Descargar Excel</button>' : '') + '</div>' + tabla('Ubicación', U) + '</div>' +
        '<div class="r2-cd"><p class="r2-ct">Códigos que se repiten <span>· ' + vtxt + '</span></p>' + tabla('SKU', C) + '</div>' +
      '</div>';
    document.getElementById('r2UbDl')?.addEventListener('click', () => excelUb());
  };

  /** Excel: ubicación y SKU de cada línea negada por «Físico no se encuentra» en la misma ventana de la tabla. */
  const excelUb = () => {
    try {
      const sk = (radar.store as unknown as { skus?: Record<string, [string, string, string]> }).skus || {};
      const filas = [...ubDet.values()].sort((a, b) => b.d.size - a.d.size || b.n - a.n || (a.ub < b.ub ? -1 : 1))
        .map((x) => ({ 'Ubicación': x.ub, 'SKU': x.sku, 'Descripción': (sk[x.sku] || [''])[0], 'Días': x.d.size, 'Líneas negadas': x.n, 'Unidades negadas': x.u }));
      const ws = XLSX.utils.json_to_sheet(filas);
      ws['!cols'] = [14, 12, 48, 8, 14, 16].map((w) => ({ wch: w }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Físico no se encuentra');
      descargar(new Blob([XLSX.write(wb, { type: 'array', bookType: 'xlsx' })], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'Ubicaciones_a_contar_' + ubTxt + '.xlsx');
    } catch (e) { console.error(e); aviso('err', 'No se pudo generar el Excel: ' + ((e as Error)?.message || 'error')); }
  };

  const prev = resumen.alCambiar;
  resumen.alCambiar = (vm) => { prev?.(vm); render(vm); };
  if (resumen.vm) render(resumen.vm);
}
