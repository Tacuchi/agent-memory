/**
 * El enlace remoto de una instalación, en sus dos papeles a la vez (AC-17):
 *
 * - **Dueña**: con el interruptor encendido y un relé configurado, escucha por el relé el buzón de cada dispositivo
 *   enlazado y el de cada código reciente; con el interruptor apagado no se conecta al relé. Por un enlace vigente
 *   responde solo `buscar`, `leer`, `listar` y `revisiones`, dentro del alcance del dispositivo, sin registrar uso; todo
 *   lo demás se rechaza. Cada lectura y cada rechazo quedan en el registro.
 * - **Modo directo**: con el interruptor encendido y una dirección elegida, la dueña además escucha esos mismos buzones
 *   en esa dirección (Tailscale o la red local), sin relé. La lectora que canjeó una invitación directa
 *   (`<código>@<dirección>:<puerto>`) lee siempre por ahí; la que canjeó un código pelado, siempre por el relé.
 * - **Lectora**: canjea un código por una credencial (buzón propio y clave fijada de la dueña) y pide lecturas bajo
 *   demanda. La sesión cifrada (conexión + handshake) se reutiliza entre lecturas seguidas al mismo origen (spec 011):
 *   cada pedido viaja con su contador y la dueña lo revalida, así que revocar o vencer corta en el pedido siguiente.
 *   El relé cierra el par tras el tiempo sin uso (50 s; en modo directo, la dueña) y la lectura siguiente abre otro.
 *   Si la sesión reutilizada se cierra antes de responder, se reintenta una vez por una conexión nueva. Una respuesta
 *   que no llega es `sin_respuesta`, nunca un vacío; si la dueña no está en el relé, el relé lo dice en ~2 s. Lo leído
 *   no se guarda en ningún lado (P9).
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { ESPERA_REMOTA_POR_DEFECTO_MS } from "../config.js";
import { transaction } from "../db/driver.js";
import { ReglaError, TIPOS, VALIDACIONES, AMBITOS } from "../domain/types.js";
import type { Buscador } from "../search/search.js";
import { clausulaFiltros, type Alcance } from "../store/filters.js";
import type { MemoryStore } from "../store/store.js";
import { desdeFila, type FilaEntrada } from "../store/rows.js";
import { vistaEntrada, vistaRelacion, vistaResultado, vistaRevision } from "../service/views.js";
import { abrirComoIniciador, abrirComoRespondedor, cargarIdentidad, ErrorCanal, type Identidad, type MotivoRechazo, type Sesion, type Transporte } from "./canal.js";
import { generarCodigo, leerCodigo } from "./codigo.js";
import { DatosRemotos, huellaDe, INTENTOS_CODIGO, type Directo, type Dispositivo, type Enlace, type Pendiente } from "./datos.js";
import {
  abrirServidorDirecto,
  direccionesDeLaPc,
  formarInvitacion,
  hostPuerto,
  leerDestino,
  leerInvitacion,
  motivoDeEscucha,
  PUERTO_DIRECTO_POR_DEFECTO,
  validarDireccion,
  validarPuerto,
  type DireccionPc,
  type ServidorDirecto,
} from "./directo.js";
import { LimiteIntentos } from "./limite.js";
import { CIERRE_DUENA_AUSENTE } from "./rele.js";
import { conectarControl, conectarDirecto, conectarRele, ErrorRele, type CanalControl } from "./transporte.js";
import { version } from "../version.js";

const ESCUCHA_SIN_PLAZO_MS = 24 * 3600_000;
/**
 * Lo más que la dueña espera el pedido siguiente por una sesión abierta. Quien cierra una sesión sin uso es el relé
 * (o el servidor directo) a los 50-60 s; esto es solo un resguardo.
 */
const ESPERA_PEDIDO_SIGUIENTE_MS = 15 * 60_000;
/** Motivo de `sin_respuesta` cuando el relé avisa que la dueña no está en el buzón. */
export const MOTIVO_DUENA_AUSENTE = "la otra máquina no está conectada al relé";
const REVISAR_ESCUCHAS_MS = 60_000;
/** Cada cuánto la PC repite su informe al relé (además de al conectar y ante un cambio). */
export const INFORME_CADA_MS = 30_000;
const ORDEN = z.object({ tipo: z.literal("orden"), id: z.string().min(1).max(40), accion: z.string().max(40), objetivo: z.string().max(200).nullable().optional(), datos: z.unknown().optional() }).passthrough();
const ALCANCE_PANEL = z.object({ ambitos: z.array(z.string().min(1).max(200)).max(50), pendientes: z.boolean() }).strict();
export const LECTURAS_REMOTAS = ["buscar", "leer", "listar", "revisiones"] as const;
export type LecturaRemota = (typeof LECTURAS_REMOTAS)[number];
export type EstadoEnlace = "ok" | "sin_respuesta" | "rechazado" | "version_incompatible" | "omitido";
/** Tras un `sin_respuesta`, las búsquedas omiten ese enlace 30 s, el doble con cada fallo seguido, hasta 5 min. */
export const OMISION_INICIAL_MS = 30_000;
export const OMISION_MAXIMA_MS = 300_000;
/**
 * Lo más que una búsqueda espera a cada enlace (spec 010): lo local no queda retenido por una máquina apagada. Las
 * lecturas que nombran un origen esperan el plazo completo.
 */
export const ESPERA_BUSQUEDA_ENLACES_MS = 4000;

/** Error de un pedido a un enlace: el estado que la lectora muestra en `enlaces`. */
export class ErrorEnlace extends ReglaError {
  constructor(
    readonly estado: Exclude<EstadoEnlace, "ok" | "omitido">,
    readonly origen: string,
    readonly motivo: string | null,
  ) {
    super(estado, mensajeEstado(estado, origen, motivo));
    this.name = "ErrorEnlace";
  }
}

function mensajeEstado(estado: string, origen: string, motivo: string | null): string {
  if (estado === "sin_respuesta") return `el enlace «${origen}» no respondió${motivo ? ` (${motivo})` : ""}`;
  if (estado === "version_incompatible") return `el enlace «${origen}» corre una versión incompatible`;
  return `el enlace «${origen}» rechazó el pedido${motivo ? ` (${motivo})` : ""}`;
}

export interface OpcionesRemoto {
  esperaMs?: number;
  /** Tope de espera de cada enlace en una búsqueda; por defecto {@link ESPERA_BUSQUEDA_ENLACES_MS}. */
  esperaBusquedaMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Direcciones de esta PC para el modo directo; por defecto, las del sistema. Las pruebas inyectan las suyas. */
  direcciones?: () => DireccionPc[];
}

/** Reintento del modo directo cuando su dirección falta: de 1 s, el doble cada vez, hasta 1 min. */
const REINTENTO_DIRECTO_INICIAL_MS = 1000;
const REINTENTO_DIRECTO_MAXIMO_MS = 60_000;

interface EstadoDirecto {
  /** `direccion|puerto` que se quiere escuchar ahora; null = apagado. */
  clave: string | null;
  servidor: ServidorDirecto | null;
  estado: "apagado" | "escuchando" | "no_disponible";
  motivo: string | null;
  /** Código del sistema del último fallo al escuchar (`EADDRINUSE`, `EADDRNOTAVAIL`…). */
  error: string | null;
  reintento: NodeJS.Timeout | null;
  pausa: number;
}

const filtrosRemotos = z
  .object({
    ambito: z.enum(AMBITOS).optional(),
    tipos: z.array(z.enum(TIPOS)).optional(),
    validacion: z.array(z.enum(VALIDACIONES)).optional(),
    incluir_reemplazadas: z.boolean().optional(),
    incluir_vencidas: z.boolean().optional(),
    todos_los_ambitos: z.boolean().optional(),
  })
  .strict()
  .optional();
const limite = z.number().int().min(1).max(100).optional();
const id = z.number().int().positive();
/** Lo único que la dueña atiende. Los filtros se aceptan pero solo `tipos` cuenta: manda el alcance. */
const PEDIDO = z.discriminatedUnion("op", [
  z.object({ op: z.literal("buscar"), datos: z.object({ consulta: z.string().min(1).max(2000), filtros: filtrosRemotos, limite }).strict() }).strict(),
  z.object({ op: z.literal("leer"), datos: z.object({ id }).strict() }).strict(),
  z.object({ op: z.literal("listar"), datos: z.object({ filtros: filtrosRemotos, limite }).strict() }).strict(),
  z.object({ op: z.literal("revisiones"), datos: z.object({ id }).strict() }).strict(),
]);
const PEDIDO_ENLACE = z.object({ op: z.literal("enlazar"), dispositivo: z.string().trim().min(1).max(80) }).strict();
const NOMBRE_ORIGEN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * Un enlace que no respondió y hasta cuándo las búsquedas no lo esperan. `enCurso`: la omisión la puso una búsqueda que
 * dejó de esperar un pedido que sigue vivo; cuando ese pedido falla, el fallo ya está contado.
 */
