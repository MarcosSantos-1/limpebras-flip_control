import * as XLSX from "xlsx";
import type { PoolClient } from "pg";
import { PORTATEIS_CCO_SEED } from "../constants/portateis-cco.js";

/** [nome, turno, sub, serviço] */
export type PortatilCcoEntrada = readonly [string, number, string, string];

const SUBS = new Set(["CV", "JT", "MG", "ST"]);

/**
 * Lê a planilha do CCO ("RELACAO PORTATEIS"): aba PREFEITURA, blocos "N TURNO"
 * com linhas SERVIÇO | SUB | PORTÁTIL (vários portáteis separados por vírgula).
 */
export function parsePortateisCco(buffer: Buffer): PortatilCcoEntrada[] {
  const wb = XLSX.read(buffer, { type: "buffer" });
  const nomeAba = wb.SheetNames.find((n) => n.trim().toUpperCase() === "PREFEITURA") ?? wb.SheetNames[wb.SheetNames.length - 1];
  const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[nomeAba], { header: 1, defval: "" });
  let turno = 0;
  const out: PortatilCcoEntrada[] = [];
  for (const row of rows) {
    const a = String(row[0] ?? "").trim();
    const m = a.match(/^(\d)\s*[°ºo]?\s*TURNO/i);
    if (m) {
      turno = Number(m[1]);
      continue;
    }
    const sub = String(row[1] ?? "").trim().toUpperCase();
    if (!SUBS.has(sub)) continue;
    const nomes = String(row[2] ?? "")
      .split(/[,;\n]/)
      .map((s) => s.trim().toUpperCase())
      .filter((s) => /PORTATEIS-\d/.test(s));
    for (const nome of nomes) out.push([nome, turno, sub, a.replace(/\s+/g, " ")]);
  }
  return out;
}

/**
 * Substitui a lista de acompanhados. Para portátil com um único par sub/serviço,
 * grava o vínculo (origem 'cco'), sem sobrescrever edição manual.
 */
export async function aplicarPortateisCco(client: PoolClient, entradas: ReadonlyArray<PortatilCcoEntrada>) {
  const porNome = new Map<string, PortatilCcoEntrada[]>();
  for (const e of entradas) porNome.set(e[0], [...(porNome.get(e[0]) ?? []), e]);

  await client.query("DELETE FROM portatil_acompanhados");
  let vinculos = 0;
  for (const [nome, es] of porNome) {
    const subs = [...new Set(es.map((e) => e[2]))];
    const servicos = [...new Set(es.map((e) => e[3]))];
    const turnos = [...new Set(es.map((e) => e[1]))].filter(Boolean).sort();
    await client.query(
      `INSERT INTO portatil_acompanhados (nome, turnos, subprefeituras, servicos, updated_at)
       VALUES ($1, $2, $3, $4, NOW())`,
      [nome, turnos.join(","), subs.join(","), servicos.join(" | ")],
    );
    if (subs.length === 1 && servicos.length === 1) {
      const r = await client.query(
        `INSERT INTO portatil_vinculos (nome, subprefeitura, servico, origem, updated_at)
         VALUES ($1, $2, $3, 'cco', NOW())
         ON CONFLICT (nome) DO UPDATE SET
           subprefeitura = EXCLUDED.subprefeitura, servico = EXCLUDED.servico, origem = 'cco', updated_at = NOW()
         WHERE portatil_vinculos.origem <> 'manual'`,
        [nome, subs[0], servicos[0]],
      );
      vinculos += r.rowCount ?? 0;
    }
  }
  return { acompanhados: porNome.size, vinculos };
}

/** Semeia a lista na primeira subida (tabela vazia). */
export async function semearPortateisCco(client: PoolClient) {
  const r = await client.query("SELECT COUNT(*)::int AS n FROM portatil_acompanhados");
  if ((r.rows[0]?.n ?? 0) > 0) return;
  await aplicarPortateisCco(client, PORTATEIS_CCO_SEED);
}
