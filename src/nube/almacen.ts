import type { Dia, Historial, StoreRadar } from '../core/negados/tipos';
import type { Pedido } from '../core/pedidos/catalogos';
import type { Corte } from '../core/pedidos/cd';
import type { BaseDatos, Progreso } from './base';
import { aFilaBase, aPedido, clavePed, type FilaPedido } from './filas';
import { combinarPedido, combinarMeta } from './combinar';

export interface Datos {
  history: Historial;
  store: Partial<StoreRadar>;
  pedidos: { rows: Pedido[]; cortes: Corte[]; asgP: Record<string, number> };
}

/**
 * Partes del catálogo que hacen falta para dibujar. Las grandes que solo se usan al cargar un Excel
 * (seen: líneas ya contadas, revK: líneas en revisión) se leen después, en segundo plano.
 * Si el catálogo gana una parte nueva y no se pone aquí, igual se lee después (no se pierde al guardar).
 */
export const STORE_LIGERO = ['skus', 'pending', 'pneg', 'b2b', 'covered', 'revN', 'backlog', 'updatedAt', 'revKT', 'legacyCutoff', 'revX', 'pendLin'];

export interface ResultadoGuardar { dias: number; diasQuitados: number; pedidos: number; catalogo: boolean; cortes: boolean }

const isoLocal = (d: Date) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
/** Minutos desde 1970 con la hora local de El Salvador guardada como si fuera UTC (así guarda la página los pedidos). */
export const minutosLocales = (d = new Date()) => Math.round(d.getTime() / 60000) - d.getTimezoneOffset();

/**
 * Lee los datos de la base y guarda solo lo que cambió.
 * Lleva una "foto" de lo que hay en la base para comparar.
 * Los pedidos viejos que la pantalla deja de mostrar NO se borran: quedan como historial.
 */
export class Almacen {
  private fDias = new Map<string, string>();
  private fPed = new Map<string, string>();
  private fStore: string | null = null;
  private fMeta: string | null = null;

  constructor(private base: BaseDatos) {}

  /** Lo que falta leer después de abrir rápido (ver `leer` con `rapido`). */
  private falta: { desde: string; antesDe: string; pedDesde: number; pedAntesDe: number } | null = null;
  /** Partes del catálogo leídas al abrir rápido (el resto se lee en `completar`). */
  private ligeras: string[] | null = null;
  /** Con `rapido` y `pedidosLuego`: los pedidos de la pestaña, que llegan después de abrir. */
  pedidosLuego: Promise<Pedido[]> | null = null;
  /** Abierto sin pedidos (`leer` con `sinPedidos`): `completar` tampoco los lee. */
  private sinPedidos = false;