interface Omision {
  fallos: number;
  hasta: number;
  motivo: string | null;
  enCurso: boolean;
}

/** Canal de control con el relé y su informe periódico: el intervalo se corta al dejar el control, no al llegar el cierre. */
interface ControlRele {
  activa: boolean;
  canal: CanalControl | null;
  periodico: NodeJS.Timeout | null;
}

interface Escucha {
  activa: boolean;
  transporte: Transporte | null;
}

/** Una sesión de lectora abierta hacia un origen, lista para el pedido siguiente. */
interface SesionLectora {
  /** Buzón, clave de la dueña y camino: si el enlace cambia, la sesión no sirve. */
  clave: string;
  t: Transporte;
  sesion: Sesion;
  viva: boolean;
}

export class Remoto {
  readonly datos: DatosRemotos;
  private readonly identidad: Identidad;
  private readonly esperaMs: number;
  private readonly esperaBusquedaMs: number;
  private readonly env: NodeJS.ProcessEnv;
  /** Secreto de cada código vivo, solo en memoria: la base guarda la huella. */
  private readonly secretos = new Map<string, Buffer>();
  private readonly escuchas = new Map<string, Escucha>();
  private readonly enCurso = new Map<string, Promise<unknown>>();
  /** Sesiones de lectora abiertas, una por origen. Solo en memoria. */
  private readonly sesiones = new Map<string, SesionLectora>();
  /** Enlaces que no respondieron: hasta cuándo las búsquedas no los esperan. Solo en memoria. */
  private readonly omisiones = new Map<string, Omision>();
  private readonly revision: NodeJS.Timeout;
  private cerrado = false;
  /** Huella pública de esta PC ante el relé. */
  readonly huella: string;
  private control: ControlRele | null = null;
  private informeProgramado: NodeJS.Timeout | null = null;
  private readonly direcciones: () => DireccionPc[];
  private readonly directo: EstadoDirecto = { clave: null, servidor: null, estado: "apagado", motivo: null, error: null, reintento: null, pausa: REINTENTO_DIRECTO_INICIAL_MS };
  /** Las altas y bajas del servidor directo van de a una, en orden. */
  private alineandoDirecto: Promise<void> = Promise.resolve();
  private readonly limiteDirecto = new LimiteIntentos();

  constructor(
    private readonly store: MemoryStore,
    private readonly buscador: Buscador,
    opciones: OpcionesRemoto = {},
  ) {
    this.datos = new DatosRemotos(store.db, () => store.ahora());
    this.identidad = cargarIdentidad(this.datos.identidad());
    this.huella = huellaDe(this.identidad.publica);
    this.esperaMs = opciones.esperaMs ?? ESPERA_REMOTA_POR_DEFECTO_MS;
    this.esperaBusquedaMs = opciones.esperaBusquedaMs ?? ESPERA_BUSQUEDA_ENLACES_MS;
    this.env = opciones.env ?? process.env;
    this.direcciones = opciones.direcciones ?? (() => direccionesDeLaPc());
    this.revision = setInterval(() => this.reconciliar(), REVISAR_ESCUCHAS_MS);
    this.revision.unref();
  }

  cerrar(): void {
    this.cerrado = true;
    clearInterval(this.revision);
    for (const buzon of [...this.escuchas.keys()]) this.dejarDeEscuchar(buzon);
    for (const [origen, s] of [...this.sesiones]) this.descartarSesion(origen, s);
    this.dejarControl();
    if (this.informeProgramado) clearTimeout(this.informeProgramado);
    void this.alinearDirecto();
  }

  /** Buzones que la dueña escucha ahora (para diagnóstico y pruebas). */
  escuchando(): string[] {
    return [...this.escuchas.keys()];
  }

  // ── Gobierno (la persona, desde la web) ──────────────────────────────────────

  estado() {
    const rele = this.datos.rele();
    const vigente = this.datos.codigoVigente();
    return {
      interruptor: this.datos.interruptor(),
      nombre_pc: this.datos.nombrePc(),
      panel: this.control?.canal ? "conectado" : this.control ? "conectando" : "inactivo",
      pendientes: this.datos.pendientes().map((p) => this.vistaPendiente(p)),
      rele: rele ? { url: rele.url } : null,
      codigo: vigente ? { vence_en: vigente.venceEn, intentos_restantes: INTENTOS_CODIGO - vigente.intentos } : null,
      dispositivos: this.datos.dispositivos().map((d) => this.vistaDispositivo(d)),
      enlaces: this.datos.enlaces().map((e) => ({
        origen: e.origen,
        nombre: e.nombre,
        enlazado_en: e.creadoEn,
        vence_en: e.venceEn,
        usado_en: e.usadoEn,
        direccion: e.direccion,
        conexion_viva: this.sesiones.get(e.origen)?.viva === true,
      })),
      directo: this.estadoDirecto(),
      direcciones: this.direcciones(),
      ...this.conexiones(),
    };
  }

  /** El modo directo como lo ve la persona: dónde, si escucha y, si no, por qué. */
  estadoDirecto() {
    const cfg = this.datos.directo();
    const apagadoPorInterruptor = cfg !== null && !this.datos.interruptor();
    return {
      direccion: cfg?.direccion ?? null,
      puerto: cfg?.puerto ?? PUERTO_DIRECTO_POR_DEFECTO,
      estado: this.directo.estado,
      motivo: apagadoPorInterruptor ? "el acceso remoto está apagado" : this.directo.motivo,
    };
  }

  /**
   * Una conexión por PC (0.4.1): quien lee esta memoria y la memoria que esta PC lee son la misma PC cuando comparten
   * la clave estática, así que se unen por su huella. Cada conexión muestra los dos sentidos.
   */
  private conexiones() {
    const hoy = this.datos.actividadHoy();
    const porHuella = new Map<string, { huella: string; dispositivos: Dispositivo[]; enlace: Enlace | null }>();
    const de = (huella: string) => {
      let c = porHuella.get(huella);
      if (!c) porHuella.set(huella, (c = { huella, dispositivos: [], enlace: null }));
      return c;
    };
    for (const d of this.datos.dispositivos()) de(huellaDe(d.clavePublica)).dispositivos.push(d);
    for (const e of this.datos.enlaces()) de(huellaDe(e.claveDuena)).enlace = e;
    const conexiones = [...porHuella.values()].map(({ huella, dispositivos, enlace }) => {
      // Si hubiera más de una fila de la misma PC, manda la vigente o, si no, la más reciente.
      const d = dispositivos.find((x) => !x.revocadoEn) ?? dispositivos.at(-1) ?? null;
      const ids = dispositivos.map((x) => x.id);
      const suma = (m: Map<number, number>) => ids.reduce((n, id) => n + (m.get(id) ?? 0), 0);
      return {
        huella,
        nombre: enlace?.nombre ?? d?.nombre ?? enlace?.origen ?? "PC",
        comparto: d
          ? {
              id: d.id,
              estado: this.datos.estadoDispositivo(d) ?? "vigente",
              alcance: { ambitos: d.alcance.ambitos, no_validadas: d.alcance.noValidadas },
              usado_en: d.usadoEn,
              vence_en: d.venceEn,
              revocado_en: d.revocadoEn,
            }
          : null,
        leo: enlace ? { origen: enlace.origen, enlazado_en: enlace.creadoEn, usado_en: enlace.usadoEn, vence_en: enlace.venceEn, direccion: enlace.direccion } : null,
        hoy: { leyo: suma(hoy.leyo), lei: hoy.lei.get(huella) ?? 0, rechazos: suma(hoy.rechazosDuena) + (hoy.rechazosLectora.get(huella) ?? 0) },
      };
    });
    const activa = (c: (typeof conexiones)[number]) => Boolean(c.leo) || Boolean(c.comparto && c.comparto.estado !== "revocado");
    conexiones.sort((a, b) => Number(activa(b)) - Number(activa(a)) || a.nombre.localeCompare(b.nombre));
    return { conexiones, desconocidas_hoy: hoy.desconocidas };
  }

