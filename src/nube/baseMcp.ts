/**
 * Lectura de la base por el conector de Supabase de Claude (para el Radar publicado como artefacto).
 * Mismas lecturas que BaseSupabase, en trozos pequeños (cada respuesta del conector debe ser liviana).
 * Solo lee: el artefacto no carga Excel ni guarda nada (eso lo hace el pipeline).
 */
import type { Dia, StoreRadar } from '../core/negados/tipos';
import type { BaseDatos, FiltroPedidos, Meta, Progreso } from './base';
import { conReintentos, enParalelo } from './base';
import type { FilaPedido } from './filas';

export const PROYECTO = 'mtyhrvvclqfhhwipfrli';
export const SERVIDOR = 'Supabase';
/** Tamaño máximo de una respuesta del conector (bytes de JSON). */
const LIMITE = 150_000;
/** Radar del artefacto nuevo: sin prepSkus (solo servía para el Excel de «Negados por preparador», que no va). */
const SIN_PREP = import.meta.env.VITE_RADAR2 === '1';
/** Leer de radar_z (copia comprimida que guarda el pipeline) en vez de radar_dias/radar_store: mismos datos, ~6 veces menos consultas. */
const Z = SIN_PREP;

const sigDia = (f: string) => { const d = new Date(f + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
/** gzip + base64 → objeto (lo mismo que guardó el pipeline con json.dumps). */
async function descomprimir(b64: string): Promise<unknown> {
  const bin = atob(b64), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  const txt = await new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  return JSON.parse(txt);
}

interface Mcp { callTool(server: string, tool: string, input?: unknown, opc?: unknown): Promise<{ payload?: unknown; content?: { type: string; text?: string }[] }> }

/** Filas de la respuesta de execute_sql: vienen entre <untrusted-data-…> y </untrusted-data-…> (solo datos). */
export function filasDe(x: unknown): Record<string, unknown>[] {
  for (let i = 0; i < 6 && x != null; i++) {
    if (Array.isArray(x)) return x as Record<string, unknown>[];
    if (typeof x === 'string') {
      const e = x.lastIndexOf('</untrusted-data-'), o = e < 0 ? -1 : x.lastIndexOf('<untrusted-data-', e), g = o < 0 ? -1 : x.indexOf('>', o);
      try { x = JSON.parse(g > 0 ? x.slice(g + 1, e) : x); } catch { throw new Error('respuesta de la base incompleta'); }
      continue;
    }
    if (typeof x === 'object') { const r = (x as Record<string, unknown>).result ?? (x as Record<string, unknown>).rows; if (r === undefined) break; x = r; continue; }
    break;
  }
  throw new Error('respuesta inesperada de la base');
}

const txt = (s: string) => "'" + s.replace(/'/g, "''") + "'";
const num = (n: number) => { if (!Number.isFinite(n)) throw new Error('número inválido'); return String(Math.trunc(n)); };

export class BaseMcp implements BaseDatos {
  constructor(private mcp: Mcp) {}

  /** Una consulta de solo lectura. */
  private async sql(query: string): Promise<Record<string, unknown>[]> {
    return conReintentos(async () => {
      const r = await this.mcp.callTool(SERVIDOR, 'execute_sql', { project_id: PROYECTO, query }, { cache: false });
      return filasDe(r.payload !== undefined ? r.payload : r.content?.[0]?.text);
    }, 5, 3000); // el conector limita las consultas por minuto: espera 3, 6, 12 y 24 s
  }

  /** radar_z: la copia comprimida que guarda el pipeline (mismos datos). Lee las claves pedidas en trozos y las descomprime. */
  private async leerZ(donde: string): Promise<Map<string, unknown>> {
    const ls = (await this.sql('select clave, bytes from radar_z where ' + donde + ' order by clave')).map((r) => ({ c: String(r.clave), b: Number(r.bytes || 0) }));
    const grupos: string[][] = [];
    let g: string[] = [], tot = 0;
    for (const { c, b } of ls) { if (tot + b > LIMITE && g.length) { grupos.push(g); g = []; tot = 0; } g.push(c); tot += b; }
    if (g.length) grupos.push(g);
    const partes = new Map<string, string>();
    (await enParalelo(grupos.map((gr) => async () => this.sql('select clave, z from radar_z where clave in (' + gr.map(txt).join(',') + ')')), 2))
      .flat().forEach((r) => partes.set(String(r.clave), String(r.z)));
    const bases = new Map<string, string[]>();
    for (const { c } of ls) { const [base, i] = c.split('#'); const a = bases.get(base) || []; a[Number(i)] = partes.get(c) || ''; bases.set(base, a); }
    const out = new Map<string, unknown>();
    for (const [base, a] of bases) out.set(base, await descomprimir(a.join('')));
    return out;
  }

  async leerDias(desde: string, progreso?: Progreso, antesDe?: string) {
    if (!Z) return this.leerDiasDirecto(desde, progreso, antesDe);
    const w = 'fecha >= ' + txt(desde) + (antesDe ? ' and fecha < ' + txt(antesDe) : '');
    // días cuya copia comprimida no está al día (otro «actualizado»): esos se leen directo de radar_dias
    const viejos = (await this.sql("select d.fecha::text f from radar_dias d where " + w + " and not exists (select 1 from radar_z z where z.clave = 'dia/' || d.fecha::text || '#0' and z.origen = d.actualizado)")).map((r) => String(r.f));
    const M = await this.leerZ("clave >= " + txt('dia/' + desde) + (antesDe ? ' and clave < ' + txt('dia/' + antesDe) : " and clave < 'dia/9'"));
    progreso?.('Negados por día', 100);
    const out: { fecha: string; data: Dia }[] = [];
    for (const [base, data] of M) { const f = base.slice(4); if (!viejos.includes(f)) out.push({ fecha: f, data: data as Dia }); }
    for (const f of viejos) { const r = await this.leerDiasDirecto(f, undefined, sigDia(f)); out.push(...r); }
    return out.sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
  }

  async leerDiasDirecto(desde: string, progreso?: Progreso, antesDe?: string) {
    const w = 'fecha >= ' + txt(desde) + (antesDe ? ' and fecha < ' + txt(antesDe) : '');
    const D = SIN_PREP ? "(data - 'prepSkus')" : 'data';
    const fechas = (await this.sql('select fecha::text f, octet_length(' + D + '::text) b from radar_dias where ' + w + ' order by fecha')).map((r) => ({ f: String(r.f), b: Number(r.b || 0) }));
    // varios días por consulta mientras quepan (menos llamadas al conector); un día muy grande se lee por partes
    const grupos: { f: string[]; grande: boolean }[] = [];
    let g: string[] = [], tot = 0;
    for (const { f, b } of fechas) {
      if (b > LIMITE) { grupos.push({ f: [f], grande: true }); continue; }
      if (tot + b > LIMITE && g.length) { grupos.push({ f: g, grande: false }); g = []; tot = 0; }
      g.push(f); tot += b;
    }
    if (g.length) grupos.push({ f: g, grande: false });
    let hechas = 0;
    const partes = await enParalelo(grupos.map((gr) => async () => {
      let rows: { fecha: string; data: Dia }[];
      if (gr.grande) {
        const data = await this.jsonPorPartes('radar_dias', 'fecha = ' + txt(gr.f[0]), [], SIN_PREP ? ['prepSkus'] : []);
        rows = [{ fecha: gr.f[0], data: data as Dia }];
      } else {
        rows = (await this.sql('select fecha::text fecha, ' + D + ' data from radar_dias where fecha in (' + gr.f.map(txt).join(',') + ') order by fecha')).map((r) => ({ fecha: String(r.fecha), data: r.data as Dia }));
      }
      progreso?.('Negados por día', Math.round(++hechas / grupos.length * 100));
      return rows;
    }), 2);
    return partes.flat();
  }

  /** Lee data #> ruta de una fila en trozos de menos de LIMITE bytes (objetos con muchas claves: por rangos de claves). */
  private async jsonPorPartes(tabla: string, donde: string, ruta: string[], sin: string[] = []): Promise<unknown> {
    const r = ruta.length ? "'{" + ruta.map((k) => '"' + k.replace(/["\\{}]/g, '') + '"').join(',').replace(/'/g, "''") + "}'" : null;
    const v = r ? 'data #> ' + r : 'data';
    const t = (await this.sql('select jsonb_typeof(' + v + ') t, octet_length((' + v + ')::text) b, case when jsonb_typeof(' + v + ") = 'object' then (select count(*) from jsonb_object_keys(" + v + ')) end n from ' + tabla + ' where ' + donde))[0];
    if (!t || t.t == null) return undefined;
    const b = Number(t.b || 0), n = Number(t.n || 0);
    if (b <= LIMITE || t.t !== 'object') return (await this.sql('select ' + v + ' v from ' + tabla + ' where ' + donde))[0]?.v;
    const out: Record<string, unknown> = {};
    if (n > 200) { // muchas claves chicas (p. ej. mot.l, codes): por rangos de claves
      const tam = Math.max(1, Math.ceil(n / Math.ceil(b / LIMITE)));
      const tareas = [];
      for (let o = 0; o < n; o += tam) {
        const off = o;
        tareas.push(async () => (await this.sql('select jsonb_object_agg(e.key, e.value) v from (select key, value from ' + tabla + ', jsonb_each(' + v + ') where ' + donde + ' order by key offset ' + num(off) + ' limit ' + num(tam) + ') e'))[0]?.v as Record<string, unknown> | null);
      }
      (await enParalelo(tareas, 3)).forEach((p) => Object.assign(out, p || {}));
      return out;
    }
    // pocas claves: cada una por separado (las grandes se vuelven a partir)
    const ks = (await this.sql('select e.key k, octet_length(e.value::text) b from ' + tabla + ', jsonb_each(' + v + ') e where ' + donde)).map((x) => ({ k: String(x.k), b: Number(x.b || 0) })).filter((x) => !sin.includes(x.k));
    const grupos: string[][] = [], grandes: string[] = [];
    let g: string[] = [], tot = 0;
    for (const { k, b: kb } of ks) {
      if (kb > LIMITE) { grandes.push(k); continue; }
      if (tot + kb > LIMITE && g.length) { grupos.push(g); g = []; tot = 0; }
      g.push(k); tot += kb;
    }
    if (g.length) grupos.push(g);
    const tareas: (() => Promise<void>)[] = grupos.map((gr) => async () => {
      const p = (await this.sql('select jsonb_object_agg(e.key, e.value) v from ' + tabla + ', jsonb_each(' + v + ') e where ' + donde + ' and e.key in (' + gr.map(txt).join(',') + ')'))[0]?.v as Record<string, unknown> | null;
      Object.assign(out, p || {});
    });
    grandes.forEach((k) => tareas.push(async () => { out[k] = await this.jsonPorPartes(tabla, donde, ruta.concat(k)); }));
    await enParalelo(tareas, 3);
    return out;
  }

  /** Una parte del catálogo; las grandes (objetos) se leen en trozos de claves. */
  private async parteStore(k: string): Promise<unknown> {
    const t = await this.sql('select jsonb_typeof(data->' + txt(k) + ') t, case when jsonb_typeof(data->' + txt(k) + ") = 'object' then (select count(*) from jsonb_object_keys(data->" + txt(k) + ')) end n, octet_length((data->' + txt(k) + ')::text) b from radar_store where id = 1');
    if (!t.length || t[0].t == null) return undefined;
    const b = Number(t[0].b || 0), n = Number(t[0].n || 0);
    if (t[0].t !== 'object' || b < LIMITE) return (await this.sql('select data->' + txt(k) + ' v from radar_store where id = 1'))[0]?.v;
    const tam = Math.max(1, Math.ceil(n / Math.ceil(b / LIMITE))), tareas = [];
    for (let o = 0; o < n; o += tam) {
      const off = o;
      tareas.push(async () => (await this.sql('select jsonb_object_agg(e.key, e.value) v from (select key, value from radar_store, jsonb_each(data->' + txt(k) + ') where id = 1 order by key offset ' + num(off) + ' limit ' + num(tam) + ') e'))[0]?.v as Record<string, unknown> | null);
    }
    const out: Record<string, unknown> = {};
    (await enParalelo(tareas, 3)).forEach((p) => Object.assign(out, p || {}));
    return out;
  }

  async leerStore(claves?: string[]) {
    if (Z) {
      // copia comprimida al día (mismo «actualizado» que radar_store): «store/lig» al abrir; con el resto, todo el catálogo
      const ok = (await this.sql("select 1 from radar_store s join radar_z z on z.clave = 'store/lig#0' and z.origen = s.actualizado join radar_z r on r.clave = 'store/resto#0' and r.origen = s.actualizado where s.id = 1")).length > 0;
      if (ok) {
        const ligero = claves && claves.length > 0;
        const M = await this.leerZ(ligero ? "clave like 'store/lig#%'" : "clave like 'store/%'");
        const o: Record<string, unknown> = { ...((M.get('store/resto') as object) || {}), ...((M.get('store/lig') as object) || {}) };
        if (ligero) for (const k of Object.keys(o)) if (!claves!.includes(k)) delete o[k];
        return Object.keys(o).length ? (o as Partial<StoreRadar>) : null;
      }
    }
    return this.leerStoreDirecto(claves);
  }

  async leerStoreDirecto(claves?: string[]) {
    const ks = claves && claves.length ? claves : (await this.sql('select jsonb_object_keys(data) k from radar_store where id = 1')).map((r) => String(r.k));
    const o: Record<string, unknown> = {};
    const vals = await enParalelo(ks.map((k) => async () => [k, await this.parteStore(k)] as const), 3);
    for (const [k, v] of vals) if (v != null) o[k] = v;
    return Object.keys(o).length ? (o as Partial<StoreRadar>) : null;
  }

  async leerPedidos(desdeMin: number, progreso?: Progreso, opc: FiltroPedidos = {}) {
    if (SIN_PREP) return []; // el Radar del artefacto nuevo no tiene la pestaña Pedidos CD
    let w = 'fecha_min >= ' + num(desdeMin);
    if (opc.antesDeMin != null) w += ' and fecha_min < ' + num(opc.antesDeMin);
    if (opc.sinTerminar) w += " and estado <> 'A'";
    if (opc.actualizadoDesdeMin != null) w += ' and actualizado_min >= ' + num(opc.actualizadoDesdeMin);
    const n = Number((await this.sql('select count(*) n from pedidos where ' + w))[0]?.n || 0), tam = 400;
    const paginas = Math.max(1, Math.ceil(n / tam));
    let hechas = 0;
    const partes = await enParalelo(Array.from({ length: paginas }, (_, p) => async () => {
      const rows = await this.sql('select * from pedidos where ' + w + ' order by numero, origen offset ' + num(p * tam) + ' limit ' + num(tam));
      progreso?.('Pedidos', Math.round(++hechas / paginas * 100));
      return rows as unknown as FilaPedido[];
    }), 3);
    return partes.flat();
  }

  async leerPedidosClaves(): Promise<FilaPedido[]> { throw new Error('solo lectura'); }

  async leerMeta() {
    const r = await this.sql('select cortes, asg_pend from pedidos_meta where id = 1');
    return r.length ? (r[0] as unknown as Meta) : null;
  }

  // El artefacto solo lee: los Excel se suben por la página de carga y los guarda el pipeline.
  async guardarDias() { throw new Error('solo lectura'); }
  async borrarDias() { throw new Error('solo lectura'); }
  async guardarPedidos() { throw new Error('solo lectura'); }
  async guardarStore() { throw new Error('solo lectura'); }
  async guardarMeta() { throw new Error('solo lectura'); }
  async registrarCarga() { /* nada */ }
}