  /**
   * Lee los datos de la base.
   * Con `rapido`, primero lee solo lo necesario para mostrar la página (los últimos días de negados y,
   * de pedidos, los de la ventana de la pestaña más los que siguen sin terminar); el resto se lee
   * después con `completar()`. Así la página se abre en segundos.
   */
  async leer(opc: { diasRadar: number; diasPedidos: number; todo?: boolean; hoy?: Date; rapido?: { dias: number; pedidos: number }; pedidosLuego?: boolean; sinPedidos?: boolean }, progreso?: Progreso): Promise<Datos> {
    const hoy = opc.hoy || new Date();
    const dia = (n: number) => isoLocal(new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate() - n));
    const desde = opc.todo ? '1900-01-01' : dia(opc.diasRadar);
    const corteMin = minutosLocales(hoy) - opc.diasPedidos * 1440;
    const R = opc.rapido && !opc.todo ? opc.rapido : null;
    const dDesde = R ? dia(R.dias) : desde, pDesde = R ? minutosLocales(hoy) - R.pedidos * 1440 : corteMin;
    // sin pedidos (Radar de Negados del artefacto: no tiene la pestaña Pedidos CD): no se descargan
    this.sinPedidos = !!opc.sinPedidos;
    const pedidos = opc.sinPedidos ? Promise.resolve([] as FilaPedido[]) : R
      ? Promise.all([
        this.base.leerPedidos(pDesde, progreso),
        this.base.leerPedidos(corteMin, undefined, { antesDeMin: pDesde, sinTerminar: true }),
        this.base.leerPedidos(corteMin, undefined, { antesDeMin: pDesde, actualizadoDesdeMin: pDesde }),
      ]).then((a) => a.flat())
      : this.base.leerPedidos(corteMin, progreso);
    // con pedidosLuego la página se dibuja sin esperar los pedidos (llegan por this.pedidosLuego)
    const luego = !!(R && opc.pedidosLuego);
    this.ligeras = luego ? STORE_LIGERO : null;
    const [dias, store, ped, meta] = await Promise.all([
      this.base.leerDias(dDesde, progreso), this.base.leerStore(this.ligeras || undefined), luego ? Promise.resolve([]) : pedidos, this.base.leerMeta()]);
    if (luego) this.pedidosLuego = pedidos.then((p) => this.sinRepetir(p.map(aPedido)));
    this.falta = R ? { desde, antesDe: dDesde, pedDesde: corteMin, pedAntesDe: pDesde } : null;
    const history: Historial = {};
    dias.forEach((r) => { history[r.fecha] = r.data; this.fDias.set(r.fecha, JSON.stringify(r.data)); });
    this.fStore = store ? JSON.stringify(store) : null;
    const rows = this.sinRepetir(ped.map(aPedido));
    const cortes = (meta && meta.cortes) || [], asgP = (meta && meta.asg_pend) || {};
    this.fMeta = meta ? JSON.stringify({ cortes, asg: asgP }) : null;
    return { history, store: store || {}, pedidos: { rows, cortes, asgP } };
  }

  /** Pedidos nuevos para la foto (los que ya se habían leído se ignoran). */
  private sinRepetir(rows: Pedido[]): Pedido[] {
    const out: Pedido[] = [];
    rows.forEach((x) => { const k = clavePed(x); if (this.fPed.has(k)) return; this.fPed.set(k, JSON.stringify(x)); out.push(x); });
    return out;
  }

  /** ¿Falta leer días o pedidos anteriores? */
  get incompleto(): boolean { return !!this.falta; }

  /**
   * Lee lo que quedó pendiente al abrir rápido: días de negados anteriores, pedidos terminados anteriores y,
   * si se abrió con el catálogo parcial, el resto del catálogo, que se pone en `store` (el de la página).
   */
  async completar(progreso?: Progreso, store?: Partial<StoreRadar>): Promise<{ history: Historial; rows: Pedido[] }> {
    const F = this.falta;
    if (!F) return { history: {}, rows: [] };
    const lig = this.ligeras;
    const [dias, ped, todoStore] = await Promise.all([
      this.base.leerDias(F.desde, progreso, F.antesDe),
      this.sinPedidos ? Promise.resolve([] as FilaPedido[]) : this.base.leerPedidos(F.pedDesde, undefined, { antesDeMin: F.pedAntesDe }),
      lig ? this.base.leerStore() : Promise.resolve(null),
    ]);
    if (lig) {
      const S = (store || {}) as Record<string, unknown>;
      for (const [k, v] of Object.entries((todoStore || {}) as Record<string, unknown>)) if (!lig.includes(k)) S[k] = v;
      // la foto se toma del catálogo ya completo, tal como lo tiene la página
      this.fStore = JSON.stringify(S);
      this.ligeras = null;
    }
    const history: Historial = {};
    dias.forEach((r) => { if (this.fDias.has(r.fecha)) return; history[r.fecha] = r.data; this.fDias.set(r.fecha, JSON.stringify(r.data)); });
    this.falta = null;
    return { history, rows: this.sinRepetir(ped.map(aPedido)) };
  }

  /**
   * Guarda lo que cambió respecto a lo leído.
   * `mesesConDias`: meses cuyos días se mandan completos; un día de esos meses que ya no
   * está en `history` se borra de la base (igual que hacía la página al quitar días).
   */
  async guardar(d: Partial<Datos>, origen: string, mesesConDias?: Set<string>): Promise<ResultadoGuardar> {
    const upDias: { fecha: string; data: Dia }[] = [], delDias: string[] = [], upPed: FilaPedido[] = [];
    const nDias = new Map<string, string>(), nPed = new Map<string, string>();
    if (d.history) {
      for (const f in d.history) {
        const s = JSON.stringify(d.history[f]);
        if (this.fDias.get(f) !== s) { upDias.push({ fecha: f, data: d.history[f] }); nDias.set(f, s); }
      }
      if (mesesConDias) this.fDias.forEach((_, f) => { if (mesesConDias.has(f.slice(0, 7)) && !(f in d.history!)) delDias.push(f); });
    }
    // con el catálogo a medias (abrió rápido y aún no termina) nunca se guarda: se perderían seen y revK
    if (d.store && this.ligeras) throw new Error('todavía se están leyendo los datos anteriores; espera unos segundos e intenta otra vez');
    let nStore: string | null = null;
    if (d.store) { const s = JSON.stringify(d.store); if (s !== this.fStore) nStore = s; }
    if (d.pedidos) {
      for (const x of d.pedidos.rows) {
        const k = clavePed(x), s = JSON.stringify(x);
        if (this.fPed.get(k) !== s) { upPed.push(aFilaBase(x)); nPed.set(k, s); }
      }
    }
    let nMeta: { cortes: Corte[]; asg: Record<string, number>; s: string } | null = null;
    if (d.pedidos) {
      const s = JSON.stringify({ cortes: d.pedidos.cortes, asg: d.pedidos.asgP });
      if (s !== this.fMeta) nMeta = { cortes: d.pedidos.cortes, asg: d.pedidos.asgP, s };
    }
    const res: ResultadoGuardar = { dias: upDias.length, diasQuitados: delDias.length, pedidos: upPed.length, catalogo: !!nStore, cortes: !!nMeta };
    if (!upDias.length && !delDias.length && !upPed.length && !nStore && !nMeta) return res;

    // Otra carga (otra pestaña o el pipeline) pudo guardar algo más nuevo desde que se abrió la página:
    // se lee lo que hay ahora y se combina, para no pisar pedidos ni cortes más recientes.
    let guardarPed = upPed;
    if (upPed.length) {
      const hay = new Map((await this.base.leerPedidosClaves(upPed.map((f) => f.numero + '-' + f.origen))).map((f) => [f.numero + '-' + f.origen, f]));
      guardarPed = [];
      for (const f of upPed) {
        const k = f.numero + '-' + f.origen, db = hay.get(k), c = combinarPedido(f, db);
        if (db && JSON.stringify(c) === JSON.stringify(db)) { nPed.set(k, JSON.stringify(aPedido(db))); continue; }
        guardarPed.push(c);
        nPed.set(k, JSON.stringify(aPedido(c)));
      }
    }
    if (nMeta) {
      const ahora = await this.base.leerMeta();
      const orig = this.fMeta ? (JSON.parse(this.fMeta) as { cortes: Corte[]; asg: Record<string, number> }) : { cortes: [], asg: {} };
      const m = combinarMeta({ cortes: nMeta.cortes, asg: nMeta.asg }, orig, ahora ? { cortes: ahora.cortes || [], asg: ahora.asg_pend || {} } : null);
      nMeta = { cortes: m.cortes, asg: m.asg, s: JSON.stringify(m) };
    }
    res.pedidos = guardarPed.length;
    await Promise.all([this.base.guardarDias(upDias), this.base.guardarPedidos(guardarPed)]);
    await this.base.borrarDias(delDias);
    if (nStore) await this.base.guardarStore(JSON.parse(nStore));
    if (nMeta) await this.base.guardarMeta({ cortes: nMeta.cortes, asg_pend: nMeta.asg });

    // Todo salió bien: se actualizan las fotos
    nDias.forEach((s, f) => this.fDias.set(f, s));
    delDias.forEach((f) => this.fDias.delete(f));
    nPed.forEach((s, k) => this.fPed.set(k, s));
    if (nStore) this.fStore = nStore;
    if (nMeta) this.fMeta = nMeta.s;

    await this.base.registrarCarga(origen, { dias: upDias.map((r) => r.fecha), dias_quitados: delDias, pedidos: guardarPed.length, catalogo: !!nStore, cortes: !!nMeta });
    return res;
  }
}