  /** Lo que una PC leyó de esta memoria y lo que esta PC leyó de la suya, más nuevo primero. */
  actividad(huella: string, limite = 50) {
    const ids = this.datos.dispositivos().filter((d) => huellaDe(d.clavePublica) === huella).map((d) => d.id);
    const fila = (r: { fecha: string; herramienta: string; pedido: string | null; ids: number[]; resultado: "lectura" | "rechazo"; motivo: string | null }) => ({
      fecha: r.fecha,
      herramienta: r.herramienta,
      pedido: r.pedido,
      ids: r.ids,
      resultado: r.resultado,
      motivo: r.motivo,
    });
    return {
      leyo: this.datos.registro({ dispositivoIds: ids, limite }).map(fila),
      lei: this.datos.consultas(huella, limite).map(fila),
    };
  }

  vistaPendiente(p: Pendiente) {
    const lectora = p.objetivo ? this.datos.dispositivos().find((d) => huellaDe(d.clavePublica) === p.objetivo) : undefined;
    return { id: p.id, accion: p.accion, dispositivo: lectora ? { id: lectora.id, nombre: lectora.nombre } : null, datos: p.datos, creado_en: p.creadoEn, estado: p.estado };
  }

  fijarNombrePc(nombre: string): string {
    const r = this.datos.fijarNombrePc(nombre);
    this.informar();
    return r;
  }

  /**
   * La persona acepta o rechaza un pedido del panel (D01). Aceptar aplica el cambio aquí, en la PC dueña; un código
   * aceptado se devuelve solo a la web local, nunca al relé (D04).
   */
  resolverPendiente(id: number, aceptar: boolean): { pendiente: ReturnType<Remoto["vistaPendiente"]>; codigo?: { codigo: string; vence_en: string } } {
    const p = this.datos.pendiente(id);
    if (p.estado !== "pendiente") throw new ReglaError("ya_resuelto", "ese pedido ya se resolvió");
    let codigo: { codigo: string; vence_en: string } | undefined;
    if (aceptar) {
      if (p.accion === "codigo") {
        if (!this.datos.interruptor()) throw new ReglaError("acceso_apagado", "encendé el acceso remoto antes de generar un código");
        codigo = this.nuevoCodigo();
      } else {
        const d = this.datos.dispositivos().find((x) => huellaDe(x.clavePublica) === p.objetivo);
        if (!d) throw new ReglaError("no_encontrado", "esa PC ya no está enlazada");
        if (p.accion === "renovar") this.datos.renovar(d.id);
        else this.datos.fijarAlcance(d.id, alcanceDesdePanel(p.datos));
      }
    }
    const resuelto = this.datos.resolverPendiente(id, aceptar ? "aceptado" : "rechazado");
    this.informar();
    return { pendiente: this.vistaPendiente(resuelto), ...(codigo ? { codigo } : {}) };
  }

  vistaDispositivo(d: Dispositivo) {
    return {
      id: d.id,
      nombre: d.nombre,
      enlazado_en: d.enlazadoEn,
      usado_en: d.usadoEn,
      vence_en: d.venceEn,
      revocado_en: d.revocadoEn,
      estado: this.datos.estadoDispositivo(d) ?? "vigente",
      alcance: { ambitos: d.alcance.ambitos, no_validadas: d.alcance.noValidadas },
    };
  }

  fijarInterruptor(encendido: boolean): void {
    this.datos.fijarInterruptor(encendido);
    this.reconciliar();
    this.informar();
  }

  /**
   * Código nuevo de 10 minutos y 5 intentos. El texto solo se devuelve aquí, una vez. Con el modo directo escuchando
   * viene también la invitación directa, que lleva la dirección de esta PC.
   */
  nuevoCodigo(alcance: Alcance | null = null): { codigo: string; vence_en: string; invitacion: string | null } {
    const c = generarCodigo();
    const fila = this.datos.crearCodigo(c.buzon, c.huella, alcance);
    this.secretos.set(c.buzon, c.secreto);
    this.reconciliar();
    const cfg = this.datos.directo();
    const invitacion = cfg && this.directo.estado === "escuchando" ? formarInvitacion(c.texto, cfg.direccion, cfg.puerto) : null;
    return { codigo: c.texto, vence_en: fila.venceEn, invitacion };
  }

  /**
   * Configura el modo directo (`null` lo apaga). Escucha solo si además el acceso remoto está encendido. Un puerto
   * ocupado no se guarda; una dirección que la PC no tiene ahora sí, y queda `no_disponible` hasta que aparezca.
   */
  async configurarDirecto(direccion: string | null, puerto?: number): Promise<ReturnType<Remoto["estadoDirecto"]>> {
    const anterior = this.datos.directo();
    if (direccion === null) {
      this.datos.fijarDirecto(null);
    } else {
      const nuevo: Directo = {
        direccion: validarDireccion(direccion, this.direcciones()),
        puerto: validarPuerto(puerto ?? anterior?.puerto ?? PUERTO_DIRECTO_POR_DEFECTO),
      };
      this.datos.fijarDirecto(nuevo);
    }
    await this.alinearDirecto();
    if (this.directo.estado === "no_disponible" && this.directo.error === "EADDRINUSE") {
      const motivo = this.directo.motivo;
      this.datos.fijarDirecto(anterior);
      await this.alinearDirecto();
      throw new ReglaError("puerto_ocupado", `${motivo}: elegí otro puerto`);
    }
    this.informar();
    return this.estadoDirecto();
  }

