import * as XLSX from "xlsx";
import { normalizarSetor, parseSetor, toDateKey } from "../constants/ipt.js";

/**
 * Parser da planilha "Cronograma Operação": um único arquivo com uma aba por serviço.
 *  - Abas de dias fixos: coluna SETOR (ou PLANO) + colunas SEG..DOM marcadas com "X".
 *    "DATA INÍCIO", quando existir, define o início da vigência.
 *  - Abas de datas (GO): coluna SETOR + colunas DATA 1..N.
 */
export interface OperacaoFixo {
  setor: string;
  diasSemana: string[];
}

export interface OperacaoEscalonado {
  setor: string;
  datas: string[];
}

export interface ParseOperacaoResult {
  vigenciaInicio: string | null;
  fixos: OperacaoFixo[];
  escalonados: OperacaoEscalonado[];
  avisos: string[];
}

const DIAS = ["seg", "ter", "qua", "qui", "sex", "sab", "dom"];

function norm(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Serial do Excel (independe de fuso) ou texto dd/mm/aaaa. */
function lerData(value: unknown): string | null {
  if (typeof value === "number") {
    // Serial do Excel = dias desde 1899-12-30. Horas soltas (< 1) não são datas.
    if (value < 1) return null;
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86_400_000).toISOString().slice(0, 10);
  }
  const br = String(value ?? "").trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return br ? toDateKey(new Date(Number(br[3]), Number(br[2]) - 1, Number(br[1]))) : null;
}

function lerAbas(buffer: Buffer): Array<{ nome: string; header: string[]; rows: unknown[][] }> {
  const wb = XLSX.read(buffer, { type: "buffer" });
  return wb.SheetNames.map((nome) => {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[nome], {
      header: 1,
      raw: true,
      defval: "",
      blankrows: false,
    });
    return { nome, header: (rows[0] ?? []).map(norm), rows: rows.slice(1) };
  });
}

const temColunasDeDia = (header: string[]) => DIAS.every((d) => header.includes(d));

export function isPlanilhaOperacao(buffer: Buffer): boolean {
  return lerAbas(buffer).some((a) => temColunasDeDia(a.header));
}

export function parseCronogramaOperacao(buffer: Buffer): ParseOperacaoResult {
  const fixos = new Map<string, string[]>();
  const escalonados = new Map<string, string[]>();
  const inicios = new Set<string>();
  const avisos: string[] = [];

  for (const aba of lerAbas(buffer)) {
    const colSetor = aba.header.findIndex((h) => h === "setor" || h === "plano");
    const colDatas = aba.header.flatMap((h, i) => (/^data \d+$/.test(h) ? [i] : []));
    const fixa = temColunasDeDia(aba.header);
    if (colSetor < 0 || (!fixa && colDatas.length === 0)) {
      avisos.push(`Aba "${aba.nome}" ignorada: sem coluna SETOR/PLANO ou sem colunas de dias/datas.`);
      continue;
    }
    const colInicio = aba.header.indexOf("data inicio");
    const colFreq = aba.header.findIndex((h) => h.startsWith("frequencia"));

    for (const row of aba.rows) {
      const bruto = String(row[colSetor] ?? "").trim();
      if (!bruto) continue;
      const setor = normalizarSetor(bruto).toUpperCase();
      if (!parseSetor(setor)) {
        avisos.push(`Aba "${aba.nome}": setor fora do padrão ignorado (${bruto}).`);
        continue;
      }

      if (!fixa) {
        const datas = colDatas.map((i) => lerData(row[i])).filter((d): d is string => !!d);
        const anteriores = escalonados.get(setor) ?? [];
        escalonados.set(setor, Array.from(new Set([...anteriores, ...datas])).sort());
        continue;
      }

      const dias = DIAS.filter((d) => String(row[aba.header.indexOf(d)] ?? "").trim() !== "");
      const texto = norm(colFreq >= 0 ? row[colFreq] : "");
      // "NÃO TEM PROGRAMAÇÃO (ERA SÁBADO)" cita o dia antigo: não é divergência.
      const diasTexto = texto.startsWith("nao tem") ? [] : DIAS.filter((d) => new RegExp(`\\b${d}`).test(texto));
      if (diasTexto.length > 0 && diasTexto.join() !== dias.join()) {
        avisos.push(
          `${setor}: coluna FREQUÊNCIA (${diasTexto.join("/")}) diverge das marcações X (${dias.join("/")}). Usei o X.`,
        );
      }
      const anterior = fixos.get(setor);
      if (anterior) {
        avisos.push(
          anterior.join() === dias.join()
            ? `${setor}: linha repetida (mesmos dias).`
            : `${setor}: linha repetida com dias diferentes. Usei a última.`,
        );
      }
      fixos.set(setor, dias);

      const inicio = colInicio >= 0 ? lerData(row[colInicio]) : null;
      if (inicio) inicios.add(inicio);
    }
  }

  const ordenados = Array.from(inicios).sort();
  if (ordenados.length > 1) {
    avisos.push(`Há mais de uma DATA INÍCIO (${ordenados.join(", ")}). Usei a mais antiga.`);
  }

  return {
    vigenciaInicio: ordenados[0] ?? null,
    fixos: Array.from(fixos, ([setor, diasSemana]) => ({ setor, diasSemana })),
    escalonados: Array.from(escalonados, ([setor, datas]) => ({ setor, datas })),
    avisos,
  };
}
