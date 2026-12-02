import { afterEach, describe, expect, it } from "vitest";
import { crearRele } from "../../src/remoto/rele.js";
import { OMISION_INICIAL_MS } from "../../src/remoto/remoto.js";
import { CLAVE_RELE, enlazar, esperar, instalacion, type Instalacion } from "./instalaciones.js";

// Plan 012, F3 (spec 010, AC-08): una búsqueda espera a un enlace que no responde solo hasta su tope y devuelve lo
// local; las lecturas que nombran el origen esperan el plazo completo.

const PLAZO = 2500;
const TOPE = 300;
const CONTEXTO = { repo: null, proyecto: null };
const abiertos: { cerrar(): Promise<void> | void }[] = [];
afterEach(async () => {
  for (const a of abiertos.splice(0).reverse()) await a.cerrar();
});

async function mundo() {
  // Un margen mayor que el plazo: un relé que no avisa la ausencia de la dueña (lo prueba sesion-reutilizada), para
  // medir aquí solo el tope de la búsqueda.
  const rele = await crearRele({ clave: CLAVE_RELE, graciaDuenaMs: 600_000 });
  const duena = await instalacion();
  const lectora = await instalacion({ esperaMs: PLAZO, esperaBusquedaMs: TOPE });
  abiertos.push(rele, duena, lectora);
  await enlazar(duena, lectora, rele);
  await lectora.app.store.crear({ tipo: "leccion", titulo: "Nota local", contenido: "nota sobre la laptop", ambito: "global", ambitoRef: null }, { actor: "agente", confirmado: true });
  await duena.persona("remoto_interruptor", { encendido: false });
  // Que el relé procese la salida de la dueña: si no, la lectora se empareja con un extremo que se está cerrando.
  const buzon = (duena.app.remoto.datos.dispositivos()[0] as { buzon: string }).buzon;
  await esperar(() => rele.extremos(buzon) === 0);
  return { duena, lectora };
}

async function buscar(lectora: Instalacion) {
  const inicio = Date.now();
  const { datos } = await lectora.agente("buscar", { consulta: "laptop", contexto: CONTEXTO });
  return { ms: Date.now() - inicio, enlace: datos.enlaces[0], resultados: datos.resultados as { titulo: string }[] };
}

describe("tope de espera de la búsqueda en enlaces", () => {
  it("escenario «laptop apagada»: devuelve lo local en el tope, nombra el enlace sin respuesta y después lo omite", async () => {
    const { lectora } = await mundo();
    const primera = await buscar(lectora);
    expect(primera.ms).toBeLessThan(PLAZO - 1000);
    expect(primera.resultados.map((r) => r.titulo)).toContain("Nota local");
    expect(primera.enlace).toEqual({ origen: "trabajo", estado: "sin_respuesta", motivo: "no respondió en 0,3 s; la búsqueda siguió sin esperarlo" });

    const segunda = await buscar(lectora);
    expect(segunda.enlace.estado).toBe("omitido");
    expect(segunda.ms).toBeLessThan(TOPE);

    // Cuando el pedido de fondo vence, el fallo no se cuenta dos veces: la omisión sigue en el plazo inicial.
    await new Promise((ok) => setTimeout(ok, PLAZO + 200));
    const tercera = await buscar(lectora);
    expect(tercera.enlace.estado).toBe("omitido");
    expect(Date.parse(tercera.enlace.reintento_en) - lectora.app.store.ahora().getTime()).toBeLessThanOrEqual(OMISION_INICIAL_MS);
  });

  it("una lectura que nombra el origen espera el plazo completo", async () => {
    const { lectora } = await mundo();
    const inicio = Date.now();
    const r = await lectora.agente("listar", { origen: "trabajo", contexto: CONTEXTO });
    expect(Date.now() - inicio).toBeGreaterThanOrEqual(PLAZO - 100);
    expect(JSON.stringify(r.datos)).toMatch(new RegExp(`plazo de ${PLAZO} ms vencido`));
  });

});