  configurarRele(url: string, clave: string): void {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new ReglaError("rele_invalido", "la URL del relé no es válida");
    }
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
    if (u.protocol !== "wss:" && !(u.protocol === "ws:" && loopback)) throw new ReglaError("rele_invalido", "el relé va por wss:// (ws:// solo en loopback)");
    if (clave.trim().length < 24) throw new ReglaError("rele_invalido", "la clave del relé tiene al menos 24 caracteres");
    this.datos.fijarRele({ url: `${u.protocol}//${u.host}`, clave: clave.trim() });
    for (const buzon of [...this.escuchas.keys()]) this.dejarDeEscuchar(buzon);
    this.reconciliar();
  }

  /** ¿Responde el relé con esta clave? Un GET a su raíz: 204 con la clave buena, 401 con otra (plan 008, P3). */
  async probarRele(): Promise<{ estado: "responde" | "clave_rechazada" | "no_responde" | "sin_rele" }> {
    const rele = this.datos.rele();
    if (!rele) return { estado: "sin_rele" };
    const url = rele.url.replace(/^ws/, "http");
    try {
      const r = await fetch(`${url}/`, { headers: { authorization: `Bearer ${rele.clave}` }, signal: AbortSignal.timeout(5000) });
      if (r.status === 401 || r.status === 403) return { estado: "clave_rechazada" };
      return { estado: r.ok ? "responde" : "no_responde" };
    } catch {
      return { estado: "no_responde" };
    }
  }

  // ── Dueña: escuchar el relé ──────────────────────────────────────────────────

  /** Alinea las escuchas con el estado: nada con el interruptor apagado o sin relé. */
  reconciliar(): void {
    if (this.cerrado) return;
    const deseados = new Map<string, "codigo" | "dispositivo">();
    if (this.datos.interruptor() && this.datos.rele()) {
      for (const d of this.datos.dispositivos()) deseados.set(d.buzon, "dispositivo");
      for (const c of this.datos.codigosEscuchados()) deseados.set(c.buzon, "codigo");
    }
    for (const buzon of [...this.escuchas.keys()]) if (!deseados.has(buzon)) this.dejarDeEscuchar(buzon);
    for (const [buzon, tipo] of deseados) if (!this.escuchas.has(buzon)) this.escuchar(buzon, tipo);
    void this.alinearDirecto();
    // El canal de control con el panel: con relé y algo que informar (acceso encendido o enlaces).
    const quiereControl = Boolean(this.datos.rele()) && (this.datos.interruptor() || this.datos.enlaces().length > 0);
    if (quiereControl && !this.control) this.abrirControl();
    if (!quiereControl && this.control) this.dejarControl();
    this.informar();
  }

  // ── Panel del relé: informe y órdenes (plan 007) ─────────────────────────────

  /** Metadatos para el panel: nunca contenido de la memoria ni el texto de un código (D04). */
  informe() {
    const vigente = this.datos.codigoVigente();
    return {
      tipo: "informe" as const,
      nombre: this.datos.nombrePc(),
      version: version(),
      acceso: this.datos.interruptor(),
      leen: this.datos.dispositivos().map((d) => ({
        huella: huellaDe(d.clavePublica),
        nombre: d.nombre,
        alcance: { ambitos: d.alcance.ambitos.map(textoAmbito), pendientes: d.alcance.noValidadas },
        vence: d.venceEn,
        usado: d.usadoEn,
        revocado: Boolean(d.revocadoEn),
      })),
      lee: this.datos.enlaces().map((e) => ({ origen: e.origen, duena: huellaDe(e.claveDuena), vence: e.venceEn, usado: e.usadoEn })),
      codigo: vigente ? { vence: vigente.venceEn } : null,
      uso: this.datos.uso(7),
      pendientes: this.datos.pendientes().map((p) => ({ id: p.id, accion: p.accion, objetivo: p.objetivo, creado: p.creadoEn })),
    };
  }

  /** Manda el informe ahora si el canal está abierto; si no, sale al conectar. */
  informar(): void {
    if (this.cerrado) return;
    this.control?.canal?.enviar(this.informe());
  }

  /** Tras un cambio de uso: un solo informe en el próximo segundo, aunque haya muchas lecturas seguidas. */
  private informarPronto(): void {
    if (this.cerrado || this.informeProgramado || !this.control?.canal) return;
    this.informeProgramado = setTimeout(() => {
      this.informeProgramado = null;
      this.informar();
    }, 1000);
    this.informeProgramado.unref();
  }

  private abrirControl(): void {
    const control: ControlRele = { activa: true, canal: null, periodico: null };
    this.control = control;
    void (async () => {
      let pausa = 250;
      while (control.activa && !this.cerrado) {
        const rele = this.datos.rele();
        if (!rele) break;
        try {
          const canal = await conectarControl({ url: rele.url, clave: rele.clave, pc: this.huella, env: this.env });
          if (!control.activa) {
            canal.cerrar();
            break;
          }
          control.canal = canal;
          pausa = 250;
          const cerrado = new Promise<void>((ok) => canal.alCerrar(ok));
          canal.alMensaje((m) => void this.atenderOrden(canal, m));
          canal.enviar(this.informe());
          control.periodico = setInterval(() => {
            if (control.activa && !this.cerrado) canal.enviar(this.informe());
          }, INFORME_CADA_MS);
          control.periodico.unref();
          await cerrado;
        } catch {
          // relé caído, bloqueado o sin red: se reintenta con espera creciente
        } finally {
          if (control.periodico) clearInterval(control.periodico);
          control.periodico = null;
          control.canal = null;
        }
        if (!control.activa || this.cerrado) break;
        await new Promise((ok) => setTimeout(ok, pausa));
        pausa = Math.min(pausa * 2, 30_000);
      }
    })();
  }

  private dejarControl(): void {
    if (!this.control) return;
    this.control.activa = false;
    // El cierre del canal llega cuando el relé contesta; el informe periódico se corta ya, antes de cerrar la base.
    if (this.control.periodico) clearInterval(this.control.periodico);
    this.control.periodico = null;
    this.control.canal?.cerrar();
    this.control = null;
  }

  /**
   * Una orden del panel (D01): revocar y quitar enlace se cumplen aquí y quedan en el registro; renovar, alcance y
   * código quedan pendientes de la persona en la web local. El resultado vuelve al relé con el mismo id.
   */
  async atenderOrden(canal: CanalControl, mensaje: unknown): Promise<void> {
    const o = ORDEN.safeParse(mensaje);
    if (!o.success) return;
    const { id, accion, objetivo, datos } = o.data;
    const responder = (estado: "hecho" | "pendiente" | "error", texto?: string) => {
      canal.enviar({ tipo: "resultado", id, estado, ...(texto ? { mensaje: texto } : {}) });
      this.informar();
    };
    const lectora = typeof objetivo === "string" ? this.datos.dispositivos().find((d) => huellaDe(d.clavePublica) === objetivo) : undefined;
    try {
      switch (accion) {
        case "revocar": {
          if (!lectora) return responder("error", "esa PC no lee la memoria de esta");
          this.datos.revocar(lectora.id);
          this.datos.registrar({ dispositivoId: lectora.id, dispositivo: lectora.nombre, herramienta: "panel", pedido: null, ids: [], resultado: "rechazo", motivo: "revocado_desde_panel" });
          return responder("hecho", `${lectora.nombre} ya no puede leer esta memoria`);
        }
        case "quitar_enlace": {
          if (typeof objetivo !== "string" || !this.datos.quitarEnlace(objetivo)) return responder("error", "no hay un enlace con ese nombre");
          // Primero la respuesta: sin enlaces ni acceso, reconciliar cierra este mismo canal.
          responder("hecho", `enlace «${objetivo}» quitado`);
          this.reconciliar();
          return;
        }
        case "renovar":
          if (!lectora) return responder("error", "esa PC no lee la memoria de esta");
          this.datos.crearPendiente("renovar", objetivo as string);
          return responder("pendiente", `renovar ${lectora.nombre}: falta aceptarlo en la web de esta PC`);
        case "alcance": {
          if (!lectora) return responder("error", "esa PC no lee la memoria de esta");
          const alcance = ALCANCE_PANEL.safeParse(datos);
          if (!alcance.success) return responder("error", "alcance inválido");
          alcanceDesdePanel(alcance.data);
          this.datos.crearPendiente("alcance", objetivo as string, alcance.data);
          return responder("pendiente", `cambiar el alcance de ${lectora.nombre}: falta aceptarlo en la web de esta PC`);
        }
        case "codigo":
          this.datos.crearPendiente("codigo", null);
          return responder("pendiente", "código nuevo: falta aceptarlo en la web de esta PC, donde se verá");
        default:
          return responder("error", "orden desconocida");
      }
    } catch (error) {
      return responder("error", error instanceof ReglaError ? error.message : "no se pudo cumplir la orden");
    }
  }

  private dejarDeEscuchar(buzon: string): void {
    const e = this.escuchas.get(buzon);
    if (!e) return;
    e.activa = false;
    e.transporte?.cerrar();
    this.escuchas.delete(buzon);
  }

  private escuchar(buzon: string, tipo: "codigo" | "dispositivo"): void {
    const escucha: Escucha = { activa: true, transporte: null };
    this.escuchas.set(buzon, escucha);
    void (async () => {
      let pausa = 250;
      while (escucha.activa && !this.cerrado) {
        const rele = this.datos.rele();
        if (!rele) break;
        try {
          const t = await conectarRele({ url: rele.url, clave: rele.clave, buzon, env: this.env, pc: this.huella });
          if (!escucha.activa) {
            t.cerrar();
            break;
          }
          escucha.transporte = t;
          pausa = 250;
          await (tipo === "codigo" ? this.atenderCanje(t, buzon) : this.atenderEnlace(t, buzon));
        } catch {
          await new Promise((ok) => setTimeout(ok, pausa));
          pausa = Math.min(pausa * 2, 30_000);
        } finally {
          escucha.transporte?.cerrar();
          escucha.transporte = null;
        }
      }
    })();
  }

  // ── Dueña: el modo directo ───────────────────────────────────────────────────

  /** Alinea el servidor directo con el estado; las llamadas se encadenan para no abrir dos a la vez. */
  private alinearDirecto(): Promise<void> {
    this.alineandoDirecto = this.alineandoDirecto.then(() => this.alinearDirectoAhora()).catch(() => undefined);
    return this.alineandoDirecto;
  }

  private async alinearDirectoAhora(): Promise<void> {
    const cfg = this.cerrado || !this.datos.interruptor() ? null : this.datos.directo();
    const clave = cfg ? `${cfg.direccion}|${cfg.puerto}` : null;
    const d = this.directo;
    if (clave === d.clave && (d.servidor || d.reintento)) return;
    if (d.reintento) clearTimeout(d.reintento);
    d.reintento = null;
    if (d.servidor) {
      const viejo = d.servidor;
      d.servidor = null;
      await viejo.cerrar();
    }
    d.clave = clave;
    d.error = null;
    if (!cfg) {
      d.estado = "apagado";
      d.motivo = null;
      d.pausa = REINTENTO_DIRECTO_INICIAL_MS;
      return;
    }
    try {
      if (!this.direcciones().some((x) => x.direccion === cfg.direccion)) {
        throw Object.assign(new Error("dirección ausente"), { code: "EADDRNOTAVAIL" });
      }
      d.servidor = await abrirServidorDirecto({
        direccion: cfg.direccion,
        puerto: cfg.puerto,
        tipoDe: (buzon) => this.tipoDeBuzon(buzon),
        atender: (tipo, buzon, t) => (tipo === "codigo" ? this.atenderCanje(t, buzon, this.esperaMs * 5) : this.atenderEnlace(t, buzon, this.esperaMs * 5)),
        limite: this.limiteDirecto,
      });
      d.estado = "escuchando";
      d.motivo = null;
      d.pausa = REINTENTO_DIRECTO_INICIAL_MS;
    } catch (error) {
      // Nunca se escucha en otra dirección: se espera a que esta aparezca.
      d.estado = "no_disponible";
      d.motivo = motivoDeEscucha(error, cfg.direccion, cfg.puerto);
      d.error = (error as NodeJS.ErrnoException).code ?? null;
      d.reintento = setTimeout(() => {
        d.reintento = null;
        if (d.clave === clave) {
          d.clave = null;
          void this.alinearDirecto();
        }
      }, d.pausa);
      d.reintento.unref();
      d.pausa = Math.min(d.pausa * 2, REINTENTO_DIRECTO_MAXIMO_MS);
    }
  }

  /** Lo que la dueña atiende en un buzón ahora: los mismos que escucharía por el relé. */
  private tipoDeBuzon(buzon: string): "codigo" | "dispositivo" | null {
    if (!this.datos.interruptor()) return null;
    if (this.datos.dispositivos().some((d) => d.buzon === buzon)) return "dispositivo";
    if (this.datos.codigosEscuchados().some((c) => c.buzon === buzon)) return "codigo";
    return null;
  }

  /** Atiende un canje; true si la lectora probó el código. */
  private async atenderCanje(t: Transporte, buzon: string, esperaPrimerMensajeMs = ESCUCHA_SIN_PLAZO_MS): Promise<boolean> {
    let codigoId: number | null = null;
    let sesion;
    try {
      sesion = await abrirComoRespondedor(t, {
        yo: this.identidad,
        modo: "emparejar",
        esperaPrimerMensajeMs,
        esperaMs: this.esperaMs * 5,
        alLlegar: () => {
          const c = this.datos.codigoPorBuzon(buzon);
          const ahora = this.store.ahora().toISOString();
          const motivo: MotivoRechazo | null = !c
            ? "desconocido"
            : c.usadoEn
              ? "codigo_usado"
              : c.venceEn <= ahora
                ? "codigo_vencido"
                : c.intentos >= INTENTOS_CODIGO
                  ? "intentos_agotados"
                  : null;
          if (motivo || !c) {
            this.rechazo(null, "enlazar", null, motivo ?? "desconocido");
            return { rechazo: motivo ?? "desconocido" };
          }
          this.datos.sumarIntento(c.id);
          codigoId = c.id;
          const secreto = this.secretos.get(buzon);
          if (!secreto) {
            this.rechazo(null, "enlazar", null, "codigo_vencido");
            return { rechazo: "codigo_vencido" };
          }
          return { secreto };
        },
      });
    } catch (error) {
      // Con otro secreto, la lectora es la primera en ver la prueba inválida y corta: la dueña ve el corte. Todo
      // handshake de canje que no termina después de haber dado el secreto cuenta como secreto malo.
      const rechazadoAntes = error instanceof ErrorCanal && error.codigo === "rechazado";
      if (codigoId !== null && !rechazadoAntes) this.rechazo(null, "enlazar", null, "secreto_malo");
      return false;
    }
    try {
      const pedido = PEDIDO_ENLACE.safeParse(await sesion.recibir(this.esperaMs * 5));
      if (!pedido.success || codigoId === null) {
        this.rechazo(null, "enlazar", null, "operacion_no_permitida");
        sesion.enviar({ ok: false, error: { codigo: "operacion_no_permitida" } });
        return true;
      }
      const nombre = pedido.data.dispositivo;
      const id = codigoId;
      const resultado = transaction(this.store.db, () => {
        if (!this.datos.usarCodigo(id)) return null;
        return this.datos.crearDispositivo(nombre, sesion.otro, randomBytes(16).toString("base64url"), this.datos.codigo(id)?.alcance ?? null);
      });
      if (!resultado) {
        this.rechazo(null, "enlazar", null, "codigo_usado");
        sesion.enviar({ ok: false, error: { codigo: "codigo_usado" } });
        return true;
      }
      this.secretos.delete(buzon);
      this.datos.registrar({ dispositivoId: resultado.id, dispositivo: resultado.nombre, herramienta: "enlazar", pedido: null, ids: [], resultado: "lectura", motivo: null });
      sesion.enviar({ ok: true, enlace_id: resultado.id, buzon: resultado.buzon, vence_en: resultado.venceEn, nombre: this.datos.nombrePc() });
      this.reconciliar();
    } catch (error) {
      if (error instanceof ReglaError) sesion.enviar({ ok: false, error: { codigo: error.codigo } });
    } finally {
      sesion.cerrar();
    }
    return true;
  }

  /** Atiende una lectura; true si la lectora presentó la clave de un dispositivo vigente. */
  private async atenderEnlace(t: Transporte, buzon: string, esperaPrimerMensajeMs = ESCUCHA_SIN_PLAZO_MS): Promise<boolean> {
    let dispositivo: Dispositivo | null = null;
    let sesion;
    try {
      sesion = await abrirComoRespondedor(t, {
        yo: this.identidad,
        modo: "enlace",
        esperaPrimerMensajeMs,
        esperaMs: this.esperaMs * 5,
        aceptar: (estatica) => {
          dispositivo = this.datos.dispositivoPorBuzon(buzon);
          if (!dispositivo || estatica !== dispositivo.clavePublica) {
            this.rechazo(dispositivo, "conexion", null, "desconocido");
            return "desconocido";
          }
          const motivo = this.datos.estadoDispositivo(dispositivo);
          if (motivo) {
            this.rechazo(dispositivo, "conexion", null, motivo);
            return motivo;
          }
          return true;
        },
      });
    } catch {
      return false;
    }
    try {
      // Pedidos en fila por la misma sesión hasta que la lectora, el relé o el servidor directo la cierren (spec 011).
      // Cada uno se revalida, se registra y suma uso como si llegara solo. Una lectora anterior cierra tras el primero.
      for (let primero = true; ; primero = false) {
        const pedido = await sesion.recibir(primero ? this.esperaMs * 5 : ESPERA_PEDIDO_SIGUIENTE_MS);
        const respuesta = await this.atenderPedido(dispositivo as unknown as Dispositivo, pedido);
        // El nombre de esta PC viaja en cada respuesta para que la lectora lo mantenga al día (plan 008, P1).
        sesion.enviar({ ...(respuesta as object), nombre: this.datos.nombrePc() });
        const ok = (respuesta as { ok?: unknown }).ok === true;
        this.datos.sumarUso(ok ? { recibidas: 1, bytes: Buffer.byteLength(JSON.stringify(respuesta)) } : { rechazos: 1 });
        this.informarPronto();
        // Revocado o vencido: la lectora ya lo supo por la respuesta y la sesión termina aquí.
        const codigo = (respuesta as { error?: { codigo?: unknown } }).error?.codigo;
        if (codigo === "revocado" || codigo === "credencial_vencida") break;
      }
    } catch {
      // la lectora se fue o el canal se cortó: nada que responder
    } finally {
      sesion.cerrar();
    }
    return true;
  }

  /**
   * Responde un pedido de un dispositivo: solo las cuatro lecturas, dentro de su alcance, sin registrar uso. Se
   * exporta para probar la dueña sin relé.
   */
  async atenderPedido(dispositivo: Dispositivo, pedido: unknown): Promise<unknown> {
    const actual = this.datos.dispositivo(dispositivo.id);
    const motivo = this.datos.estadoDispositivo(actual);
    if (motivo) {
      this.rechazo(actual, herramientaDe(pedido), null, motivo);
      return { ok: false, error: { codigo: motivo } };
    }
    // Una lectora ≥ 0.4 agrega su nombre al pedido (plan 008, P1): se toma y se valida el resto como siempre.
    const { nombre, resto } = separarNombre(pedido);
    if (nombre) this.datos.fijarNombreDispositivo(actual.id, nombre);
    const p = PEDIDO.safeParse(resto);
    if (!p.success) {
      this.rechazo(actual, herramientaDe(pedido), resumirPedido(pedido), "operacion_no_permitida");
      return { ok: false, error: { codigo: "operacion_no_permitida" } };
    }
    this.datos.marcarUso(actual.id);
    const alcance = actual.alcance;
    const { op, datos } = p.data;
    const tipos = "filtros" in datos ? datos.filtros?.tipos : undefined;
    const registrar = (ids: number[], textoPedido: string) =>
      this.datos.registrar({ dispositivoId: actual.id, dispositivo: actual.nombre, herramienta: op, pedido: textoPedido, ids, resultado: "lectura", motivo: null });
    switch (op) {
      case "buscar": {
        const r = await this.buscador.buscar(datos.consulta, { filtros: { alcance, ...(tipos ? { tipos } : {}) }, limite: datos.limite ?? 10 });
        registrar(
          r.resultados.map((x) => x.entrada.id),
          JSON.stringify({ consulta: datos.consulta, ...(tipos ? { tipos } : {}) }),
        );
        return { ok: true, datos: { modo: r.modo, aviso: r.aviso, resultados: r.resultados.map(vistaResultado) } };
      }
      case "listar": {
        const entradas = this.store.listar({ alcance, ...(tipos ? { tipos } : {}) }, datos.limite ?? 50);
        registrar(
          entradas.map((e) => e.id),
          JSON.stringify(tipos ? { tipos } : {}),
        );
        return { ok: true, datos: { entradas: entradas.map((e) => vistaEntrada(e, false)) } };
      }
      case "leer":
      case "revisiones": {
        const visibles = this.enAlcance([datos.id], alcance);
        if (!visibles.has(datos.id)) {
          registrar([], JSON.stringify({ id: datos.id }));
          return { ok: false, error: { codigo: "no_encontrada" } };
        }
        registrar([datos.id], JSON.stringify({ id: datos.id }));
        if (op === "revisiones") return { ok: true, datos: { id: datos.id, revisiones: this.store.revisiones(datos.id).map(vistaRevision) } };
        const { entrada, relaciones } = this.store.leer(datos.id);
        const conAlcance = this.enAlcance(
          relaciones.map((r) => r.id),
          alcance,
        );
        return { ok: true, datos: { entrada: vistaEntrada(entrada), relaciones: relaciones.filter((r) => conAlcance.has(r.id)).map(vistaRelacion) } };
      }
    }
  }

  private enAlcance(ids: number[], alcance: Alcance): Set<number> {
    if (!ids.length) return new Set();
    const { sql, params } = clausulaFiltros({ alcance }, this.store.ahora());
    const filas = this.store.db
      .prepare(`SELECT e.* FROM entradas e WHERE ${sql} AND e.id IN (${ids.map(() => "?").join(",")})`)
      .all(...params, ...ids) as unknown as FilaEntrada[];
    return new Set(filas.map((f) => desdeFila(f).id));
  }

  private rechazo(d: Dispositivo | null, herramienta: string, pedido: string | null, motivo: string): void {
    this.datos.registrar({ dispositivoId: d?.id ?? null, dispositivo: d?.nombre ?? null, herramienta, pedido, ids: [], resultado: "rechazo", motivo });
  }

  // ── Lectora ──────────────────────────────────────────────────────────────────

  /**
   * Canjea un código por una credencial de solo lectura. Sin `origen`, el identificador sale del nombre que comunica
   * la dueña (D01); la lectora se presenta con el nombre configurado de esta PC.
   */
  async enlazar(codigoTexto: string, origen?: string | null, dispositivo = this.datos.nombrePc()): Promise<{ origen: string; nombre: string | null; vence_en: string }> {
    if (origen) validarOrigen(origen);
    if (origen && this.datos.enlace(origen)) throw new ReglaError("origen_repetido", `ya hay un enlace llamado «${origen}»`);
    const invitacion = leerInvitacion(codigoTexto);
    let codigo;
    try {
      codigo = leerCodigo(invitacion?.codigo ?? codigoTexto);
    } catch (error) {
      throw new ReglaError("codigo_invalido", (error as Error).message);
    }
    const rele = invitacion ? null : this.datos.rele();
    if (!invitacion && !rele) {
      throw new ReglaError("sin_rele", "falta configurar el relé (agent-memory remote relay <url>), o pegá la invitación directa: <código>@<dirección>:<puerto>");
    }
    let t: Transporte | null = null;
    try {
      t = invitacion
        ? await conectarDirecto({ host: invitacion.host, puerto: invitacion.puerto, buzon: codigo.buzon, esperaMs: this.esperaMs * 5 })
        : await this.conectarLectora(rele as { url: string; clave: string }, codigo.buzon, Date.now() + this.esperaMs * 5);
      const sesion = await abrirComoIniciador(t, { yo: this.identidad, secreto: codigo.secreto, esperaMs: this.esperaMs * 5 });
      sesion.enviar({ op: "enlazar", dispositivo: dispositivo.slice(0, 80) || "dispositivo" });
      const r = (await sesion.recibir(this.esperaMs * 5)) as {
        ok?: boolean;
        enlace_id?: number;
        buzon?: string;
        vence_en?: string;
        nombre?: unknown;
        error?: { codigo?: string };
      };
      sesion.cerrar();
      if (!r.ok || typeof r.buzon !== "string" || typeof r.vence_en !== "string" || typeof r.enlace_id !== "number") {
        const motivo = typeof r.error?.codigo === "string" && /^[a-z_]{1,40}$/.test(r.error.codigo) ? r.error.codigo : "rechazado";
        throw new ReglaError(motivo, `la dueña rechazó el código (${motivo})`);
      }
      const nombre = nombreValido(r.nombre);
      const elegido = origen ?? this.datos.origenLibre(nombre);
      const enlace = this.datos.guardarEnlace({
        origen: elegido,
        buzon: r.buzon,
        claveDuena: sesion.otro,
        enlaceId: r.enlace_id,
        venceEn: r.vence_en,
        nombre,
        direccion: invitacion ? hostPuerto(invitacion.host, invitacion.puerto) : null,
      });
      this.reconciliar();
      return { origen: enlace.origen, nombre: enlace.nombre, vence_en: enlace.venceEn };
    } catch (error) {
      if (error instanceof ReglaError) throw error;
      if (error instanceof ErrorCanal && error.codigo === "rechazado") throw new ReglaError(error.motivo ?? "rechazado", `la dueña rechazó el código (${error.motivo ?? "rechazado"})`);
      if (error instanceof ErrorCanal && error.codigo === "prueba_invalida") throw new ReglaError("codigo_invalido", "el código no coincide");
      if (error instanceof ErrorCanal && error.codigo === "version_incompatible") throw new ReglaError("version_incompatible", "la otra instalación corre una versión incompatible");
      if (error instanceof ErrorRele) throw new ReglaError("sin_respuesta", error.message);
      throw new ReglaError("sin_respuesta", "la dueña no respondió: ¿tiene el acceso remoto encendido y el código vigente?");
    } finally {
      t?.cerrar();
    }
  }

  /**
   * Conecta al buzón como lectora. Un `buzon_ocupado` justo después de otro pedido es el relé que todavía no procesó
   * el cierre anterior: se reintenta dentro del plazo.
   */
  private async conectarLectora(rele: { url: string; clave: string }, buzon: string, limite: number): Promise<Transporte> {
    for (;;) {
      try {
        return await conectarRele({ url: rele.url, clave: rele.clave, buzon, env: this.env, esperaMs: Math.max(100, limite - Date.now()), pc: this.huella, rol: "lectora" });
      } catch (error) {
        if (!(error instanceof ErrorRele && error.codigo === "buzon_ocupado") || Date.now() + 50 >= limite) throw error;
        await new Promise((ok) => setTimeout(ok, 50));
      }
    }
  }

  tieneEnlaces(): boolean {
    return this.datos.enlaces().length > 0;
  }

  /** Un pedido de lectura a un origen; el resultado llega marcado como dato externo. */
  async pedir(origen: string, op: LecturaRemota, datos: Record<string, unknown>): Promise<Record<string, unknown>> {
    const enlace = this.datos.enlace(origen);
    if (!enlace) throw new ReglaError("origen_desconocido", `no hay un enlace llamado «${origen}»`);
    const anterior = this.enCurso.get(origen) ?? Promise.resolve();
    const actual = anterior.catch(() => undefined).then(() => this.pedirRegistrando(enlace, op, datos));
    this.enCurso.set(origen, actual);
    try {
      const r = await actual;
      // Respondió: las búsquedas vuelven a consultarlo.
      this.omisiones.delete(origen);
      return r;
    } catch (error) {
      if (error instanceof ErrorEnlace && error.estado === "sin_respuesta") {
        const previa = this.omisiones.get(origen);
        // Una búsqueda ya contó este fallo al dejar de esperarlo: se conserva su omisión sin sumar otro.
        if (previa?.enCurso) previa.enCurso = false;
        else this.omitirDesdeAhora(origen, error.motivo);
      }
      // Cualquier otra respuesta (un rechazo, una entrada que no está) prueba que el enlace responde.
      else this.omisiones.delete(origen);
      throw error;
    } finally {
      if (this.enCurso.get(origen) === actual) this.enCurso.delete(origen);
    }
  }

  private omitirDesdeAhora(origen: string, motivo: string | null, enCurso = false): void {
    const fallos = (this.omisiones.get(origen)?.fallos ?? 0) + 1;
    const plazo = Math.min(OMISION_INICIAL_MS * 2 ** (fallos - 1), OMISION_MAXIMA_MS);
    this.omisiones.set(origen, { fallos, hasta: this.store.ahora().getTime() + plazo, motivo, enCurso });
  }

  /**
   * Un pedido de búsqueda con el tope de espera de las búsquedas. Si vence, el enlace queda omitido como si no hubiera
   * respondido; el pedido sigue de fondo y su resultado solo ajusta la omisión.
   */
  private pedirConTope(origen: string, datos: Record<string, unknown>): Promise<Record<string, unknown>> {
    const pedido = this.pedir(origen, "buscar", datos);
    if (this.esperaBusquedaMs >= this.esperaMs) return pedido;
    let reloj: NodeJS.Timeout | undefined;
    const tope = new Promise<never>((_, mal) => {
      reloj = setTimeout(() => {
        const motivo = `no respondió en ${formatoSegundos(this.esperaBusquedaMs)}; la búsqueda siguió sin esperarlo`;
        this.omitirDesdeAhora(origen, motivo, true);
        mal(new ErrorEnlace("sin_respuesta", origen, motivo));
      }, this.esperaBusquedaMs);
      reloj.unref();
    });
    pedido.catch(() => undefined);
    return Promise.race([pedido, tope]).finally(() => clearTimeout(reloj));
  }

  /**
   * Búsqueda en todos los enlaces en paralelo, con la espera corta; nunca falla: cada enlace dice su estado. Un enlace
   * que acaba de no responder se omite sin esperarlo hasta `reintento_en`; una lectura que lo nombra lo intenta igual.
   */
  async buscarEnEnlaces(consulta: string, filtros: Record<string, unknown> | undefined, limite: number | undefined) {
    const enlaces = this.datos.enlaces();
    const ahora = this.store.ahora().getTime();
    const respuestas = await Promise.all(
      enlaces.map(async (e) => {
        const omision = this.omisiones.get(e.origen);
        if (omision && omision.hasta > ahora) {
          return {
            origen: e.origen,
            estado: "omitido" as EstadoEnlace,
            motivo: `no respondió en una consulta reciente${omision.motivo ? ` (${omision.motivo})` : ""}; no se lo esperó`,
            reintento_en: new Date(omision.hasta).toISOString(),
            resultados: [],
          };
        }
        try {
          const r = await this.pedirConTope(e.origen, limpiar({ consulta, filtros, limite }));
          return { origen: e.origen, estado: "ok" as EstadoEnlace, motivo: null, resultados: (r.resultados as unknown[] | undefined) ?? [] };
        } catch (error) {
          const fallo = error instanceof ErrorEnlace ? error : new ErrorEnlace("sin_respuesta", e.origen, null);
          return { origen: e.origen, estado: fallo.estado as EstadoEnlace, motivo: fallo.motivo, resultados: [] };
        }
      }),
    );
    return {
      resultados: respuestas.flatMap((r) => r.resultados),
      enlaces: respuestas.map(({ resultados: _r, ...enlace }) => enlace),
    };
  }

  /** Pide y deja constancia local de la consulta (sin el contenido devuelto), para la actividad de la conexión. */
  private async pedirRegistrando(enlace: Enlace, op: LecturaRemota, datos: Record<string, unknown>): Promise<Record<string, unknown>> {
    const base = { huella: huellaDe(enlace.claveDuena), origen: enlace.origen, herramienta: op, pedido: resumirConsulta(op, datos) };
    try {
      const r = await this.pedirAhora(enlace, op, datos);
      this.datos.registrarConsulta({ ...base, ids: idsDeRespuesta(r), resultado: "lectura", motivo: null });
      return r;
    } catch (error) {
      const motivo = error instanceof ErrorEnlace ? (error.motivo ?? error.estado) : error instanceof ReglaError ? error.codigo : "error";
      this.datos.registrarConsulta({ ...base, ids: [], resultado: "rechazo", motivo });
      throw error;
    }
  }

  private async pedirAhora(enlace: Enlace, op: LecturaRemota, datos: Record<string, unknown>): Promise<Record<string, unknown>> {
    // Cada enlace va siempre por el camino con que se canjeó: directo a su dirección o por el relé.
    const destino = enlace.direccion ? leerDestino(enlace.direccion) : null;
    if (enlace.direccion && !destino) throw new ErrorEnlace("sin_respuesta", enlace.origen, "dirección del enlace ilegible");
    const rele = destino ? null : this.datos.rele();
    if (!destino && !rele) throw new ErrorEnlace("sin_respuesta", enlace.origen, "sin relé configurado");
    const clave = `${enlace.buzon}|${enlace.claveDuena}|${destino ? (enlace.direccion as string) : (rele as { url: string }).url}`;
    const limite = Date.now() + this.esperaMs;
    const resta = (): number => Math.max(100, limite - Date.now());
    let reloj: NodeJS.Timeout | undefined;
    // El paso en curso va en el motivo: un plazo vencido al conectar no se arregla igual que uno esperando la respuesta.
    let paso = "al conectar";
    const plazoVencido = (): string => `plazo de ${this.esperaMs} ms vencido ${paso}`;
    /** El transporte del intento en curso: su código de cierre dice si el relé avisó que la dueña no está. */
    let enUso: Transporte | null = null;
    let abierta: SesionLectora | null = null;
    let abandonado = false;
    const vencido = new Promise<never>((_, mal) => {
      reloj = setTimeout(() => mal(new ErrorEnlace("sin_respuesta", enlace.origen, plazoVencido())), this.esperaMs);
    });
    const idaYVuelta = async (s: SesionLectora): Promise<unknown> => {
      enUso = s.t;
      abierta = s;
      paso = "esperando la respuesta";
      // Solo una dueña ≥ 0.4 (que ya dijo su nombre) acepta el campo `nombre` en el pedido (plan 008, P1).
      s.sesion.enviar(enlace.nombre ? { op, datos, nombre: this.datos.nombrePc() } : { op, datos });
      return s.sesion.recibir(resta());
    };
    const trabajo = (async () => {
      const guardada = this.sesiones.get(enlace.origen);
      if (guardada && guardada.viva && guardada.clave === clave) {
        try {
          return await idaYVuelta(guardada);
        } catch (error) {
          // Se cerró antes de responder (el relé la cerró por tiempo sin uso, la dueña se fue o era de una dueña que
          // cierra tras cada respuesta): una conexión nueva, una sola vez, dentro del mismo plazo.
          if (!(error instanceof ErrorCanal && error.codigo === "cerrado") || abandonado) throw error;
          this.descartarSesion(enlace.origen, guardada);
        }
      } else if (guardada) this.descartarSesion(enlace.origen, guardada);
      paso = "al conectar";
      const t = destino
        ? await conectarDirecto({ ...destino, buzon: enlace.buzon, esperaMs: resta() })
        : await this.conectarLectora(rele as { url: string; clave: string }, enlace.buzon, limite);
      enUso = t;
      if (abandonado) {
        t.cerrar();
        throw new ErrorCanal("tiempo");
      }
      paso = "en el saludo con la dueña";
      let sesion: Sesion;
      try {
        sesion = await abrirComoIniciador(t, { yo: this.identidad, otro: enlace.claveDuena, esperaMs: resta() });
      } catch (error) {
        t.cerrar();
        throw error;
      }
      const nueva: SesionLectora = { clave, t, sesion, viva: true };
      t.alCerrar(() => {
        nueva.viva = false;
        if (this.sesiones.get(enlace.origen) === nueva) this.sesiones.delete(enlace.origen);
      });
      if (abandonado || this.cerrado) {
        sesion.cerrar();
        throw new ErrorCanal("tiempo");
      }
      if (nueva.viva) this.sesiones.set(enlace.origen, nueva);
      return idaYVuelta(nueva);
    })();
    let bien = false;
    try {
      const r = (await Promise.race([trabajo, vencido])) as { ok?: unknown; datos?: unknown; nombre?: unknown; error?: { codigo?: unknown } } | null;
      const nombreDuena = nombreValido(r?.nombre);
      if (nombreDuena) this.datos.fijarNombreEnlace(enlace.origen, nombreDuena);
      if (r && r.ok === true && typeof r.datos === "object" && r.datos !== null) {
        bien = true;
        this.datos.sumarUso({ hechas: 1, bytes: Buffer.byteLength(JSON.stringify(r.datos)) });
        this.datos.marcarUsoEnlace(enlace.origen);
        this.informarPronto();
        return marcarExterno(r.datos as Record<string, unknown>, enlace.origen);
      }
      const codigo = typeof r?.error?.codigo === "string" ? r.error.codigo : "error_remoto";
      // Una entrada que no está o una operación no permitida dejan la sesión en uso; un rechazo de acceso la termina.
      if (codigo === "no_encontrada" || codigo === "operacion_no_permitida") bien = true;
      if (codigo === "revocado" || codigo === "credencial_vencida") throw new ErrorEnlace("rechazado", enlace.origen, codigo);
      if (codigo === "no_encontrada") throw new ReglaError("no_encontrada", `no existe esa entrada en «${enlace.origen}» o no está compartida`);
      if (codigo === "operacion_no_permitida") throw new ReglaError("operacion_no_permitida", "el enlace es de solo lectura");
      throw new ErrorEnlace("rechazado", enlace.origen, "error_remoto");
    } catch (error) {
      abandonado = true;
      if (error instanceof ReglaError) throw error;
      if (error instanceof ErrorCanal && error.codigo === "rechazado") throw new ErrorEnlace("rechazado", enlace.origen, error.motivo ?? null);
      if (error instanceof ErrorCanal && error.codigo === "version_incompatible") throw new ErrorEnlace("version_incompatible", enlace.origen, null);
      if (error instanceof ErrorRele && error.codigo === "clave_rele") throw new ErrorEnlace("sin_respuesta", enlace.origen, "el relé rechazó la clave");
      // Los mensajes de ErrorRele y los códigos del canal son texto de esta instalación, nunca de la otra punta.
      if (error instanceof ErrorRele) throw new ErrorEnlace("sin_respuesta", enlace.origen, error.message);
      if (error instanceof ErrorCanal && error.codigo === "tiempo") throw new ErrorEnlace("sin_respuesta", enlace.origen, plazoVencido());
      if (error instanceof ErrorCanal && error.codigo === "cerrado") {
        // El relé (spec 011) cierra con 4004 a una lectora que sigue sola en el buzón tras el margen de gracia.
        const ausente = (enUso as Transporte | null)?.cierre?.()?.codigo === CIERRE_DUENA_AUSENTE;
        throw new ErrorEnlace("sin_respuesta", enlace.origen, ausente ? MOTIVO_DUENA_AUSENTE : `la conexión se cerró ${paso}`);
      }
      if (error instanceof ErrorCanal) throw new ErrorEnlace("sin_respuesta", enlace.origen, `fallo del canal: ${error.codigo}`);
      throw new ErrorEnlace("sin_respuesta", enlace.origen, null);
    } finally {
      clearTimeout(reloj);
      trabajo.catch(() => undefined);
      // Un plazo vencido, una respuesta ilegible o un rechazo de acceso descartan la sesión: una respuesta tardía
      // desordenaría el contador del canal. El resto la deja abierta para el pedido siguiente.
      if (!bien && abierta) this.descartarSesion(enlace.origen, abierta);
    }
  }

  /** Cierra una sesión de lectora y la saca de las guardadas si todavía es la de ese origen. */
  private descartarSesion(origen: string, s: SesionLectora): void {
    s.viva = false;
    if (this.sesiones.get(origen) === s) this.sesiones.delete(origen);
    s.sesion.cerrar();
  }
}

