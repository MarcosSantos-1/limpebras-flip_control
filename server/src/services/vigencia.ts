import type { Pool, PoolClient } from "pg";
import { pool } from "../db.js";
import { isFrequencyDate, parseDateKeyLocal, toDateKey } from "../constants/ipt.js";

/**
 * Vigência dos dias de execução dos setores fixos (tabela `cronograma_vigencias`).
 *
 * A partir de `inicio`, os dias da vigência valem no lugar do cronograma anual e do código de
 * frequência embutido na nomenclatura do setor. Antes de `inicio` nada muda, para não reescrever
 * o histórico (despachos, contestações, datas de report).
 */
export interface Vigencia {
  inicio: string; // YYYY-MM-DD
  diasSemana: string[]; // vazio = setor sem programação
}

export type VigenciasPorSetor = Map<string, Vigencia[]>;

const TOKENS = ["dom", "seg", "ter", "qua", "qui", "sex", "sab"] as const;
const ORDEM_SEMANA = ["seg", "ter", "qua", "qui", "sex", "sab", "dom"];
const ROTULO: Record<string, string> = {
  seg: "Seg", ter: "Ter", qua: "Qua", qui: "Qui", sex: "Sex", sab: "Sáb", dom: "Dom",
};

/** Dias vigentes na data, ou null quando nenhuma vigência alcança a data. */
export function diasVigentes(lista: Vigencia[] | undefined, dateKey: string): string[] | null {
  let atual: Vigencia | null = null;
  for (const v of lista ?? []) {
    if (v.inicio <= dateKey && (!atual || v.inicio > atual.inicio)) atual = v;
  }
  return atual ? atual.diasSemana : null;
}

/** true/false pela vigência; null quando a data é anterior a qualquer vigência. */
export function esperadoPorVigencia(lista: Vigencia[] | undefined, dateKey: string): boolean | null {
  const dias = diasVigentes(lista, dateKey);
  return dias ? dias.includes(TOKENS[parseDateKeyLocal(dateKey).getDay()]) : null;
}

export function rotuloDias(dias: string[]): string {
  if (dias.length === 0) return "Sem programação";
  return ORDEM_SEMANA.filter((d) => dias.includes(d)).map((d) => ROTULO[d]).join(" / ");
}

const NOME: Record<string, string> = {
  seg: "Segunda", ter: "Terça", qua: "Quarta", qui: "Quinta", sex: "Sexta", sab: "Sábado", dom: "Domingo",
};

/** Mesmo formato da planilha de módulos: "Terça a Sábado", "Quarta/Sexta". */
export function rotuloDiasModulo(dias: string[]): string {
  const i = ORDEM_SEMANA.flatMap((d, idx) => (dias.includes(d) ? [idx] : []));
  if (i.length === 0) return "Sem programação";
  const seguidos = i.length >= 3 && i[i.length - 1] - i[0] === i.length - 1;
  if (seguidos) return `${NOME[ORDEM_SEMANA[i[0]]]} a ${NOME[ORDEM_SEMANA[i[i.length - 1]]]}`;
  return i.map((idx) => NOME[ORDEM_SEMANA[idx]]).join("/");
}

/**
 * Leva as vigências já iniciadas para o cadastro de módulos (`setores_modulos`), que guarda
 * o próprio código de setor e o texto de dias. Chamar também após reimportar a planilha de
 * módulos, que pode trazer os dias antigos.
 */
export async function aplicarVigenciasNosModulos(db: PoolClient, hoje: string): Promise<void> {
  await db.query(
    `UPDATE setores_modulos sm SET setor = n.setor, updated_at = NOW()
       FROM cronograma_setores n
      WHERE n.setor_anterior = sm.setor
        AND EXISTS (SELECT 1 FROM cronograma_vigencias v WHERE v.setor = n.setor AND v.inicio <= $1::date)`,
    [hoje],
  );
  const linhas = [...(await carregarVigencias(db))].flatMap(([setor, lista]) => {
    const dias = diasVigentes(lista, hoje);
    return dias ? [{ setor, texto: rotuloDiasModulo(dias) }] : [];
  });
  await db.query(
    `UPDATE setores_modulos sm SET dias_execucao = x.texto, updated_at = NOW()
       FROM jsonb_to_recordset($1::jsonb) AS x(setor text, texto text)
      WHERE sm.setor = x.setor AND sm.dias_execucao IS DISTINCT FROM x.texto`,
    [JSON.stringify(linhas)],
  );
}

/** Datas esperadas em [inicio, fim]: vigência quando houver, senão o código de frequência. */
export function datasEsperadasSetor(
  lista: Vigencia[] | undefined,
  frequencia: string,
  inicio: string,
  fim: string,
): string[] {
  const datas: string[] = [];
  const atual = parseDateKeyLocal(inicio);
  const ultimo = parseDateKeyLocal(fim);
  while (atual <= ultimo) {
    const key = toDateKey(atual);
    if (key && (esperadoPorVigencia(lista, key) ?? isFrequencyDate(frequencia, key))) datas.push(key);
    atual.setDate(atual.getDate() + 1);
  }
  return datas;
}

export async function carregarVigencias(db: Pool | PoolClient = pool): Promise<VigenciasPorSetor> {
  const res = await db.query<{ setor: string; inicio: string; dias_semana: string[] }>(
    `SELECT setor, to_char(inicio, 'YYYY-MM-DD') AS inicio, dias_semana
     FROM cronograma_vigencias
     ORDER BY setor, inicio`,
  );
  const map: VigenciasPorSetor = new Map();
  for (const r of res.rows) {
    const lista = map.get(r.setor) ?? [];
    lista.push({ inicio: r.inicio, diasSemana: r.dias_semana ?? [] });
    map.set(r.setor, lista);
  }
  return map;
}
