import { afterEach, describe, expect, it, vi } from "vitest";
import { abrirComoRespondedor, cargarIdentidad, type Transporte } from "../../src/remoto/canal.js";
import type { DireccionPc } from "../../src/remoto/directo.js";
import { crearRele, type OpcionesRele, type Rele } from "../../src/remoto/rele.js";
import { MOTIVO_DUENA_AUSENTE } from "../../src/remoto/remoto.js";
import { conectarRele } from "../../src/remoto/transporte.js";
import { puertoLibre } from "../helpers/servicio.js";
import { CLAVE_RELE, enlazar, esperar, instalacion, type Instalacion } from "./instalaciones.js";

// Spec 011: lecturas seguidas al mismo origen reutilizan la sesión cifrada; el relé cierra el par sin uso y avisa en
// el acto cuando la dueña no está.

const MARCA = "cadena-marcada-sesion-4b9d";
const LOOPBACK: DireccionPc[] = [{ direccion: "127.0.0.1", interfaz: "lo0", tailscale: false }];
const abiertos: { cerrar(): Promise<void> | void }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const a of abiertos.splice(0).reverse()) await a.cerrar();
});

interface Mundo {
  rele: Rele;
  duena: Instalacion;
  lectora: Instalacion;
  id: number;
}

async function mundo(op: { rele?: Partial<OpcionesRele>; esperaMs?: number } = {}): Promise<Mundo> {
  const rele = await crearRele({ clave: CLAVE_RELE, ...op.rele });
  const duena = await instalacion();
  const lectora = await instalacion({ esperaMs: op.esperaMs ?? 2000 });
  abiertos.push(rele, duena, lectora);
  const id = await enlazar(duena, lectora, rele);
  await duena.persona("remoto_alcance", { id, ambitos: [{ ambito: "global", ref: null }], no_validadas: false });
  return { rele, duena, lectora, id };
}

async function validada(i: Instalacion, titulo: string): Promise<number> {
  return (await i.app.store.crear({ tipo: "leccion", titulo, contenido: `${titulo} ${MARCA}`, ambito: "global", ambitoRef: null }, { actor: "agente", confirmado: true })).entrada.id;
}

function buzonDe(m: Mundo): string {
  return (m.duena.app.remoto.datos.dispositivos()[0] as { buzon: string }).buzon;
}

/** Apaga la dueña y espera a que el relé procese su salida: si no, la lectora puede emparejarse con un extremo que se cierra. */
async function apagarDuena(m: Mundo): Promise<void> {
  await m.duena.persona("remoto_interruptor", { encendido: false });
  await esperar(() => m.rele.extremos(buzonDe(m)) === 0);
}

async function enlaceDe(lectora: Instalacion): Promise<{ conexion_viva: boolean; usado_en: string | null }> {
  const { datos } = await lectora.agente("enlace_estado");
  return datos.enlaces[0];
}

/** Lo que la dueña registró y sumó como recibido hoy. */
function registroDe(m: Mundo): { pedidos: number; recibidas: number } {
  return { pedidos: m.duena.app.remoto.datos.registro({ dispositivoId: m.id }).length, recibidas: m.duena.app.remoto.datos.uso(1)[0]?.recibidas ?? 0 };
}

type Paso = "responder" | "responder_y_cerrar" | "cerrar_sin_responder" | "callar";

/**
 * Una dueña a mano en el buzón del dispositivo, con la identidad de la real (que se apaga antes): permite simular una
 * dueña anterior (cierra tras cada respuesta), una que se va antes de responder o una que se cuelga sin cerrar.
 */
