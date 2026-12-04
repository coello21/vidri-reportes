/**
 * Selector de periodo como el de Productividad (solo en el artefacto y su copia, RADAR2=1):
 * Día / Semana / Mes, año y ‹ › con el periodo. Usa el mismo Resumen.elegir(desde, hasta) del Radar,
 * así que los números son los mismos de la página (un rango = los días con datos de ese periodo).
 */
import type { Resumen } from './resumen';
import type { RadarNegados } from '../core/negados/radar';

type Tipo = 'dia' | 'semana' | 'mes';
const MES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DOW = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const p2 = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate());
const lunes = (f: string) => { const d = new Date(f + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return iso(d); };
const clave = (t: Tipo, f: string) => (t === 'dia' ? f : t === 'semana' ? lunes(f) : f.slice(0, 7));

function etiqueta(t: Tipo, p: string): string {
  if (t === 'mes') return MES[+p.slice(5, 7) - 1] + ' ' + p.slice(0, 4);
  const d = new Date(p + 'T00:00:00Z');
  if (t === 'dia') return DOW[d.getUTCDay()] + ', ' + d.getUTCDate() + ' de ' + MES[d.getUTCMonth()];
  const e = new Date(d); e.setUTCDate(e.getUTCDate() + 6);
  const m1 = MES[d.getUTCMonth()], m2 = MES[e.getUTCMonth()];
  return 'semana ' + d.getUTCDate() + (m1 !== m2 ? ' de ' + m1 : '') + ' – ' + e.getUTCDate() + ' de ' + m2;
}

export function selectorPeriodo(resumen: Resumen, radar: RadarNegados): { tipo: () => Tipo; anterior: () => [string, string] | null } {
  let tipo: Tipo = 'dia';
  const bar = document.createElement('div');
  bar.className = 'per2';
  bar.innerHTML =
    '<div class="per2-g"><button type="button" data-t="dia">Día</button><button type="button" data-t="semana">Semana</button><button type="button" data-t="mes">Mes</button>' +
    '<select aria-label="Año"></select></div>' +
    '<div class="per2-g"><button type="button" class="ant" aria-label="Periodo anterior">‹</button><button type="button" class="sig" aria-label="Periodo siguiente">›</button><span class="lb">—</span></div>';
  const viejo = document.querySelector<HTMLElement>('.period');
  if (viejo) { viejo.removeAttribute('data-show'); viejo.hidden = true; viejo.style.display = 'none'; viejo.insertAdjacentElement('afterend', bar); } // al cambiar de pestaña no vuelve a salir else document.body.prepend(bar);
  const sel = bar.querySelector('select') as HTMLSelectElement;
  const ant = bar.querySelector('.ant') as HTMLButtonElement, sig = bar.querySelector('.sig') as HTMLButtonElement, lb = bar.querySelector('.lb') as HTMLElement;

  /** periodos con datos del tipo elegido → días con datos de cada uno, del más viejo al más nuevo */
  const periodos = () => {
    const M = new Map<string, string[]>();
    radar.dias().forEach((d) => { const k = clave(tipo, d); const a = M.get(k); if (a) a.push(d); else M.set(k, [d]); });
    return M;
  };
  const actual = () => (resumen.desde ? clave(tipo, resumen.hasta || resumen.desde) : null);
  const ir = (k: string) => { const ds = periodos().get(k); if (ds && ds.length) resumen.elegir(ds[0], ds[ds.length - 1]); };

  const pintar = () => {
    bar.querySelectorAll<HTMLButtonElement>('[data-t]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.t === tipo)));
    const L = [...periodos().keys()].sort(), p = actual(), i = p ? L.indexOf(p) : -1;
    const anios = [...new Set(L.map((k) => k.slice(0, 4)))].sort().reverse();
    sel.innerHTML = anios.map((a) => '<option value="' + a + '">' + a + '</option>').join('');
    if (p) sel.value = p.slice(0, 4);
    ant.disabled = i <= 0; sig.disabled = i < 0 || i >= L.length - 1;
    lb.textContent = p ? etiqueta(tipo, p) : '—';
  };

  bar.querySelectorAll<HTMLButtonElement>('[data-t]').forEach((b) => b.addEventListener('click', () => {
    tipo = b.dataset.t as Tipo;
    const p = actual(); if (p) ir(p); else pintar();
  }));
  const mover = (n: number) => { const L = [...periodos().keys()].sort(), p = actual(), i = p ? L.indexOf(p) : -1; if (i >= 0 && L[i + n]) ir(L[i + n]); };
  ant.addEventListener('click', () => mover(-1));
  sig.addEventListener('click', () => mover(1));
  sel.addEventListener('change', () => { const L = [...periodos().keys()].sort().filter((k) => k.slice(0, 4) === sel.value); if (L.length) ir(L[L.length - 1]); });

  // cada vez que el Resumen cambia de periodo (también al leer los días anteriores), se repinta
  const prev = resumen.alCambiar;
  resumen.alCambiar = (vm) => { prev?.(vm); pintar(); };
  pintar();
  return {
    tipo: () => tipo,
    /** primer y último día con datos del periodo anterior al elegido (mismo tipo) */
    anterior: () => {
      const M = periodos(), L = [...M.keys()].sort(), p = actual(), i = p ? L.indexOf(p) : -1;
      const ds = i > 0 ? M.get(L[i - 1]) : null;
      return ds && ds.length ? [ds[0], ds[ds.length - 1]] : null;
    },
  };
}
