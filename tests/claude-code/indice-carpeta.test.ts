import { afterEach, describe, expect, it, vi } from "vitest";
import { lineaVisible } from "../../src/claude-code/hook.js";
import { consultaIndice } from "../../src/context.js";
import { CUPO_POR_CARPETA, armarIndice, type Indice } from "../../src/indice/indice.js";
import { Buscador } from "../../src/search/search.js";
import { arrancarServicio, type App } from "../../src/service/app.js";
import { cargarConfig } from "../../src/config.js";
import { leerToken } from "../../src/service/token.js";
import { EmbedderFalso } from "../helpers/embedders.js";
import { PROYECTO, REPO, dirTemporal, storeTemporal } from "../helpers/temp.js";

// Plan 012, F1 (spec 010): el índice de inicio pone primero lo relevante a la carpeta y, si la búsqueda no llega,
// sale por fecha como antes.

const CONTEXTO = { repo: REPO, proyecto: PROYECTO };

/** Las secciones del índice por título, cada una con sus líneas de entrada. */
function secciones(texto: string): Record<string, string[]> {
  const r: Record<string, string[]> = {};
  let actual = "";
  for (const linea of texto.split("\n")) {
    if (linea.startsWith("## ")) actual = linea.replace(/ — .*$/, "").replace(/ \(.*$/, "");
    else if (linea.startsWith("- #") && actual) (r[actual] ??= []).push(linea);
  }
  return r;
}

describe("armado con relevantes a la carpeta (AC-01, AC-10)", () => {
  let t: ReturnType<typeof storeTemporal>;
  afterEach(() => t.cerrar());

  async function crear(tipo: string, titulo: string, ambito: string, ambitoRef: string | null, confirmado = true): Promise<number> {
    const r = await t.store.crear(
      { tipo: tipo as never, titulo, contenido: `${titulo}.`, ambito: ambito as never, ambitoRef, reemplazaA: null, relacionadas: [] },
      { actor: "agente", confirmado },
    );
    t.avanzar(60_000);
    return r.entrada.id;
  }

  it("la sección Global empieza por las relevantes (hasta el cupo), sigue por fecha sin repetir y filtra los estados globales ajenos", async () => {
    t = storeTemporal({ embedder: null });
    const viejas: number[] = [];
    for (let i = 0; i < 12; i++) viejas.push(await crear("leccion", `Lección vieja relevante ${i}`, "global", null));
    const estadoPropio = await crear("proyecto", "Estado del proyecto actual", "proyecto", PROYECTO, false);
    const estadoGlobalRelevante = await crear("proyecto", "Estado global de esta carpeta", "global", null, false);
    const estadoGlobalAjeno = await crear("proyecto", "Estado global de otra app", "global", null, false);
    for (let i = 0; i < 60; i++) await crear("leccion", `Lección reciente sin relación número ${i} con título largo`, "global", null);
    const entradas = t.store.listar({ contexto: CONTEXTO }, 1000);

    // Orden de relevancia: la vieja 11 primero, el estado relevante en medio, y dos de más para probar el cupo.
    const relevantes = [viejas[11]!, estadoGlobalRelevante, ...viejas.slice(0, 10)];
    const conCarpeta = armarIndice(entradas, 1500, relevantes);
    const s = secciones(conCarpeta.texto);
    const global = s["## Global"] ?? [];
    const enCupo = relevantes.slice(0, CUPO_POR_CARPETA).filter((id) => id !== estadoGlobalRelevante);
    expect(global.slice(0, enCupo.length).map((l) => Number(/#(\d+)/.exec(l)?.[1]))).toEqual(enCupo);
    // Las que quedaron fuera del cupo siguen el orden por fecha, sin repetirse.
    const ids = global.map((l) => Number(/#(\d+)/.exec(l)?.[1]));
    expect(new Set(ids).size).toBe(ids.length);
    expect(global.slice(enCupo.length).every((l) => l.includes("reciente"))).toBe(true);

    const estado = (s["## Estado de trabajo"] ?? []).join("\n");
    expect(estado).toContain(`#${estadoPropio} `);
    expect(estado).toContain(`#${estadoGlobalRelevante} `);
    expect(estado).not.toContain(`#${estadoGlobalAjeno} `);

    // El estado ajeno cuenta como fuera; por la carpeta entraron las relevantes visibles (8 lecciones + el estado).
    const porFecha = armarIndice(entradas, 1500);
    expect(conCarpeta.incluidas + conCarpeta.fuera).toBe(porFecha.incluidas + porFecha.fuera);
    expect(conCarpeta.porCarpeta).toBe(enCupo.length + 1);
    expect(porFecha.porCarpeta).toBeNull();
    expect(secciones(porFecha.texto)["## Global"]?.some((l) => l.includes("vieja"))).toBe(false);
  });

  it("sin relevantes el índice es el mismo de siempre (AC-03)", async () => {
    t = storeTemporal({ embedder: null });
    for (let i = 0; i < 5; i++) await crear("leccion", `Lección ${i}`, "global", null);
    await crear("proyecto", "Estado global cualquiera", "global", null, false);
    const entradas = t.store.listar({ contexto: CONTEXTO }, 1000);
    const { porCarpeta, ...sinCarpeta } = armarIndice(entradas, 1500, null);
    expect(porCarpeta).toBeNull();
    expect(sinCarpeta.texto).toContain("Estado global cualquiera");
    expect(armarIndice(entradas, 1500)).toEqual({ ...sinCarpeta, porCarpeta: null });
  });
});

describe("consulta del hook (AC-02, AC-03)", () => {
  it("usa el nombre del proyecto; sin proyecto, el de la carpeta; sin proyecto ni repo, ninguna", () => {
    expect(consultaIndice({ repo: REPO, proyecto: "proyecto:family-rag" }, "/x/family-rag/src")).toBe("family-rag");
    expect(consultaIndice({ repo: REPO, proyecto: null }, "/x/hope-app")).toBe("hope-app");
    expect(consultaIndice({ repo: null, proyecto: null }, "/x/cualquiera")).toBeNull();
  });
});

describe("línea visible (AC-11)", () => {
  const base: Indice = { texto: "", tokens: 0, incluidas: 49, fuera: 79, tope: 1500, porCarpeta: null };
  it("dice cuántas entraron por la carpeta y no la menciona cuando el índice salió por fecha", () => {
    expect(lineaVisible({ ...base, porCarpeta: 8 }, false)).toBe("agent-memory · índice cargado: 49 entradas (8 por esta carpeta; 79 fuera, con memory_search)");
    expect(lineaVisible(base, false)).toBe("agent-memory · índice cargado: 49 entradas (79 fuera, con memory_search)");
    expect(lineaVisible({ ...base, porCarpeta: 0 }, false)).not.toContain("carpeta");
    expect(lineaVisible({ ...base, fuera: 0, porCarpeta: 3 }, false)).toBe("agent-memory · índice cargado: 49 entradas (3 por esta carpeta)");
  });
});

/** Embedder falso que tarda en responder: un modelo que todavía carga. */
class EmbedderLento extends EmbedderFalso {
  constructor(private readonly demoraMs: number) {
    super();
  }
  override async embedQuery(texto: string): Promise<Float32Array> {
    await new Promise((ok) => setTimeout(ok, this.demoraMs));
    return super.embedQuery(texto);
  }
}

describe("operación indice con consulta (AC-01, AC-04, AC-05, AC-06)", () => {
  const abiertos: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const c of abiertos.splice(0).reverse()) await c();
  });

  async function servicio(embedder: EmbedderFalso): Promise<{ app: App; api: (op: string, cuerpo: object) => Promise<any> }> {
    const { dir, limpiar } = dirTemporal("agent-memory-indice-");
    const config = { ...cargarConfig({ AGENT_MEMORY_HOME: dir }), port: 0 };
    const app = await arrancarServicio(config, { embedder, dirWeb: null });
    abiertos.push(limpiar, () => app.cerrar());
    const token = leerToken(config.tokenPath);
    const api = async (op: string, cuerpo: object) => {
      const res = await fetch(`${app.url}/api/${op}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(cuerpo) });
      expect(res.status).toBe(200);
      return res.json();
    };
    return { app, api };
  }

  async function poblar(app: App): Promise<number[]> {
    const crear = async (titulo: string, contenido: string) =>
      (await app.store.crear({ tipo: "leccion", titulo, contenido, ambito: "global", ambitoRef: null }, { actor: "agente", confirmado: true })).entrada.id;
    const relevantes = [await crear("Trampas de la huerta con riego", "Notas de la huerta."), await crear("Calendario de siembra de la huerta", "La huerta en otoño.")];
    for (let i = 0; i < 60; i++) await crear(`Lección reciente sin relación número ${i} con título largo`, "Nada que ver.");
    return relevantes;
  }

  it("con consulta trae primero las globales relevantes, sin pedir nada al remoto ni tocar contadores", async () => {
    const { app, api } = await servicio(new EmbedderFalso());
    const relevantes = await poblar(app);
    const remoto = vi.spyOn(app.remoto, "buscarEnEnlaces");
    const antes = relevantes.map((id) => app.store.obtener(id));

    const indice = (await api("indice", { contexto: { repo: null, proyecto: "proyecto:huerta" }, consulta: "huerta" })) as Indice;
    const global = secciones(indice.texto)["## Global"] ?? [];
    expect(global.slice(0, 2).map((l) => Number(/#(\d+)/.exec(l)?.[1])).sort()).toEqual([...relevantes].sort());
    expect(indice.porCarpeta).toBe(2);
    expect(remoto).not.toHaveBeenCalled();
    const despues = relevantes.map((id) => app.store.obtener(id));
    for (const [i, e] of despues.entries()) {
      expect([e.mostradaVeces, e.leidaVeces, e.usos, e.mostradaEn, e.leidaEn]).toEqual([antes[i]!.mostradaVeces, antes[i]!.leidaVeces, antes[i]!.usos, antes[i]!.mostradaEn, antes[i]!.leidaEn]);
    }

    // Sin consulta (un hook anterior), por fecha como siempre.
    const viejo = (await api("indice", { contexto: { repo: null, proyecto: "proyecto:huerta" } })) as Indice;
    expect(viejo.porCarpeta).toBeNull();
    expect(viejo.texto).not.toContain("huerta");
  });

  it("escenario «servicio recién arrancado»: si la búsqueda no llega a tiempo, sale por fecha y responde igual", async () => {
    const { app, api } = await servicio(new EmbedderLento(3000));
    await poblar(app);
    const inicio = Date.now();
    const indice = (await api("indice", { contexto: { repo: null, proyecto: "proyecto:huerta" }, consulta: "huerta" })) as Indice;
    expect(Date.now() - inicio).toBeLessThan(2000);
    expect(indice.porCarpeta).toBeNull();
    expect(indice.texto).not.toContain("huerta");
  });

  it("si la búsqueda falla, sale por fecha", async () => {
    const { app, api } = await servicio(new EmbedderFalso());
    await poblar(app);
    vi.spyOn(Buscador.prototype, "buscar").mockRejectedValue(new Error("falla simulada"));
    const indice = (await api("indice", { contexto: { repo: null, proyecto: "proyecto:huerta" }, consulta: "huerta" })) as Indice;
    expect(indice.porCarpeta).toBeNull();
    expect(indice.incluidas).toBeGreaterThan(0);
  });
});