/**
 * Un ámbito del alcance como texto del panel: «global», la referencia del proyecto tal cual («proyecto:x») o
 * «repo:<ref>».
 */
function textoAmbito(a: Alcance["ambitos"][number]): string {
  if (a.ambito === "global") return "global";
  if (a.ambito === "proyecto") return a.ref ?? "proyecto";
  return `repo:${a.ref ?? ""}`;
}

/** Alcance en la forma del panel al de la base; lanza si un ámbito no es válido. */
function alcanceDesdePanel(datos: unknown): Alcance {
  const a = ALCANCE_PANEL.parse(datos);
  return {
    ambitos: a.ambitos.map((texto) => {
      if (texto === "global") return { ambito: "global" as const, ref: null };
      if (texto.startsWith("proyecto:") && texto.length > 9) return { ambito: "proyecto" as const, ref: texto };
      if (texto.startsWith("repo:") && texto.length > 5) return { ambito: "repo" as const, ref: texto.slice(5) };
      throw new ReglaError("ambito_invalido", `ámbito desconocido: ${texto}`);
    }),
    noValidadas: a.pendientes,
  };
}

/** Todo lo que viene de otra instalación lleva su origen y la marca de dato externo, en cada entrada. */
function marcarExterno(datos: Record<string, unknown>, origen: string): Record<string, unknown> {
  const marcar = (x: unknown) => (typeof x === "object" && x !== null && !Array.isArray(x) ? { ...(x as object), origen, dato_externo: true } : x);
  const r: Record<string, unknown> = { ...datos, origen, dato_externo: true };
  for (const clave of ["resultados", "entradas", "revisiones", "relaciones"]) {
    if (Array.isArray(datos[clave])) r[clave] = (datos[clave] as unknown[]).map(marcar);
  }
  if (datos.entrada !== undefined) r.entrada = marcar(datos.entrada);
  return r;
}