async function duenaFalsa(m: Mundo, pasos: Paso[]): Promise<{ conexiones: () => number; pedidos: () => number }> {
  await apagarDuena(m);
  const d = m.duena.app.remoto.datos.dispositivos()[0] as { buzon: string; clavePublica: string };
  const yo = cargarIdentidad(m.duena.app.remoto.datos.identidad());
  let conexiones = 0;
  let pedidos = 0;
  let activo = true;
  let actual: Transporte | null = null;
  abiertos.push({
    cerrar: () => {
      activo = false;
      actual?.cerrar();
    },
  });
  void (async () => {
    while (activo) {
      let t: Transporte;
      try {
        t = await conectarRele({ url: m.rele.url, clave: CLAVE_RELE, buzon: d.buzon });
      } catch {
        await new Promise((ok) => setTimeout(ok, 20));
        continue;
      }
      actual = t;
      conexiones++;
      try {
        const s = await abrirComoRespondedor(t, { yo, modo: "enlace", aceptar: (e) => e === d.clavePublica || "desconocido", esperaPrimerMensajeMs: 60_000 });
        for (;;) {
          await s.recibir(60_000);
          const paso = pasos[pedidos++] ?? "responder";
          if (paso === "callar") continue;
          if (paso === "cerrar_sin_responder") break;
          s.enviar({ ok: true, datos: { entradas: [] } });
          if (paso === "responder_y_cerrar") break;
        }
      } catch {
        // la lectora o el relé cerraron
      } finally {
        t.cerrar();
      }
    }
  })();
  await esperar(() => conexiones === 1 && m.rele.extremos(d.buzon) === 1);
  return { conexiones: () => conexiones, pedidos: () => pedidos };
}

