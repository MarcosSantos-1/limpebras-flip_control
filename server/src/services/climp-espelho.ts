import { pool } from "../db.js";
import { normalizarSetor } from "../constants/ipt.js";
import { agruparDespachosDdmx, type DdmxDespacho, type DdmxLinha } from "./ddmx-diario.js";

/**
 * Espelho CLIMP dentro das planilhas DDMX (light e varrição).
 * A DDMX passou a espelhar o rastreador da CLIMP: na coluna Rota, as linhas
 * CLIMP terminam em "-AAAA" (ex.: CV10500GO0005-2026); as demais são DDMX.
 * A CLIMP enxerga os dois rastreadores e considera o MAIOR percentual
 * do dia como o percentual real do despacho.
 */

const SUFIXO_ESPELHO = /-\d{4}\s*$/;

export function isRotaEspelhoClimp(rota: unknown): boolean {
  return SUFIXO_ESPELHO.test(String(rota ?? "").trim());
}

/** Linha de planilha DDMX é do espelho CLIMP? (olha a coluna Rota). */
export function isLinhaEspelhoClimp(raw: Record<string, unknown>): boolean {
  return isRotaEspelhoClimp(raw.rota ?? raw.plano);
}

/** Plano base (sem o sufixo -AAAA) — chave de pareamento com o DDMX. */
export function planoBaseEspelho(rota: unknown): string {
  return normalizarSetor(String(rota ?? ""));
}

export async function carregarDespachosClimpEspelho(
  inicio: string,
  fim: string,
  planos?: string[],
): Promise<DdmxDespacho[]> {
  if (planos && planos.length === 0) return [];
  const filtroPlano = planos ? "AND plano = ANY($3::text[])" : "";
  const params: unknown[] = planos ? [inicio, fim, planos.map((p) => normalizarSetor(p).toUpperCase())] : [inicio, fim];
  try {
    const r = await pool.query<DdmxLinha>(
      `SELECT setor, data_referencia, raw FROM ipt_climp_espelho
        WHERE (data_referencia IS NULL OR (data_referencia >= $1::date - 1 AND data_referencia <= $2::date + 1))
        ${filtroPlano}`,
      params,
    );
    return agruparDespachosDdmx(r.rows, inicio, fim);
  } catch {
    return [];
  }
}

export type FonteReal = "DDMX" | "CLIMP" | "EMPATE";

export type DespachoPareado = {
  plano: string;
  servico: string;
  subprefeitura: string | null;
  data: string;
  ddmx: number | null;
  climp: number | null;
  /** Maior dos dois rastreadores (regra da CLIMP). */
  real: number | null;
  fonteReal: FonteReal | null;
  temDdmx: boolean;
  temClimp: boolean;
  bateriaDdmx: string | null;
  bateriaClimp: string | null;
  bateriaClimpPercentual: number | null;
  bateriaClimpDesatualizada: boolean | null;
  ultimaComunicacaoClimp: string | null;
};

export function maiorPercentual(a: number | null, b: number | null): { real: number | null; fonte: FonteReal | null } {
  if (a == null && b == null) return { real: null, fonte: null };
  if (b == null) return { real: a, fonte: "DDMX" };
  if (a == null) return { real: b, fonte: "CLIMP" };
  if (a === b) return { real: a, fonte: "EMPATE" };
  return a > b ? { real: a, fonte: "DDMX" } : { real: b, fonte: "CLIMP" };
}

/** Pareia DDMX × CLIMP por plano + dia. */
export function parearDespachos(ddmx: DdmxDespacho[], climp: DdmxDespacho[]): DespachoPareado[] {
  const map = new Map<string, { d?: DdmxDespacho; c?: DdmxDespacho }>();
  for (const d of ddmx) {
    const k = `${d.plano}|${d.data}`;
    map.set(k, { ...(map.get(k) ?? {}), d });
  }
  for (const c of climp) {
    const k = `${c.plano}|${c.data}`;
    map.set(k, { ...(map.get(k) ?? {}), c });
  }
  const out: DespachoPareado[] = [];
  for (const { d, c } of map.values()) {
    const base = (d ?? c)!;
    const { real, fonte } = maiorPercentual(d?.percentual ?? null, c?.percentual ?? null);
    out.push({
      plano: base.plano,
      servico: base.servico,
      subprefeitura: base.subprefeitura,
      data: base.data,
      ddmx: d?.percentual ?? null,
      climp: c?.percentual ?? null,
      real,
      fonteReal: fonte,
      temDdmx: Boolean(d),
      temClimp: Boolean(c),
      bateriaDdmx: d?.bateriaRaw ?? null,
      bateriaClimp: c?.bateriaRaw ?? null,
      bateriaClimpPercentual: c?.bateriaPercentual ?? null,
      bateriaClimpDesatualizada: c ? c.bateriaDesatualizada : null,
      ultimaComunicacaoClimp: c?.ultimaComunicacao ?? null,
    });
  }
  return out.sort((a, b) => a.data.localeCompare(b.data) || a.plano.localeCompare(b.plano));
}

/**
 * Despachos "reais" no formato DDMX (percentual = maior dos dois), para
 * reaproveitar série diária e resumo por serviço. Bateria segue o DDMX
 * quando houver; senão, a do espelho.
 */
export function despachosReais(ddmx: DdmxDespacho[], climp: DdmxDespacho[]): DdmxDespacho[] {
  const porChave = new Map(climp.map((c) => [`${c.plano}|${c.data}`, c]));
  const vistos = new Set<string>();
  const out: DdmxDespacho[] = [];
  for (const d of ddmx) {
    const k = `${d.plano}|${d.data}`;
    vistos.add(k);
    const c = porChave.get(k);
    out.push(c ? { ...d, percentual: maiorPercentual(d.percentual, c.percentual).real } : d);
  }
  for (const c of climp) if (!vistos.has(`${c.plano}|${c.data}`)) out.push(c);
  return out;
}