function herramientaDe(pedido: unknown): string {
  const op = typeof pedido === "object" && pedido !== null ? (pedido as { op?: unknown }).op : undefined;
  return typeof op === "string" ? op.replace(/[^a-z_]/g, "").slice(0, 40) || "desconocida" : "desconocida";
}

function resumirPedido(pedido: unknown): string | null {
  try {
    const texto = JSON.stringify((pedido as { datos?: unknown })?.datos ?? null);
    return texto.length > 500 ? `${texto.slice(0, 500)}…` : texto;
  } catch {
    return null;
  }
}

function limpiar<T extends Record<string, unknown>>(o: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** Nombre de PC que llega de la otra instalación: texto de 1 a 80 caracteres, o null. */
function nombreValido(valor: unknown): string | null {
  if (typeof valor !== "string") return null;
  const limpio = valor.replace(/\s+/g, " ").trim().slice(0, 80);
  return limpio || null;
}

/** Separa el `nombre` opcional de un pedido de lectura del resto, que se valida con el esquema estricto de siempre. */
function separarNombre(pedido: unknown): { nombre: string | null; resto: unknown } {
  if (!pedido || typeof pedido !== "object" || Array.isArray(pedido) || !("nombre" in pedido)) return { nombre: null, resto: pedido };
  const { nombre, ...resto } = pedido as Record<string, unknown>;
  return { nombre: nombreValido(nombre), resto };
}

export function validarOrigen(origen: string): void {
  if (!NOMBRE_ORIGEN.test(origen)) throw new ReglaError("origen_invalido", "el nombre del enlace va en minúsculas, números, - y _ (hasta 40)");
}

/**
 * El pedido en una línea: solo el id pedido. El texto de una búsqueda no se guarda en la lectora (P9: la lectora no
 * guarda nada que pueda coincidir con lo leído); la dueña sí lo registra en su lado.
 */
function resumirConsulta(op: LecturaRemota, datos: Record<string, unknown>): string | null {
  if ((op === "leer" || op === "revisiones") && typeof datos.id === "number") return JSON.stringify({ id: datos.id });
  return null;
}

/** Ids de entradas que trajo una respuesta, para la actividad (nunca su contenido). */
function idsDeRespuesta(r: Record<string, unknown>): number[] {
  const ids = new Set<number>();
  const tomar = (x: unknown) => {
    if (x && typeof x === "object" && typeof (x as { id?: unknown }).id === "number") ids.add((x as { id: number }).id);
  };
  for (const clave of ["resultados", "entradas"]) {
    const lista = r[clave];
    if (Array.isArray(lista)) lista.forEach(tomar);
  }
  tomar(r.entrada);
  if (typeof r.id === "number") ids.add(r.id);
  return [...ids].slice(0, 100);
}

/** «4 s», «0,3 s»: el tope de espera dicho como lo lee la persona. */
function formatoSegundos(ms: number): string {
  return `${(ms / 1000).toLocaleString("es")} s`;
}
