import { afterEach, describe, expect, it } from "vitest";
import { cargarConfig } from "../../src/config.js";
import { arrancarServicio } from "../../src/service/app.js";
import { leerToken } from "../../src/service/token.js";
import { EmbedderFalso } from "../helpers/embedders.js";
import { dirTemporal } from "../helpers/temp.js";

// Plan 012, F2 (spec 010, AC-07): el servicio carga el modelo de fondo al arrancar; la primera búsqueda no paga la carga.

const CARGA_MS = 400;

/** Embedder falso cuyo primer uso tarda: la carga del modelo. Cuenta cuántas veces cargó. */
class EmbedderConCarga extends EmbedderFalso {
  cargas = 0;
  cargado = false;
  private carga: Promise<void> | null = null;
  override async embedQuery(texto: string): Promise<Float32Array> {
    await this.cargar();
    return super.embedQuery(texto);
  }
  override async embedPassage(texto: string): Promise<Float32Array> {
    await this.cargar();
    return super.embedPassage(texto);
  }
  private cargar(): Promise<void> {
    this.carga ??= (async () => {
      this.cargas++;
      await new Promise((ok) => setTimeout(ok, CARGA_MS));
      if (this.fallar) {
        this.carga = null;
        throw new Error("modelo no disponible (simulado)");
      }
      this.cargado = true;
    })();
    return this.carga;
  }
}

const abiertos: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of abiertos.splice(0).reverse()) await c();
});

async function arrancar(embedder: EmbedderConCarga) {
  const { dir, limpiar } = dirTemporal("agent-memory-precarga-");
  const config = { ...cargarConfig({ AGENT_MEMORY_HOME: dir }), port: 0 };
  const app = await arrancarServicio(config, { embedder, dirWeb: null });
  abiertos.push(limpiar, () => app.cerrar());
  const token = leerToken(config.tokenPath);
  const buscar = async (consulta: string) => {
    const res = await fetch(`${app.url}/api/buscar`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ consulta, contexto: { repo: null, proyecto: null } }),
    });
    return res.json();
  };
  return { app, buscar };
}

describe("precarga del modelo", () => {
  it("la carga empieza sin una búsqueda, el arranque no la espera y la primera búsqueda no la paga", async () => {
    const embedder = new EmbedderConCarga();
    const { app, buscar } = await arrancar(embedder);
    expect(embedder.cargas).toBe(1);
    expect(embedder.cargado).toBe(false);

    await new Promise((ok) => setTimeout(ok, CARGA_MS + 100));
    expect(embedder.cargado).toBe(true);
    // Una entrada con vector, para que la búsqueda vaya por el modelo.
    await app.store.crear({ tipo: "leccion", titulo: "Algo guardado", contenido: "cualquier cosa guardada", ambito: "global", ambitoRef: null }, { actor: "agente", confirmado: true });
    const inicio = Date.now();
    const r = await buscar("cualquier cosa");
    expect(Date.now() - inicio).toBeLessThan(CARGA_MS);
    expect(r.modo).toBe("hibrido");
    expect(embedder.cargas).toBe(1);
  });

  it("si el modelo no carga, el servicio arranca igual y la búsqueda avisa que va por texto", async () => {
    const embedder = new EmbedderConCarga();
    embedder.fallar = true;
    const { buscar } = await arrancar(embedder);
    const r = await buscar("cualquier cosa");
    expect(r.modo).toBe("texto");
    expect(r.aviso).toMatch(/búsqueda solo por texto/);
  });
});