describe("lecturas seguidas reutilizan la sesión cifrada (F1)", () => {
  it("ráfaga por relé: cuatro lecturas, una sola conexión de la lectora; la dueña registra y suma cuatro pedidos (AC-01, AC-06)", async () => {
    const m = await mundo();
    const id = await validada(m.duena, "Entrada de la ráfaga");
    // La dueña ya escucha el buzón del dispositivo: lo que se cuente después es de la lectora.
    await esperar(() => m.rele.extremos(buzonDe(m)) === 1);
    const antes = m.rele.aceptadas();
    const registro = registroDe(m);
    for (let i = 0; i < 4; i++) {
      const r = await m.lectora.agente("leer", { id, origen: "trabajo" });
      expect(r.status, JSON.stringify(r.datos)).toBe(200);
      expect(r.datos.entrada.titulo).toBe("Entrada de la ráfaga");
    }
    // Sin reutilizar serían ocho: cuatro de la lectora y cuatro de la dueña volviendo a entrar al buzón.
    expect(m.rele.aceptadas() - antes).toBe(1);
    expect(registroDe(m)).toEqual({ pedidos: registro.pedidos + 4, recibidas: registro.recibidas + 4 });
    expect((await enlaceDe(m.lectora)).conexion_viva).toBe(true);
  });

  it("ráfaga en modo directo: cuatro lecturas, un solo saludo con la dueña (AC-01)", async () => {
    const duena = await instalacion({ direcciones: () => LOOPBACK });
    const lectora = await instalacion();
    abiertos.push(duena, lectora);
    const puerto = await puertoLibre();
    await duena.persona("remoto_interruptor", { encendido: true });
    expect((await duena.persona("remoto_directo", { direccion: "127.0.0.1", puerto })).status).toBe(200);
    const id = await validada(duena, "Entrada directa");
    const { datos: codigo } = await duena.persona("remoto_codigo", { ambitos: [{ ambito: "global", ref: null }] });
    const canje = await lectora.persona("remoto_canjear", { codigo: codigo.invitacion });
    expect(canje.status, JSON.stringify(canje.datos)).toBe(200);
    const saludos = vi.spyOn(duena.app.remoto as unknown as { atenderEnlace: (...a: unknown[]) => Promise<boolean> }, "atenderEnlace");
    for (let i = 0; i < 4; i++) {
      const r = await lectora.agente("leer", { id, origen: canje.datos.origen });
      expect(r.status, JSON.stringify(r.datos)).toBe(200);
    }
    expect(saludos).toHaveBeenCalledTimes(1);
  });

  it("revocar con la conexión abierta rechaza el pedido siguiente por esa misma sesión (AC-05)", async () => {
    const m = await mundo();
    const id = await validada(m.duena, "Antes de revocar");
    expect((await m.lectora.agente("leer", { id, origen: "trabajo" })).status).toBe(200);
    expect((await enlaceDe(m.lectora)).conexion_viva).toBe(true);
    await m.duena.persona("remoto_revocar", { id: m.id });
    const r = await m.lectora.agente("leer", { id, origen: "trabajo" });
    expect(r.datos.error).toMatchObject({ codigo: "rechazado" });
    expect(r.datos.error.mensaje).toContain("revocado");
    // Fue por la sesión abierta: la dueña lo rechazó como pedido («leer»), no en un saludo nuevo («conexion»).
    const [rechazo] = m.duena.app.remoto.datos.registro({ dispositivoId: m.id, soloRechazos: true });
    expect(rechazo).toMatchObject({ herramienta: "leer", motivo: "revocado" });
    // Tras el rechazo la sesión se descarta.
    await esperar(async () => !(await enlaceDe(m.lectora)).conexion_viva);
  });

  it("una credencial vencida con la conexión abierta rechaza el pedido siguiente (AC-05)", async () => {
    const m = await mundo();
    const id = await validada(m.duena, "Antes de vencer");
    expect((await m.lectora.agente("leer", { id, origen: "trabajo" })).status).toBe(200);
    m.duena.avanzar(31 * 86_400_000);
    const r = await m.lectora.agente("leer", { id, origen: "trabajo" });
    expect(r.datos.error).toMatchObject({ codigo: "rechazado" });
    expect(r.datos.error.mensaje).toContain("credencial_vencida");
  });

  it("una dueña anterior, que cierra tras cada respuesta: cada lectura reconecta y responde (AC-09)", async () => {
    const m = await mundo();
    const falsa = await duenaFalsa(m, ["responder_y_cerrar", "responder_y_cerrar", "responder_y_cerrar"]);
    for (let i = 0; i < 3; i++) expect(await m.lectora.app.remoto.pedir("trabajo", "listar", {})).toMatchObject({ entradas: [], origen: "trabajo" });
    expect(falsa.pedidos()).toBe(3);
    expect(falsa.conexiones()).toBeGreaterThanOrEqual(3);
  });

  it("si la sesión reutilizada se cierra antes de responder, reintenta una vez por una conexión nueva (T1.3)", async () => {
    const m = await mundo();
    const falsa = await duenaFalsa(m, ["responder", "cerrar_sin_responder", "responder"]);
    await m.lectora.app.remoto.pedir("trabajo", "listar", {});
    const antes = m.rele.aceptadas();
    expect(await m.lectora.app.remoto.pedir("trabajo", "listar", {})).toMatchObject({ entradas: [] });
    expect(falsa.pedidos()).toBe(3);
    // Una conexión nueva de la lectora y la de la dueña que volvió a entrar.
    expect(m.rele.aceptadas() - antes).toBe(2);
  });
});

describe("la conexión reutilizada se cierra sola y se reconecta (F2)", () => {
  it("tras el cierre por tiempo sin uso, la lectura siguiente reconecta y responde (AC-02, AC-04)", async () => {
    const m = await mundo({ rele: { sinUsoParMs: 300 } });
    const id = await validada(m.duena, "Entrada sin uso");
    expect((await m.lectora.agente("leer", { id, origen: "trabajo" })).status).toBe(200);
    expect((await enlaceDe(m.lectora)).conexion_viva).toBe(true);
    // El relé cierra el par en los dos extremos; la dueña vuelve a entrar sola al buzón.
    await esperar(async () => !(await enlaceDe(m.lectora)).conexion_viva);
    const d = m.duena.app.remoto.datos.dispositivos()[0] as { buzon: string };
    await esperar(() => m.rele.extremos(d.buzon) === 1);
    const r = await m.lectora.agente("leer", { id, origen: "trabajo" });
    expect(r.status, JSON.stringify(r.datos)).toBe(200);
  });

  it("con una dueña que se cuelga sin cerrar, la lectura termina en sin_respuesta con motivo dentro del plazo y descarta la sesión (AC-04)", async () => {
    const m = await mundo({ esperaMs: 800 });
    await duenaFalsa(m, ["responder", "callar"]);
    await m.lectora.app.remoto.pedir("trabajo", "listar", {});
    const inicio = Date.now();
    await expect(m.lectora.app.remoto.pedir("trabajo", "listar", {})).rejects.toMatchObject({ estado: "sin_respuesta", motivo: "plazo de 800 ms vencido esperando la respuesta" });
    expect(Date.now() - inicio).toBeLessThan(800 + 500);
    expect((await enlaceDe(m.lectora)).conexion_viva).toBe(false);
  });
});

describe("el relé avisa en el acto que la dueña no está (F3)", () => {
  it("laptop apagada: memory_get con origen falla con el motivo de ausencia en menos de la mitad del plazo (AC-07)", async () => {
    const m = await mundo({ esperaMs: 6000 });
    await apagarDuena(m);
    const inicio = Date.now();
    const r = await m.lectora.agente("leer", { id: 1, origen: "trabajo" });
    expect(Date.now() - inicio).toBeLessThan(3000);
    expect(r.datos.error).toMatchObject({ codigo: "sin_respuesta" });
    expect(r.datos.error.mensaje).toContain(MOTIVO_DUENA_AUSENTE);
  });

  it("dueña reconectando: si entra dentro del margen, la lectura responde (AC-07)", async () => {
    const m = await mundo({ esperaMs: 6000 });
    const id = await validada(m.duena, "Entrada tras volver");
    await apagarDuena(m);
    const lectura = m.lectora.agente("leer", { id, origen: "trabajo" });
    await new Promise((ok) => setTimeout(ok, 300));
    await m.duena.persona("remoto_interruptor", { encendido: true });
    const r = await lectura;
    expect(r.status, JSON.stringify(r.datos)).toBe(200);
  });

  it("memory_search con la dueña ausente devuelve el enlace sin_respuesta con el motivo de ausencia antes de los 4 s (AC-07)", async () => {
    const m = await mundo({ esperaMs: 6000 });
    await validada(m.lectora, "Nota local");
    await apagarDuena(m);
    const inicio = Date.now();
    const r = await m.lectora.agente("buscar", { consulta: MARCA });
    expect(Date.now() - inicio).toBeLessThan(4000);
    expect(r.datos.enlaces).toEqual([{ origen: "trabajo", estado: "sin_respuesta", motivo: MOTIVO_DUENA_AUSENTE }]);
  });

  it("con un relé que no avisa, la lectora nueva espera su plazo como antes (AC-09)", async () => {
    // Un margen mayor que el plazo equivale a un relé anterior, que ignora la cabecera de rol.
    const m = await mundo({ rele: { graciaDuenaMs: 600_000 }, esperaMs: 800 });
    await apagarDuena(m);
    await expect(m.lectora.app.remoto.pedir("trabajo", "listar", {})).rejects.toMatchObject({
      estado: "sin_respuesta",
      motivo: "plazo de 800 ms vencido en el saludo con la dueña",
    });
  });
});

describe("remote status dice si la conexión está viva (F4)", () => {
  it("tras una lectura el enlace dice conexión viva y última respuesta reciente; tras cerrarse el par, sin conexión (AC-08)", async () => {
    const m = await mundo({ rele: { sinUsoParMs: 300 } });
    expect(await enlaceDe(m.lectora)).toMatchObject({ conexion_viva: false, usado_en: null });
    const id = await validada(m.duena, "Entrada de estado");
    const antes = Date.now();
    expect((await m.lectora.agente("leer", { id, origen: "trabajo" })).status).toBe(200);
    const vivo = await enlaceDe(m.lectora);
    expect(vivo.conexion_viva).toBe(true);
    expect(Date.parse(vivo.usado_en as string)).toBeGreaterThanOrEqual(antes - 1000);
    await esperar(async () => !(await enlaceDe(m.lectora)).conexion_viva);
    expect((await enlaceDe(m.lectora)).usado_en).toBe(vivo.usado_en);
  });
});
