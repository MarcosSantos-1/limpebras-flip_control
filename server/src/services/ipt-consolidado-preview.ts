import type { PoolClient } from "pg";
import {
  normalizarSetor,
  compareSetores,
  parseSetor,
  getSubFromPlano,
  resolveTipoServicoExibicao,
  getFrequenciaDescricao,
  isFrequencyDate,
  findNextExpectedByFrequency,
  parseDateKeyLocal,
  registerVpCanonicalFromSelimp,
  resolveVpCanonicalFromDdmx,
} from "../constants/ipt.js";
import { calcularCenariosIPT } from "./ipt-pf-algoritmo.js";
import { getCronogramaDatas } from "./cronograma.js";
import { carregarVigencias, datasEsperadasSetor, diasVigentes, esperadoPorVigencia, rotuloDias } from "./vigencia.js";
import {
  parseDdmxBateriaFromRaw,
  summarizeDdmxBateriaDia,
  isVarricaoPlano,
  type DdmxBateriaDispatchItem,
} from "./parseDdmxBateria.js";
import {
  adicionarFallbackOperacional,
  criarAcumuladorExecucao,
  escolherPercentualOperacional,
  chaveDataDdmx,
  extrairIntervaloDdmx,
  extrairPercentualDdmx,
  fonteAgregada,
  isServicoBolha,
  percentualDoDia,
  type AcumuladorExecucao,
  type LinhaExecucaoDia,
} from "./ddmx-operacional.js";
import { classificarExecucaoDia, contestadoNoDia } from "./classificar-execucao-dia.js";

const normalizeText = (value: string): string =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

const normalizeModuleCode = (value: string): string =>
  String(value ?? "")
    .trim()
    .replace(/\s+/g, "")
    .toUpperCase();

function percentualConsolidado(raw: Record<string, unknown>): number | null {
  for (const candidate of [raw.percentual_selimp, raw.percentual_limpebras]) {
    if (candidate == null || candidate === "") continue;
    const n = Number(candidate);
    if (!Number.isFinite(n)) continue;
    if (n >= 0 && n <= 1) return Number((n * 100).toFixed(2));
    return Number(Math.min(100, Math.max(0, n)).toFixed(2));
  }
  return null;
}

function menorPercentual(valores: Array<number | null | undefined>): number | null {
  const numeros = valores.filter((valor): valor is number => typeof valor === "number" && Number.isFinite(valor));
  return numeros.length > 0 ? Math.min(...numeros) : null;
}

function toDateKey(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const y = value.getUTCFullYear();
    const m = String(value.getUTCMonth() + 1).padStart(2, "0");
    const d = String(value.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    const y = parsed.getUTCFullYear();
    const m = String(parsed.getUTCMonth() + 1).padStart(2, "0");
    const d = String(parsed.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return null;
}

function isFullMonthPeriod(inicio: string | null, fim: string | null): { ano: number; mes: number } | null {
  if (!inicio || !fim) return null;
  const match = inicio.match(/^(\d{4})-(\d{2})-01$/);
  if (!match) return null;
  const ano = Number(match[1]);
  const mes = Number(match[2]);
  const ultimoDia = new Date(ano, mes, 0).getDate();
  const fimEsperado = `${ano}-${String(mes).padStart(2, "0")}-${String(ultimoDia).padStart(2, "0")}`;
  return fim === fimEsperado ? { ano, mes } : null;
}

async function getIptOficialMensal(client: PoolClient, inicio: string | null, fim: string | null): Promise<number | null> {
  const periodo = isFullMonthPeriod(inicio, fim);
  if (!periodo) return null;
  const res = await client.query(`SELECT percentual FROM ipt_oficial_mensal WHERE ano = $1 AND mes = $2`, [
    periodo.ano,
    periodo.mes,
  ]);
  const percentual = Number(res.rows[0]?.percentual);
  return Number.isFinite(percentual) ? percentual : null;
}

function dateKeyAddDays(dateKey: string, deltaDays: number): string {
  const d = parseDateKeyLocal(dateKey);
  d.setDate(d.getDate() + deltaDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Mesma lógica visual da prévia de ipt_cronograma: ~5 datas (passado recente + próximas). */
function buildCronogramaPreviewFromSorted(sortedUnique: string[], todayKey: string): string[] {
  const sorted = [...sortedUnique].sort();
  const pastOrToday = sorted.filter((d) => d <= todayKey);
  const future = sorted.filter((d) => d > todayKey);
  const recentIdx = pastOrToday.length > 0 ? pastOrToday.length - 1 : -1;
  const previousIdx = recentIdx > 0 ? recentIdx - 1 : -1;
  const preview: string[] = [];
  if (previousIdx >= 0) preview.push(pastOrToday[previousIdx]);
  if (recentIdx >= 0) preview.push(pastOrToday[recentIdx]);
  for (let i = 0; i < 3 && i < future.length; i++) {
    preview.push(future[i]);
  }
  if (preview.length < 5 && recentIdx < 0 && future.length > 3) {
    preview.push(future[3]);
  }
  return preview;
}

type Escopo = "dia_anterior" | "periodo" | "todos";

function maiorEntreRastreadores(climp: number | null, ddmx: number | null): { percentual: number | null; fonte: "selimp" | "ddmx" | null } {
  if (climp == null && ddmx == null) return { percentual: null, fonte: null };
  if (ddmx == null || (climp != null && climp >= ddmx)) return { percentual: climp, fonte: "selimp" };
  return { percentual: ddmx, fonte: "ddmx" };
}

export async function buildIptPreviewFromConsolidado(
  client: PoolClient,
  params: {
    escopo: Escopo;
    scopeStart: string | null;
    scopeEnd: string | null;
    subFilter?: string;
    yesterdayKey: string;
  }
): Promise<Record<string, unknown>> {
  const { escopo, scopeStart, scopeEnd, subFilter, yesterdayKey } = params;

  // --- Report SELIMP (ipt_report_linhas) ---
  let reportDateFilter = "";
  const rparams: unknown[] = [];
  if (escopo === "dia_anterior" && scopeStart) {
    rparams.push(scopeStart);
    reportDateFilter = ` AND data_estimada = $${rparams.length}::date`;
  } else if (escopo === "periodo" && scopeStart && scopeEnd) {
    rparams.push(scopeStart, scopeEnd);
    reportDateFilter = ` AND data_estimada >= $1::date AND data_estimada <= $2::date`;
  }
  const reportQuery = `SELECT plano, data_estimada, percentual_execucao, status, tipo_servico, frequencia, metodo_estimativa
     FROM ipt_report_linhas
     WHERE data_estimada IS NOT NULL
       AND LOWER(COALESCE(status, '')) LIKE '%encerrad%'
       ${reportDateFilter}
     ORDER BY plano, data_estimada`;
  const plannedReportQuery = `SELECT plano, data_estimada, status, tipo_servico, subprefeitura
     FROM ipt_report_linhas
     WHERE data_estimada IS NOT NULL
       AND LOWER(COALESCE(status, '')) NOT LIKE '%cancel%'
       ${reportDateFilter}
     ORDER BY plano, data_estimada`;

  // --- DDMX (novas tabelas dedicadas + fallback ipt_imports legado) ---
  const ddmxFileTypes = ["ipt_historico_os", "ipt_historico_os_varricao", "ipt_historico_os_compactadores"];
  let ddmxDateFilter = "";
  const dparams: unknown[] = [ddmxFileTypes];
  if (escopo === "dia_anterior" && scopeStart) {
    dparams.push(scopeStart);
    ddmxDateFilter = ` AND (data_referencia IS NULL OR data_referencia = $${dparams.length}::date)`;
  } else if (escopo === "periodo" && scopeStart && scopeEnd) {
    dparams.push(scopeStart, scopeEnd);
    ddmxDateFilter = ` AND (data_referencia IS NULL OR (data_referencia >= $2::date AND data_referencia <= $3::date))`;
  }
  const ddmxLegacyQuery = `SELECT setor, data_referencia, raw, servico
     FROM ipt_imports
     WHERE file_type = ANY($1) ${ddmxDateFilter}
     ORDER BY setor, data_referencia`;

  let ddmxNewDateFilter = "";
  const newDateParams: unknown[] = [];
  if (escopo === "dia_anterior" && scopeStart) {
    newDateParams.push(scopeStart);
    ddmxNewDateFilter = ` AND (data_referencia IS NULL OR data_referencia = $1::date)`;
  } else if (escopo === "periodo" && scopeStart && scopeEnd) {
    newDateParams.push(scopeStart, scopeEnd);
    ddmxNewDateFilter = ` AND (data_referencia IS NULL OR (data_referencia >= $1::date AND data_referencia <= $2::date))`;
  }
  const ddmxVarricaoQuery = `SELECT setor, data_referencia, raw, servico
     FROM ipt_ddmx_varricao
     WHERE TRUE ${ddmxNewDateFilter}
     ORDER BY setor, data_referencia`;
  const ddmxVeiculosQuery = `SELECT setor, data_referencia, raw, servico
     FROM ipt_ddmx_veiculos
     WHERE TRUE ${ddmxNewDateFilter}
     ORDER BY setor, data_referencia`;

  const climpEspelhoQuery = `SELECT plano AS setor, data_referencia, raw, servico
     FROM ipt_climp_espelho
     WHERE TRUE ${ddmxNewDateFilter}`;

  const modulosSetoresQuery = `SELECT
      sm.setor,
      TRIM(sm.selimp_codigo) AS selimp_codigo,
      TRIM(sm.ddmx_codigo) AS ddmx_codigo,
      m.modulo_selimp,
      m.nome,
      m.comunicacao,
      m.ultima_comunicacao,
      m.bateria_raw,
      m.bateria_percentual::float8 AS bateria_percentual,
      m.status_bateria,
      m.dias_on,
      m.dias_off,
      m.produtividade_bateria::float8 AS produtividade_bateria,
      COALESCE(m.status_sinal_manual, m.status_sinal_calculado) AS status_sinal
    FROM setores_modulos sm
    LEFT JOIN modulo_selimp m
      ON TRIM(m.modulo_selimp) = TRIM(sm.selimp_codigo)
    WHERE sm.selimp_codigo IS NOT NULL
      AND TRIM(sm.selimp_codigo) <> ''
    ORDER BY sm.setor, sm.selimp_codigo`;

  let bateriaHistoricoDateFilter = "";
  const bateriaHistoricoParams: unknown[] = [];
  if (escopo === "dia_anterior" && scopeStart) {
    bateriaHistoricoParams.push(scopeStart);
    bateriaHistoricoDateFilter = ` AND data_exportacao = $${bateriaHistoricoParams.length}::date`;
  } else if (escopo === "periodo" && scopeStart && scopeEnd) {
    bateriaHistoricoParams.push(scopeStart, scopeEnd);
    bateriaHistoricoDateFilter = ` AND data_exportacao >= $1::date AND data_exportacao <= $2::date`;
  }
  const bateriaHistoricoQuery = `SELECT DISTINCT ON (TRIM(selimp_id), data_exportacao)
      TRIM(selimp_id) AS selimp_id,
      data_exportacao::text AS data_exportacao,
      status_comunicacao,
      bateria_raw,
      bateria_percentual::float8 AS bateria_percentual,
      bateria_desatualizada,
      ultima_comunicacao
    FROM ipt_dados_bateria
    WHERE selimp_id IS NOT NULL
      AND TRIM(selimp_id) <> ''
      ${bateriaHistoricoDateFilter}
    ORDER BY TRIM(selimp_id), data_exportacao, updated_at DESC, id DESC`;

  // Trocas concluídas e manutenções realizadas no escopo — usadas para sinalizar, no dia do
  // despacho, "Troca" (verde/vermelho por sucesso) ou "Manutenção" (cinza) no badge de bateria.
  const trocaDateFilter =
    escopo === "dia_anterior" && scopeStart
      ? ` AND data_troca = $1::date`
      : escopo === "periodo" && scopeStart && scopeEnd
        ? ` AND data_troca >= $1::date AND data_troca <= $2::date`
        : "";
  const manutDateFilter =
    escopo === "dia_anterior" && scopeStart
      ? ` AND data_manutencao = $1::date`
      : escopo === "periodo" && scopeStart && scopeEnd
        ? ` AND data_manutencao >= $1::date AND data_manutencao <= $2::date`
        : "";
  const trocaQuery = `SELECT TRIM(modulo_selimp) AS modulo_selimp, data_troca::text AS data_troca, sucesso
    FROM bateria_trocas_eventos
    WHERE status = 'concluida' AND data_troca IS NOT NULL${trocaDateFilter}`;
  const manutQuery = `SELECT TRIM(modulo_selimp) AS modulo_selimp, data_manutencao::text AS data_manutencao
    FROM modulo_manutencoes
    WHERE status = 'REALIZADA' AND data_manutencao IS NOT NULL${manutDateFilter}`;

  const [reportRes, plannedReportRes, ddmxLegacyRes, bateriaRows, modulosSetoresRes, bateriaHistoricoRes, trocaRes, manutRes] = await Promise.all([
    client.query(reportQuery, rparams),
    client.query(plannedReportQuery, rparams),
    client.query(ddmxLegacyQuery, dparams),
    client.query(
      `SELECT raw, updated_at
       FROM ipt_imports
       WHERE file_type = 'ipt_status_bateria'
       ORDER BY updated_at DESC`
    ),
    client.query(modulosSetoresQuery),
    client.query(bateriaHistoricoQuery, bateriaHistoricoParams),
    client.query(trocaQuery, bateriaHistoricoParams),
    client.query(manutQuery, bateriaHistoricoParams),
  ]);

  type DdmxRow = {
    setor: string | null;
    data_referencia: string | Date | null;
    raw: Record<string, unknown>;
    servico: string | null;
  };
  let ddmxVarricaoRows: DdmxRow[] = [];
  let ddmxVeiculosRows: DdmxRow[] = [];
  try {
    const [vr, vv] = await Promise.all([
      client.query(ddmxVarricaoQuery, newDateParams),
      client.query(ddmxVeiculosQuery, newDateParams),
    ]);
    ddmxVarricaoRows = (vr.rows ?? []) as DdmxRow[];
    ddmxVeiculosRows = (vv.rows ?? []) as DdmxRow[];
  } catch {
    // Tabelas ipt_ddmx_* ainda nao criadas (migracao pendente) — usa so ipt_imports legado
  }

  let climpEspelhoRows: DdmxRow[] = [];
  try {
    climpEspelhoRows = ((await client.query(climpEspelhoQuery, newDateParams)).rows ?? []) as DdmxRow[];
  } catch {
    /* tabela do espelho ainda não criada */
  }

  const ddmxRows = [...ddmxVarricaoRows, ...ddmxVeiculosRows, ...(ddmxLegacyRes.rows ?? [])] as DdmxRow[];

  // --- Bateria ---
  const bateriaMap = new Map<
    string,
    { status_bateria: string; bateria?: string; data_ultima_comunicacao?: string; dias?: string }
  >();
  const bateriaResumoModulos: Array<{
    codigo: string;
    status_bateria: string;
    bateria?: string;
    data_ultima_comunicacao?: string;
    dias?: string;
    nivel: "critico" | "alerta" | "ok" | "desconhecido";
  }> = [];

  for (const row of (bateriaRows.rows ?? []) as Array<{ raw: Record<string, string> }>) {
    const raw = row.raw ?? {};
    const codigoOriginal = String(raw.placa ?? raw.nome ?? "").trim();
    const codigo = normalizeModuleCode(codigoOriginal);
    if (!codigo) continue;
    const statusBateria = String(raw.status_de_bateria ?? raw.status_bateria ?? raw.bateria ?? "").trim();
    const bateriaPct = String(raw.bateria ?? raw.percentual ?? raw.percentual_bateria ?? "").trim();
    const dataUltima = String(raw.data_de_ultima_comunicacao ?? raw.data_ultima_recarga ?? "").trim();
    const dias = String(raw.dias ?? "").trim();
    const info = {
      status_bateria: statusBateria || "—",
      bateria: bateriaPct || undefined,
      data_ultima_comunicacao: dataUltima || undefined,
      dias: dias || undefined,
    };
    bateriaMap.set(codigo, info);
    const pctNum = parseFloat(bateriaPct.replace(",", ".").replace("%", ""));
    let nivel: "critico" | "alerta" | "ok" | "desconhecido" = "desconhecido";
    if (!Number.isNaN(pctNum)) {
      if (pctNum < 20) nivel = "critico";
      else if (pctNum < 60) nivel = "alerta";
      else nivel = "ok";
    } else if (/critico|baixo|descarregad/i.test(statusBateria)) nivel = "critico";
    else if (/alerta|medio|aten/i.test(statusBateria)) nivel = "alerta";
    bateriaResumoModulos.push({
      codigo: codigoOriginal || codigo,
      status_bateria: info.status_bateria,
      bateria: info.bateria,
      data_ultima_comunicacao: info.data_ultima_comunicacao,
      dias: info.dias,
      nivel,
    });
  }

  type ModuloBateriaPreview = {
    codigo: string;
    numero_selimp: string;
    nome: string;
    setor: string;
    tipo: "lutocar" | "portatil";
    status_bateria: string;
    status_sinal: string;
    comunicacao: string;
    bateria: string;
    bateria_percentual: number | null;
    ultima_comunicacao: string | null;
    dias_on: number;
    dias_off: number;
    produtividade_bateria: number;
  };

  type BateriaResumoSetor = {
    total: number;
    produtividade_media: number | null;
    com_sinal: number;
    sem_sinal: number;
    criticos: number;
    alerta: number;
  };

  type BateriaModuloDia = {
    numero_selimp: string;
    status_comunicacao: string;
    bateria_raw: string;
    bateria_percentual: number | null;
    bateria_desatualizada: boolean;
    ultima_comunicacao: string | null;
  };

  type BateriaSetorDia = {
    total: number;
    desatualizadas: number;
    media_percentual: number | null;
    modulos: BateriaModuloDia[];
    /** Houve troca de bateria no dia do despacho (verde se sucesso, vermelho se sem sucesso). */
    troca: { sucesso: boolean } | null;
    /** Houve manutenção REALIZADA no dia do despacho (badge cinza "Manutenção"). */
    manutencao_realizada: boolean;
    /** Dia do despacho dentro da janela de manutenção do módulo (retirada → reinstalação). */
    em_manutencao: boolean;
  };

  const modulosBySetor = new Map<string, ModuloBateriaPreview[]>();
  const moduloByDdmx = new Map<string, ModuloBateriaPreview>();
  const bateriaHistoricoByModuloDate = new Map<string, BateriaModuloDia>();

  const pushModuloSetor = (setor: string, modulo: ModuloBateriaPreview) => {
    const key = normalizarSetor(setor);
    if (!key) return;
    const current = modulosBySetor.get(key) ?? [];
    if (!current.some((m) => m.numero_selimp === modulo.numero_selimp)) {
      current.push(modulo);
    }
    modulosBySetor.set(key, current);
  };

  for (const row of (modulosSetoresRes.rows ?? []) as Array<{
    setor: string | null;
    selimp_codigo: string | null;
    ddmx_codigo: string | null;
    modulo_selimp: string | null;
    nome: string | null;
    comunicacao: string | null;
    ultima_comunicacao: string | Date | null;
    bateria_raw: string | null;
    bateria_percentual: number | null;
    status_bateria: string | null;
    dias_on: number | null;
    dias_off: number | null;
    produtividade_bateria: number | null;
    status_sinal: string | null;
  }>) {
    const setor = normalizarSetor(String(row.setor ?? "").trim());
    const numeroSelimp = String(row.modulo_selimp ?? row.selimp_codigo ?? "").trim();
    if (!setor || !numeroSelimp) continue;

    const modulo: ModuloBateriaPreview = {
      codigo: numeroSelimp,
      numero_selimp: numeroSelimp,
      nome: String(row.nome ?? ""),
      setor,
      tipo: "lutocar",
      status_bateria: String(row.status_bateria ?? ""),
      status_sinal: String(row.status_sinal ?? ""),
      comunicacao: String(row.comunicacao ?? ""),
      bateria: String(row.bateria_raw ?? ""),
      bateria_percentual: row.bateria_percentual == null ? null : Number(row.bateria_percentual),
      ultima_comunicacao: row.ultima_comunicacao ? String(row.ultima_comunicacao) : null,
      dias_on: Number(row.dias_on ?? 0),
      dias_off: Number(row.dias_off ?? 0),
      produtividade_bateria: Number(row.produtividade_bateria ?? 0),
    };

    pushModuloSetor(setor, modulo);
    const ddmxKey = normalizeModuleCode(String(row.ddmx_codigo ?? ""));
    if (ddmxKey) moduloByDdmx.set(ddmxKey, modulo);
  }

  for (const row of (bateriaHistoricoRes.rows ?? []) as Array<{
    selimp_id: string | null;
    data_exportacao: string | null;
    status_comunicacao: string | null;
    bateria_raw: string | null;
    bateria_percentual: number | null;
    bateria_desatualizada: boolean | null;
    ultima_comunicacao: string | Date | null;
  }>) {
    const selimpId = String(row.selimp_id ?? "").trim();
    const dataExportacao = String(row.data_exportacao ?? "").slice(0, 10);
    if (!selimpId || !dataExportacao) continue;
    bateriaHistoricoByModuloDate.set(`${selimpId}|${dataExportacao}`, {
      numero_selimp: selimpId,
      status_comunicacao: String(row.status_comunicacao ?? ""),
      bateria_raw: String(row.bateria_raw ?? ""),
      bateria_percentual: row.bateria_percentual == null ? null : Number(row.bateria_percentual),
      bateria_desatualizada: Boolean(row.bateria_desatualizada),
      ultima_comunicacao: row.ultima_comunicacao ? String(row.ultima_comunicacao) : null,
    });
  }

  // Troca por módulo+dia (sucesso). Se houver mais de uma no mesmo dia, qualquer falha → "sem sucesso".
  const trocaByModuloDate = new Map<string, { sucesso: boolean }>();
  for (const row of (trocaRes.rows ?? []) as Array<{ modulo_selimp: string | null; data_troca: string | null; sucesso: boolean | null }>) {
    const selimp = String(row.modulo_selimp ?? "").trim();
    const dia = String(row.data_troca ?? "").slice(0, 10);
    if (!selimp || !dia) continue;
    const key = `${selimp}|${dia}`;
    const sucesso = row.sucesso !== false;
    const prev = trocaByModuloDate.get(key);
    trocaByModuloDate.set(key, { sucesso: prev ? prev.sucesso && sucesso : sucesso });
  }

  // Manutenção REALIZADA por módulo+dia.
  const manutRealizadaByModuloDate = new Set<string>();
  for (const row of (manutRes.rows ?? []) as Array<{ modulo_selimp: string | null; data_manutencao: string | null }>) {
    const selimp = String(row.modulo_selimp ?? "").trim();
    const dia = String(row.data_manutencao ?? "").slice(0, 10);
    if (selimp && dia) manutRealizadaByModuloDate.add(`${selimp}|${dia}`);
  }

  // Janelas de manutenção por módulo: [data_retirada, data_reinstalacao) — módulo fora de campo.
  // FURTADO sem retirada usa data_ordenado. Reinstalação nula = janela aberta.
  const manutWindowsByModulo = new Map<string, Array<{ start: string; end: string | null }>>();
  {
    const wres = await client.query<{ modulo_selimp: string | null; data_retirada: string | null; data_reinstalacao: string | null }>(
      `SELECT TRIM(modulo_selimp) AS modulo_selimp,
              COALESCE(
                data_retirada,
                CASE WHEN UPPER(TRIM(COALESCE(motivo_badge, ''))) = 'FURTADO' THEN data_ordenado END
              )::text AS data_retirada,
              data_reinstalacao::text AS data_reinstalacao
         FROM modulo_manutencoes
        WHERE data_retirada IS NOT NULL
           OR (UPPER(TRIM(COALESCE(motivo_badge, ''))) = 'FURTADO' AND data_ordenado IS NOT NULL)`,
    );
    for (const row of wres.rows ?? []) {
      const selimp = String(row.modulo_selimp ?? "").trim();
      const start = String(row.data_retirada ?? "").slice(0, 10);
      if (!selimp || !start) continue;
      const end = row.data_reinstalacao ? String(row.data_reinstalacao).slice(0, 10) : null;
      const arr = manutWindowsByModulo.get(selimp) ?? [];
      arr.push({ start, end });
      manutWindowsByModulo.set(selimp, arr);
    }
  }
  const isEmManutencao = (selimp: string, day: string): boolean =>
    (manutWindowsByModulo.get(selimp) ?? []).some((w) => day >= w.start && (w.end == null || day < w.end));

  const contestacaoKeys = new Set<string>();
  {
    const cparams: unknown[] = [];
    let where = "";
    if (scopeStart && scopeEnd) {
      cparams.push(scopeStart, scopeEnd);
      where = "WHERE data >= $1::date AND data <= $2::date";
    }
    const cres = await client.query<{ modulo_selimp: string | null; data: string | null }>(
      `SELECT TRIM(modulo_selimp) AS modulo_selimp, data::text AS data
         FROM manutencao_contestacoes
         ${where}`,
      cparams,
    );
    for (const row of cres.rows ?? []) {
      const selimp = String(row.modulo_selimp ?? "").trim();
      const data = String(row.data ?? "").slice(0, 10);
      if (selimp && data) contestacaoKeys.add(`${selimp}|${data}`);
    }
  }

  const summarizeModulosBateria = (modulos: ModuloBateriaPreview[]): BateriaResumoSetor => {
    const total = modulos.length;
    const produtividadeVals = modulos
      .map((m) => Number(m.produtividade_bateria))
      .filter((n) => Number.isFinite(n));
    const produtividadeMedia =
      produtividadeVals.length > 0
        ? Number((produtividadeVals.reduce((sum, n) => sum + n, 0) / produtividadeVals.length).toFixed(2))
        : null;

    return {
      total,
      produtividade_media: produtividadeMedia,
      com_sinal: modulos.filter((m) => normalizeText(m.status_sinal) === "com sinal").length,
      sem_sinal: modulos.filter((m) => normalizeText(m.status_sinal) === "sem sinal").length,
      criticos: modulos.filter((m) => normalizeText(m.status_bateria).includes("critica")).length,
      alerta: modulos.filter((m) => {
        const status = normalizeText(m.status_bateria);
        return status.includes("baixa") || status.includes("desatualizada");
      }).length,
    };
  };

  const summarizeBateriaDia = (modulos: ModuloBateriaPreview[], dateKey: string): BateriaSetorDia | null => {
    const historico = modulos
      .map((modulo) => bateriaHistoricoByModuloDate.get(`${modulo.numero_selimp}|${dateKey}`))
      .filter((item): item is BateriaModuloDia => item != null);

    // Troca / manutenção realizada no dia do despacho (independem de haver snapshot de bateria).
    let anyTroca = false;
    let anyTrocaFalha = false;
    let manutencaoRealizada = false;
    let emManutencao = false;
    for (const modulo of modulos) {
      const k = `${modulo.numero_selimp}|${dateKey}`;
      const troca = trocaByModuloDate.get(k);
      if (troca) {
        anyTroca = true;
        if (!troca.sucesso) anyTrocaFalha = true;
      }
      if (manutRealizadaByModuloDate.has(k)) manutencaoRealizada = true;
      if (isEmManutencao(modulo.numero_selimp, dateKey)) emManutencao = true;
    }
    const troca = anyTroca ? { sucesso: !anyTrocaFalha } : null;

    if (historico.length === 0 && !troca && !manutencaoRealizada && !emManutencao) return null;

    const percentuais = historico
      .map((item) => item.bateria_percentual)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return {
      total: historico.length,
      desatualizadas: historico.filter(
        (item) => item.bateria_desatualizada || normalizeText(item.bateria_raw).includes("desatualizada")
      ).length,
      media_percentual:
        percentuais.length > 0
          ? Number((percentuais.reduce((sum, value) => sum + value, 0) / percentuais.length).toFixed(2))
          : null,
      modulos: historico,
      troca,
      manutencao_realizada: manutencaoRealizada,
      em_manutencao: emManutencao,
    };
  };

  // --- Estrutura por plano ---
  type Bucket = {
    selimp_sum: number;
    selimp_count: number;
    selimp_zero_count: number;
    selimp_max: number | null;
    nosso_sum: number;
    nosso_count: number;
    nosso_zero_count: number;
    ddmx_linhas: LinhaExecucaoDia[];
    /** Espelho CLIMP (rota "-AAAA" nas planilhas DDMX). Usado quando não há report SELIMP. */
    climp_linhas: LinhaExecucaoDia[];
    consolidado_max: number | null;
    consolidado_count: number;
    despachos_selimp: number;
    despachos_nosso: number;
    estimados: number;
    data_estimada_alg: boolean;
  };

  type PlanoEntry = {
    plano: string;
    subprefeitura: string;
    tipo_servico: string;
    servico_sigla: string | null;
    turno: string | null;
    frequencia_codigo: string | null;
    frequencia: string | null;
    mapa: string | null;
    equipamentos: Set<string>;
    diario: Map<string, Bucket>;
  };

  const byPlano = new Map<string, PlanoEntry>();
  const vpCanonicalByMergeKey = new Map<string, string>();
  const bateriaDdmxByPlanoDate = new Map<string, DdmxBateriaDispatchItem[]>();

  const getOrCreatePlano = (plano: string): PlanoEntry => {
    const parsed = parseSetor(plano);
    const existing = byPlano.get(plano);
    if (existing) return existing;
    const subFromPlano = parsed?.sub ?? getSubFromPlano(plano);
    const created: PlanoEntry = {
      plano,
      subprefeitura: subFromPlano,
      tipo_servico: "",
      servico_sigla: parsed?.servico ?? null,
      turno: parsed?.turno ?? null,
      frequencia_codigo: parsed?.frequencia ?? null,
      frequencia: parsed ? getFrequenciaDescricao(parsed.frequencia) : null,
      mapa: parsed?.mapa ?? null,
      equipamentos: new Set<string>(),
      diario: new Map<string, Bucket>(),
    };
    byPlano.set(plano, created);
    return created;
  };

  const ensureBucket = (planoEntry: PlanoEntry, dateKey: string): Bucket => {
    const current = planoEntry.diario.get(dateKey) ?? {
      selimp_sum: 0,
      selimp_count: 0,
      selimp_zero_count: 0,
      selimp_max: null,
      nosso_sum: 0,
      nosso_count: 0,
      nosso_zero_count: 0,
      ddmx_linhas: [],
      climp_linhas: [],
      consolidado_max: null,
      consolidado_count: 0,
      despachos_selimp: 0,
      despachos_nosso: 0,
      estimados: 0,
      data_estimada_alg: false,
    };
    planoEntry.diario.set(dateKey, current);
    return current;
  };

  // --- 1. Report SELIMP → percentual_selimp ---
  for (const row of (reportRes.rows ?? []) as Array<{
    plano: string;
    data_estimada: string | Date | null;
    percentual_execucao: number | null;
    status: string | null;
    tipo_servico: string | null;
    frequencia: string | null;
    metodo_estimativa: string | null;
  }>) {
    const planoRaw = normalizarSetor(String(row.plano ?? "").trim());
    if (!planoRaw) continue;
    const plano = registerVpCanonicalFromSelimp(planoRaw, vpCanonicalByMergeKey);
    const dateKey = toDateKey(row.data_estimada);
    if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;

    const planoEntry = getOrCreatePlano(plano);
    if (!planoEntry.tipo_servico && row.tipo_servico) planoEntry.tipo_servico = row.tipo_servico;

    const bucket = ensureBucket(planoEntry, dateKey);
    const pctRaw = Number(row.percentual_execucao);
    if (Number.isFinite(pctRaw)) {
      const pctVal = pctRaw > 1 ? pctRaw : pctRaw * 100;
      bucket.selimp_sum += pctVal;
      bucket.selimp_count += 1;
      bucket.despachos_selimp += 1;
      bucket.selimp_max = bucket.selimp_max == null ? pctVal : Math.max(bucket.selimp_max, pctVal);
      if (pctVal === 0) bucket.selimp_zero_count += 1;
    }
    if (row.metodo_estimativa) {
      const metodo = row.metodo_estimativa;
      const dataRealSelimp =
        metodo === "selimp_data_planejada" || metodo === "cronograma" || metodo === "cronograma+cross_ref";
      if (!dataRealSelimp) {
        bucket.estimados += 1;
        bucket.data_estimada_alg = true;
      }
    }
  }

  // --- 1b. Espelho CLIMP → percentual_selimp (quando não há report no dia) ---
  for (const row of climpEspelhoRows) {
    const rawData = row.raw ?? {};
    const planoRaw = normalizarSetor(String(rawData.rota ?? row.setor ?? "").trim());
    if (!planoRaw) continue;
    const plano = resolveVpCanonicalFromDdmx(planoRaw, vpCanonicalByMergeKey);
    const dateKey = chaveDataDdmx(row.data_referencia, rawData);
    if (!dateKey) continue;
    if (escopo === "dia_anterior" && scopeStart && dateKey !== scopeStart) continue;
    if (escopo === "periodo" && scopeStart && scopeEnd && (dateKey < scopeStart || dateKey > scopeEnd)) continue;
    const planoEntry = getOrCreatePlano(plano);
    if (!planoEntry.tipo_servico) {
      const tipoRaw = String(rawData.tipo_de_servico ?? rawData.tipo_servico ?? row.servico ?? "").trim();
      if (tipoRaw) planoEntry.tipo_servico = tipoRaw;
    }
    const bucket = ensureBucket(planoEntry, dateKey);
    const intervalo = extrairIntervaloDdmx(rawData);
    bucket.climp_linhas.push({ percentual: extrairPercentualDdmx(rawData), inicio: intervalo.inicio, fim: intervalo.fim });
  }

  // --- 2. DDMX → percentual_nosso (novas tabelas + legado, deduplicados pelo merge acima) ---
  for (const row of ddmxRows) {
    const rawData = row.raw ?? {};
    // DDMX: rota é o campo principal para o plano (ex: MG10101VP0001)
    const rotaOrSetor = String(rawData.rota ?? rawData.plano ?? rawData.setor ?? row.setor ?? "").trim();
    const planoRaw = normalizarSetor(rotaOrSetor);
    if (!planoRaw) continue;
    const plano = resolveVpCanonicalFromDdmx(planoRaw, vpCanonicalByMergeKey);
    const dateKey = chaveDataDdmx(row.data_referencia, rawData);
    if (!dateKey) continue;
    if (escopo === "dia_anterior" && scopeStart && dateKey !== scopeStart) continue;
    if (escopo === "periodo" && scopeStart && scopeEnd && (dateKey < scopeStart || dateKey > scopeEnd)) continue;

    const planoEntry = getOrCreatePlano(plano);

    // tipo_servico do DDMX
    if (!planoEntry.tipo_servico) {
      const tipoRaw = String(
        rawData.tipo_de_servico ?? rawData.tipo_servico ?? rawData.servico ?? rawData.operacao ?? row.servico ?? "",
      ).trim();
      if (tipoRaw) planoEntry.tipo_servico = tipoRaw;
    }

    // equipamentos/veiculos
    const placa = String(rawData.veiculo ?? rawData.placa ?? rawData.placa_liberada ?? "").trim();
    if (placa) planoEntry.equipamentos.add(normalizeModuleCode(placa));

    const bucket = ensureBucket(planoEntry, dateKey);

    const pctVal = extrairPercentualDdmx(rawData);
    const intervalo = extrairIntervaloDdmx(rawData);
    bucket.ddmx_linhas.push({ percentual: pctVal, inicio: intervalo.inicio, fim: intervalo.fim });
    if (pctVal != null) {
      bucket.nosso_sum += pctVal;
      bucket.nosso_count += 1;
      bucket.despachos_nosso += 1;
      if (pctVal === 0) bucket.nosso_zero_count += 1;
    } else {
      // Mesmo sem percentual, registra o despacho DDMX
      bucket.despachos_nosso += 1;
    }

    if (isVarricaoPlano(plano, parseSetor)) {
      const parsed = parseDdmxBateriaFromRaw(rawData as Record<string, unknown>);
      if (parsed.bateria_raw || parsed.bateria_percentual != null) {
        const bateriaKey = `${plano}|${dateKey}`;
        const current = bateriaDdmxByPlanoDate.get(bateriaKey) ?? [];
        current.push({
          rota: rotaOrSetor,
          ...parsed,
        });
        bateriaDdmxByPlanoDate.set(bateriaKey, current);
      }
    }
  }

  // Consolidado de veículos (Histórico de operações) só preenche plano+dia sem report e sem DDMX.
  let consolidadoDateFilter = "";
  const consolidadoParams: unknown[] = [];
  if (escopo === "dia_anterior" && scopeStart) {
    consolidadoParams.push(scopeStart);
    consolidadoDateFilter = ` AND data_referencia = $1::date`;
  } else if (escopo === "periodo" && scopeStart && scopeEnd) {
    consolidadoParams.push(scopeStart, scopeEnd);
    consolidadoDateFilter = ` AND data_referencia >= $1::date AND data_referencia <= $2::date`;
  }
  const consolidadoRes = await client.query(
    `SELECT setor, data_referencia, servico, raw
     FROM ipt_imports
     WHERE file_type = 'ipt_consolidado_veiculos'${consolidadoDateFilter}`,
    consolidadoParams,
  );
  for (const row of (consolidadoRes.rows ?? []) as Array<{
    setor: string | null;
    data_referencia: string | Date | null;
    servico: string | null;
    raw: Record<string, unknown> | null;
  }>) {
    const raw = row.raw ?? {};
    const planoRaw = normalizarSetor(String(raw.setor ?? row.setor ?? "").trim());
    if (!planoRaw) continue;
    const plano = resolveVpCanonicalFromDdmx(planoRaw, vpCanonicalByMergeKey);
    const dateKey = toDateKey(row.data_referencia);
    if (!dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;

    const planoEntry = getOrCreatePlano(plano);
    if (!planoEntry.tipo_servico) {
      const tipoRaw = String(raw.operacao ?? row.servico ?? "").trim();
      if (tipoRaw) planoEntry.tipo_servico = tipoRaw;
    }
    const bucket = ensureBucket(planoEntry, dateKey);
    if (bucket.selimp_count > 0 || bucket.ddmx_linhas.length > 0) continue;
    const pct = percentualConsolidado(raw);
    if (pct == null) continue;
    bucket.consolidado_max = bucket.consolidado_max == null ? pct : Math.max(bucket.consolidado_max, pct);
    bucket.consolidado_count += 1;
  }

  // --- Montar resultado ---
  const rows = Array.from(byPlano.values())
    .map((item) => {
      const dates = Array.from(item.diario.keys()).sort((a, b) => a.localeCompare(b));
      const inScopeDates =
        escopo === "todos"
          ? dates
          : dates.filter((dateKey) => {
              if (!scopeStart || !scopeEnd) return true;
              return dateKey >= scopeStart && dateKey <= scopeEnd;
            });
      const considerDates = escopo === "todos" ? dates : inScopeDates;

      let sumSelimp = 0;
      let countSelimp = 0;
      let despachosSelimp = 0;
      let zeroCountSelimp = 0;
      let maxSelimp: number | null = null;
      let sumDiasSelimp = 0;
      let countDiasSelimp = 0;
      let sumDiasNosso = 0;
      let countDiasNosso = 0;
      let sumNosso = 0;
      let countNosso = 0;
      let zeroCountNosso = 0;
      const operacional = criarAcumuladorExecucao();
      let countOperacionalSelimp = 0;
      let countOperacionalDdmx = 0;
      let linhasFonte = 0;
      let despachosNosso = 0;
      let estimados = 0;

      const detalhes = considerDates
        .map((dateKey) => {
          const bucket = item.diario.get(dateKey);
          if (!bucket) return null;
          const bolha = isServicoBolha(parseSetor(item.plano)?.servico ?? item.servico_sigla);
          const usandoEspelho = bucket.selimp_count === 0 && bucket.climp_linhas.length > 0;
          const percentualEspelho = usandoEspelho ? percentualDoDia(bucket.climp_linhas, bolha) : null;
          const usandoConsolidado =
            !usandoEspelho &&
            bucket.selimp_count === 0 && bucket.ddmx_linhas.length === 0 && bucket.consolidado_max != null;
          const percentualSelimp = usandoEspelho
            ? percentualEspelho
            : usandoConsolidado ? bucket.consolidado_max : bucket.selimp_max;
          const percentualNosso = percentualDoDia(bucket.ddmx_linhas, bolha);
          const despachosSelimpDia =
            bucket.despachos_selimp + (usandoConsolidado ? bucket.consolidado_count : 0) + (usandoEspelho ? 1 : 0);
          sumSelimp += bucket.selimp_sum + (percentualEspelho ?? 0);
          countSelimp += bucket.selimp_count + (percentualEspelho != null ? 1 : 0);
          despachosSelimp += despachosSelimpDia;
          zeroCountSelimp += bucket.selimp_zero_count + (percentualEspelho === 0 ? 1 : 0);
          sumNosso += bucket.nosso_sum;
          countNosso += bucket.nosso_count;
          zeroCountNosso += bucket.nosso_zero_count;
          if (percentualSelimp != null) {
            sumDiasSelimp += percentualSelimp;
            countDiasSelimp += 1;
            maxSelimp = maxSelimp == null ? percentualSelimp : Math.max(maxSelimp, percentualSelimp);
          }
          if (percentualNosso != null) {
            sumDiasNosso += percentualNosso;
            countDiasNosso += 1;
          }
          // Espelho: a CLIMP vê os dois rastreadores e vale o maior.
          const escolha = usandoEspelho
            ? maiorEntreRastreadores(percentualEspelho, percentualNosso)
            : escolherPercentualOperacional(percentualSelimp, percentualNosso, { bolha });
          if (escolha.percentual != null && escolha.fonte) {
            const amostra = {
              sum: escolha.percentual,
              count: 1,
              nonzeroCount: escolha.percentual > 0 ? 1 : 0,
            };
            const vazia = { sum: 0, count: 0, nonzeroCount: 0 };
            adicionarFallbackOperacional(
              operacional,
              escolha.fonte === "selimp" ? amostra : vazia,
              escolha.fonte === "ddmx" ? amostra : vazia,
            );
            if (escolha.fonte === "selimp") {
              countOperacionalSelimp += 1;
              linhasFonte += usandoEspelho ? bucket.climp_linhas.length : usandoConsolidado ? bucket.consolidado_count : bucket.selimp_count;
            } else {
              countOperacionalDdmx += 1;
              linhasFonte += bucket.ddmx_linhas.length;
            }
          }
          despachosNosso += bucket.despachos_nosso;
          estimados += bucket.estimados;
          return {
            data: dateKey,
            esperado: false,
            percentual_selimp: percentualSelimp == null ? null : Number(percentualSelimp.toFixed(2)),
            percentual_nosso: percentualNosso == null ? null : Number(percentualNosso.toFixed(2)),
            despachos_selimp: despachosSelimpDia,
            despachos_nosso: bucket.despachos_nosso,
            data_estimada: bucket.data_estimada_alg,
          };
        })
        .filter((d): d is NonNullable<typeof d> => d != null)
        .sort((a, b) => b.data.localeCompare(a.data));

      const percentualSelimp = countDiasSelimp > 0 ? Number((sumDiasSelimp / countDiasSelimp).toFixed(2)) : null;
      const iptOrdemBlend =
        percentualSelimp != null && maxSelimp != null
          ? Number((0.48 * maxSelimp + 0.52 * percentualSelimp).toFixed(2))
          : null;
      const percentualNosso = countDiasNosso > 0 ? Number((sumDiasNosso / countDiasNosso).toFixed(2)) : null;
      const origem =
        despachosSelimp > 0 && despachosNosso > 0
          ? "ambos"
          : despachosSelimp > 0
          ? "somente_selimp"
          : despachosNosso > 0
          ? "somente_nosso"
          : "sem_despacho";

      let mostrar = true;
      if (escopo === "dia_anterior" || escopo === "periodo") {
        mostrar = despachosSelimp > 0 || despachosNosso > 0;
      }

      if (!mostrar) return null;

      const tipoServicoFinal = resolveTipoServicoExibicao(item.plano, item.tipo_servico);
      const modulosDoSetor = [...(modulosBySetor.get(normalizarSetor(item.plano)) ?? [])];
      for (const equipamento of item.equipamentos) {
        const modulo = moduloByDdmx.get(normalizeModuleCode(equipamento));
        if (modulo && !modulosDoSetor.some((m) => m.numero_selimp === modulo.numero_selimp)) {
          modulosDoSetor.push(modulo);
        }
      }
      const bateriaResumoSetor = summarizeModulosBateria(modulosDoSetor);
      const isVarricao = isVarricaoPlano(item.plano, parseSetor);
      const detalhesComBateria = detalhes.map((detalhe) => {
        const ddmxItems = isVarricao ? bateriaDdmxByPlanoDate.get(`${item.plano}|${detalhe.data}`) ?? [] : [];
        const bateriaSetorDia = summarizeBateriaDia(modulosDoSetor, detalhe.data);
        const bateriaDdmxDia = summarizeDdmxBateriaDia(ddmxItems);
        const classificacao = classificarExecucaoDia({
          percentualDdmx: detalhe.percentual_nosso,
          despachosDdmx: detalhe.despachos_nosso,
          varricao: isVarricao,
          selimp: bateriaSetorDia
            ? {
                media_percentual: bateriaSetorDia.media_percentual,
                min_percentual: menorPercentual(bateriaSetorDia.modulos.map((modulo) => modulo.bateria_percentual)),
                desatualizadas: bateriaSetorDia.desatualizadas,
                troca: Boolean(bateriaSetorDia.troca),
                em_manutencao: bateriaSetorDia.em_manutencao,
                manutencao_realizada: bateriaSetorDia.manutencao_realizada,
              }
            : null,
          ddmxBateria: bateriaDdmxDia
            ? {
                media_percentual: bateriaDdmxDia.media_percentual,
                min_percentual: menorPercentual(bateriaDdmxDia.despachos.map((despacho) => despacho.bateria_percentual)),
                desatualizadas: bateriaDdmxDia.desatualizadas,
                com_sinal_e_bateria: bateriaDdmxDia.com_sinal_e_bateria,
              }
            : null,
        });
        return {
          ...detalhe,
          bateria_setor_dia: bateriaSetorDia,
          bateria_ddmx_dia: bateriaDdmxDia,
          contestado: contestadoNoDia(
            modulosDoSetor.map((modulo) => modulo.numero_selimp),
            detalhe.data,
            contestacaoKeys,
          ),
          classe_auto: classificacao.classe,
          bateria_selimp: classificacao.bateria_selimp,
          bateria_ddmx: classificacao.bateria_ddmx,
        };
      });

      return {
        plano: item.plano,
        subprefeitura: item.subprefeitura || "—",
        tipo_servico: tipoServicoFinal,
        servico_sigla: item.servico_sigla,
        turno: item.turno,
        frequencia_codigo: item.frequencia_codigo,
        frequencia: item.frequencia,
        mapa: item.mapa,
        percentual_selimp: percentualSelimp,
        percentual_nosso: percentualNosso,
        despachos_selimp: despachosSelimp,
        despachos_nosso: despachosNosso,
        origem,
        raw_selimp_sum: sumSelimp,
        raw_selimp_count: countSelimp,
        raw_selimp_nonzero_count: countSelimp - zeroCountSelimp,
        raw_selimp_max: maxSelimp,
        raw_nosso_sum: sumNosso,
        raw_nosso_count: countNosso,
        raw_nosso_nonzero_count: countNosso - zeroCountNosso,
        raw_operacional_sum: operacional.sum,
        raw_operacional_count: operacional.count,
        raw_operacional_linhas: linhasFonte,
        raw_operacional_nonzero_count: operacional.nonzeroCount,
        raw_operacional_selimp_count: countOperacionalSelimp,
        raw_operacional_ddmx_count: countOperacionalDdmx,
        ipt_ordem_blend: iptOrdemBlend,
        equipamentos: Array.from(item.equipamentos),
        bateria_por_equipamento: Object.fromEntries(
          Array.from(item.equipamentos)
            .map((codigo) => {
              const modulo = moduloByDdmx.get(normalizeModuleCode(codigo));
              const info = modulo
                ? {
                    status_bateria: modulo.status_bateria,
                    bateria: modulo.bateria || (modulo.bateria_percentual == null ? undefined : `${modulo.bateria_percentual}%`),
                    data_ultima_comunicacao: modulo.ultima_comunicacao ?? undefined,
                    dias_on: modulo.dias_on,
                    dias_off: modulo.dias_off,
                    produtividade_bateria: modulo.produtividade_bateria,
                    status_sinal: modulo.status_sinal,
                    numero_selimp: modulo.numero_selimp,
                  }
                : bateriaMap.get(normalizeModuleCode(codigo));
              return info ? [codigo, info] : null;
            })
            .filter((x): x is [string, { status_bateria: string; bateria?: string }] => x != null)
        ),
        modulos_bateria: modulosDoSetor,
        produtividade_bateria_media: bateriaResumoSetor.produtividade_media,
        bateria_resumo_setor: bateriaResumoSetor,
        proxima_programacao: null as string | null,
        cronograma_preview: [] as string[],
        data_estimativa_count: estimados,
        detalhes_diarios: detalhesComBateria,
        _fonte_preview: origem === "ambos" ? "report+ddmx" : despachosSelimp > 0 ? "report" : "ddmx",
      };
    })
    .filter((r): r is NonNullable<typeof r> => r != null)
    .sort((a, b) => compareSetores(a.plano, b.plano, "asc"));

  // --- Enriquecer com cronograma (proxima_programacao + cronograma_preview) ---
  if (rows.length > 0) {
    // Repontado para cronograma_datas (plano vigente). Mapa já vem por setor normalizado.
    const allSetores = rows.map((r) => r.plano);
    const cronMap = await getCronogramaDatas(allSetores, client);

    const vigencias = await carregarVigencias(client);
    const today = yesterdayKey;
    for (const row of rows) {
      const key = normalizarSetor(row.plano);
      const diasAtuais = diasVigentes(vigencias.get(key), today);
      if (diasAtuais) row.frequencia = rotuloDias(diasAtuais);
      const allDates = cronMap.get(key);
      if (allDates && allDates.length > 0) {
        const sorted = [...new Set(allDates)].sort();
        const future = sorted.filter((d) => d > today);
        row.cronograma_preview = buildCronogramaPreviewFromSorted(sorted, today);
        row.proxima_programacao = future.length > 0 ? future[0] : null;
      } else if (row.frequencia_codigo) {
        const winStart = dateKeyAddDays(today, -120);
        const winEnd = dateKeyAddDays(today, 120);
        const freqDates = datasEsperadasSetor(vigencias.get(key), row.frequencia_codigo, winStart, winEnd);
        const sorted = [...new Set(freqDates)].sort();
        if (sorted.length > 0) {
          const future = sorted.filter((d) => d > today);
          row.cronograma_preview = buildCronogramaPreviewFromSorted(sorted, today);
          row.proxima_programacao =
            future.length > 0 || vigencias.has(key)
              ? (future[0] ?? null)
              : findNextExpectedByFrequency(row.frequencia_codigo, today);
        }
      }
    }

    for (const row of rows) {
      const key = normalizarSetor(row.plano);
      const cronDates = cronMap.get(key) ?? [];
      const cronSet = new Set(cronDates);
      const freqCode = row.frequencia_codigo;
      for (const d of row.detalhes_diarios) {
        const inCron = cronSet.has(d.data);
        const inFreq =
          freqCode != null && String(freqCode).length === 4 && isFrequencyDate(String(freqCode), d.data);
        d.esperado = inCron || (esperadoPorVigencia(vigencias.get(key), d.data) ?? inFreq);
      }
    }
  }

  let rowsFiltered = rows;
  if (subFilter && subFilter.trim() !== "" && subFilter.toLowerCase() !== "all") {
    const subFilterNorm = normalizeText(subFilter).replace(/[^a-z]/g, "");
    rowsFiltered = rows.filter((r) => {
      const subNorm = normalizeText(r.subprefeitura || "").replace(/[^a-z]/g, "");
      const sigla = getSubFromPlano(r.plano);
      return (
        subNorm === subFilterNorm ||
        subNorm.includes(subFilterNorm) ||
        subFilterNorm.includes(subNorm) ||
        sigla.toUpperCase() === subFilter.toUpperCase() ||
        r.subprefeitura === subFilter
      );
    });
  }

  const totalDespachosSelimp = rowsFiltered.reduce((acc, r) => acc + r.despachos_selimp, 0);
  const totalDespachosNosso = rowsFiltered.reduce((acc, r) => acc + r.despachos_nosso, 0);
  const totalRawSelimpSum = rowsFiltered.reduce((acc, r) => acc + r.raw_selimp_sum, 0);
  const totalRawSelimpCount = rowsFiltered.reduce((acc, r) => acc + r.raw_selimp_count, 0);
  const totalRawSelimpNonzeroCount = rowsFiltered.reduce((acc, r) => acc + r.raw_selimp_nonzero_count, 0);
  const iptMedioSelimp =
    totalRawSelimpCount > 0 ? Number((totalRawSelimpSum / totalRawSelimpCount).toFixed(2)) : null;
  const iptMedioSelimpSemZerados =
    totalRawSelimpNonzeroCount > 0 ? Number((totalRawSelimpSum / totalRawSelimpNonzeroCount).toFixed(2)) : null;
  const cenariosIpt = calcularCenariosIPT({
    ordens: rowsFiltered
      .map((r) => r.ipt_ordem_blend)
      .filter((value): value is number => value != null && Number.isFinite(value))
      .map((percentual) => ({ percentual: percentual / 100 })),
    totalLinhas: totalRawSelimpCount,
    linhasEncerradas: totalRawSelimpCount,
    zerosTotal: totalRawSelimpCount - totalRawSelimpNonzeroCount,
    zerosEncerradas: totalRawSelimpCount - totalRawSelimpNonzeroCount,
    planosDistintos: rowsFiltered.filter((r) => r.ipt_ordem_blend != null).length,
    percentualOficial: await getIptOficialMensal(client, scopeStart, scopeEnd),
  });
  const planosDespachadosSelimp = rowsFiltered.filter((r) => r.despachos_selimp > 0).length;
  const ddmxSumPond = rowsFiltered.reduce((acc, r) => {
    if (r.percentual_nosso != null && r.despachos_nosso > 0)
      return acc + r.percentual_nosso * r.despachos_nosso;
    return acc;
  }, 0);
  const ddmxCountPond = rowsFiltered.reduce(
    (acc, r) => (r.percentual_nosso != null && r.despachos_nosso > 0 ? acc + r.despachos_nosso : acc),
    0
  );
  const percentualMedioDdmx =
    ddmxCountPond > 0 ? Number((ddmxSumPond / ddmxCountPond).toFixed(2)) : null;
  const produtividadeBateriaVals = rowsFiltered
    .map((r) => r.produtividade_bateria_media)
    .filter((n): n is number => typeof n === "number" && Number.isFinite(n));
  const produtividadeBateriaMedia =
    produtividadeBateriaVals.length > 0
      ? Number((produtividadeBateriaVals.reduce((sum, n) => sum + n, 0) / produtividadeBateriaVals.length).toFixed(2))
      : null;
  const totalModulosBateriaRelacionados = rowsFiltered.reduce((acc, r) => acc + r.modulos_bateria.length, 0);
  const totalModulosComSinal = rowsFiltered.reduce((acc, r) => acc + r.bateria_resumo_setor.com_sinal, 0);
  const totalModulosSemSinal = rowsFiltered.reduce((acc, r) => acc + r.bateria_resumo_setor.sem_sinal, 0);
  const totalModulosCriticos = rowsFiltered.reduce((acc, r) => acc + r.bateria_resumo_setor.criticos, 0);
  const totalModulosAlerta = rowsFiltered.reduce((acc, r) => acc + r.bateria_resumo_setor.alerta, 0);

  type PlannedAgg = { previstos: number; naoDespachados: number; planos: Set<string> };
  const plannedSubMap = new Map<string, PlannedAgg>();
  const plannedServMap = new Map<string, PlannedAgg>();
  const subMatchesFilter = (subprefeitura: string, plano: string): boolean => {
    if (!subFilter || subFilter.trim() === "" || subFilter.toLowerCase() === "all") return true;
    const subFilterNorm = normalizeText(subFilter).replace(/[^a-z]/g, "");
    const subNorm = normalizeText(subprefeitura || "").replace(/[^a-z]/g, "");
    const sigla = getSubFromPlano(plano);
    return (
      subNorm === subFilterNorm ||
      subNorm.includes(subFilterNorm) ||
      subFilterNorm.includes(subNorm) ||
      sigla.toUpperCase() === subFilter.toUpperCase() ||
      subprefeitura === subFilter
    );
  };
  const addPlanned = (map: Map<string, PlannedAgg>, key: string, plano: string, status: string) => {
    const agg = map.get(key) ?? { previstos: 0, naoDespachados: 0, planos: new Set<string>() };
    agg.previstos += 1;
    agg.planos.add(plano);
    if (normalizeText(status).includes("nao despach")) agg.naoDespachados += 1;
    map.set(key, agg);
  };

  for (const row of (plannedReportRes.rows ?? []) as Array<{
    plano: string | null;
    status: string | null;
    tipo_servico: string | null;
    subprefeitura: string | null;
  }>) {
    const plano = normalizarSetor(String(row.plano ?? "").trim());
    if (!plano) continue;
    const subprefeitura = row.subprefeitura || "Nao informado";
    if (!subMatchesFilter(subprefeitura, plano)) continue;
    const tipoServico = resolveTipoServicoExibicao(plano, row.tipo_servico ?? "") || row.tipo_servico || "Nao informado";
    addPlanned(plannedSubMap, subprefeitura, plano, row.status ?? "");
    addPlanned(plannedServMap, tipoServico, plano, row.status ?? "");
  }

  type OperationalAgg = AcumuladorExecucao & { quantidade: number; linhas: number };
  const createOperationalAgg = (): OperationalAgg => ({ quantidade: 0, linhas: 0, ...criarAcumuladorExecucao() });
  const legacySubMap = new Map<string, OperationalAgg>();
  const legacyServMap = new Map<string, OperationalAgg>();
  for (const r of rowsFiltered) {
    const subKey = r.subprefeitura || "Não informado";
    const subAgg = legacySubMap.get(subKey) ?? createOperationalAgg();
    subAgg.quantidade += 1;
    subAgg.sum += r.raw_operacional_sum;
    subAgg.count += r.raw_operacional_count;
    subAgg.linhas += r.raw_operacional_linhas;
    subAgg.nonzeroCount += r.raw_operacional_nonzero_count;
    if (r.raw_operacional_selimp_count > 0) subAgg.fontes.add("selimp");
    if (r.raw_operacional_ddmx_count > 0) subAgg.fontes.add("ddmx");
    legacySubMap.set(subKey, subAgg);

    const srvKey = r.tipo_servico || "Não informado";
    const srvAgg = legacyServMap.get(srvKey) ?? createOperationalAgg();
    srvAgg.quantidade += 1;
    srvAgg.sum += r.raw_operacional_sum;
    srvAgg.count += r.raw_operacional_count;
    srvAgg.linhas += r.raw_operacional_linhas;
    srvAgg.nonzeroCount += r.raw_operacional_nonzero_count;
    if (r.raw_operacional_selimp_count > 0) srvAgg.fontes.add("selimp");
    if (r.raw_operacional_ddmx_count > 0) srvAgg.fontes.add("ddmx");
    legacyServMap.set(srvKey, srvAgg);
  }
  const subprefeituras = Array.from(legacySubMap.entries()).map(([subprefeitura, v]) => {
    const planned = plannedSubMap.get(subprefeitura);
    const previsto = planned?.previstos ?? v.linhas;
    return {
      subprefeitura,
      quantidade_planos: v.quantidade,
      media_execucao: v.count > 0 ? Number((v.sum / v.count).toFixed(2)) : null,
      media_sem_zerados: v.nonzeroCount > 0 ? Number((v.sum / v.nonzeroCount).toFixed(2)) : null,
      fonte_percentual: fonteAgregada(v.fontes),
      total_despachos: v.linhas,
      despachos_previstos: previsto,
      despachos_nao_despachados: planned?.naoDespachados ?? 0,
      cobertura_despachos: previsto > 0 ? Number(((v.linhas / previsto) * 100).toFixed(2)) : null,
      despachos_zerados: v.count - v.nonzeroCount,
    };
  });
  const servicos = Array.from(legacyServMap.entries()).map(([tipo_servico, v]) => {
    const planned = plannedServMap.get(tipo_servico);
    const previsto = planned?.previstos ?? v.linhas;
    return {
      tipo_servico,
      quantidade_planos: v.quantidade,
      media_execucao: v.count > 0 ? Number((v.sum / v.count).toFixed(2)) : null,
      media_sem_zerados: v.nonzeroCount > 0 ? Number((v.sum / v.nonzeroCount).toFixed(2)) : null,
      fonte_percentual: fonteAgregada(v.fontes),
      total_despachos: v.linhas,
      despachos_previstos: previsto,
      despachos_nao_despachados: planned?.naoDespachados ?? 0,
      cobertura_despachos: previsto > 0 ? Number(((v.linhas / previsto) * 100).toFixed(2)) : null,
      despachos_zerados: v.count - v.nonzeroCount,
    };
  });

  const mesclados = rowsFiltered.map((r) => ({
    plano: r.plano,
    subprefeitura: r.subprefeitura,
    tipo_servico: r.tipo_servico,
    status_execucao: r.despachos_selimp > 0 ? "Despachado" : "Não despachado",
    percentual_execucao: r.percentual_selimp,
    equipamentos: r.equipamentos,
    modulos_status: r.modulos_bateria.map((m) => ({
      codigo: m.numero_selimp,
      status_bateria: m.status_bateria,
      status_comunicacao: m.comunicacao,
      bateria: m.bateria,
      bateria_percentual: m.bateria_percentual,
      produtividade_bateria: m.produtividade_bateria,
      dias_on: m.dias_on,
      dias_off: m.dias_off,
      data_ultima_comunicacao: m.ultima_comunicacao,
      ativo: normalizeText(m.status_sinal) === "com sinal",
    })),
    plano_ativo: r.despachos_selimp > 0 || r.despachos_nosso > 0,
    sem_status_bateria: r.modulos_bateria.length === 0,
    atualizado_em: new Date().toISOString(),
  }));

  const comparativoItens = rowsFiltered.map((r) => ({
    plano: r.plano,
    subprefeitura: r.subprefeitura,
    tipo_servico: r.tipo_servico,
    percentual_selimp: r.percentual_selimp,
    percentual_nosso: r.percentual_nosso,
    diferenca_percentual:
      r.percentual_selimp != null && r.percentual_nosso != null
        ? Number((r.percentual_selimp - r.percentual_nosso).toFixed(2))
        : null,
    origem: r.origem,
    turno: r.turno,
    frequencia: r.frequencia,
    despachos_selimp: r.despachos_selimp,
    raw_selimp_sum: r.raw_selimp_sum,
    raw_selimp_count: r.raw_selimp_count,
    raw_selimp_nonzero_count: r.raw_selimp_nonzero_count,
    raw_nosso_sum: r.raw_nosso_sum,
    raw_nosso_count: r.raw_nosso_count,
    raw_nosso_nonzero_count: r.raw_nosso_nonzero_count,
    raw_operacional_sum: r.raw_operacional_sum,
    raw_operacional_count: r.raw_operacional_count,
    raw_operacional_nonzero_count: r.raw_operacional_nonzero_count,
    raw_operacional_selimp_count: r.raw_operacional_selimp_count,
    raw_operacional_ddmx_count: r.raw_operacional_ddmx_count,
  }));
  const divergencias = comparativoItens.filter(
    (r) => Math.abs((r.percentual_selimp ?? 0) - (r.percentual_nosso ?? 0)) >= 5
  ).length;
  const somenteSelimp = comparativoItens.filter((r) => r.origem === "somente_selimp").length;
  const somenteNosso = comparativoItens.filter((r) => r.origem === "somente_nosso").length;

  return {
    periodo: {
      inicial: escopo === "todos" ? null : scopeStart,
      final: escopo === "todos" ? null : scopeEnd,
      escopo,
      data_referencia_padrao: yesterdayKey,
    },
    resumo: {
      total_planos: rowsFiltered.length,
      total_planos_despachados: planosDespachadosSelimp,
      total_planos_ativos: rowsFiltered.filter((r) => r.despachos_selimp > 0 || r.despachos_nosso > 0).length,
      media_execucao_planos_ativos: iptMedioSelimp,
      media_com_zerados: iptMedioSelimp,
      media_sem_zerados: iptMedioSelimpSemZerados,
      percentual_medio_ddmx: percentualMedioDdmx,
      produtividade_bateria_media: produtividadeBateriaMedia,
      total_modulos_relacionados: totalModulosBateriaRelacionados,
      total_modulos_ativos: totalModulosComSinal,
      total_modulos_inativos: totalModulosSemSinal,
      sem_status_bateria: rowsFiltered.filter((r) => r.modulos_bateria.length === 0).length,
      comunicacao_off: totalModulosSemSinal,
      bateria_critica: totalModulosCriticos,
      bateria_alerta: totalModulosAlerta,
      total_setores: rowsFiltered.length,
      total_despachos_selimp: totalDespachosSelimp,
      total_despachos_nosso: totalDespachosNosso,
      total_despachos_zerados: totalRawSelimpCount - totalRawSelimpNonzeroCount,
      ipt_soma_percentuais: Number(totalRawSelimpSum.toFixed(2)),
      ipt_media_percentual: iptMedioSelimp,
      ipt_cenarios: cenariosIpt,
    },
    subprefeituras,
    servicos,
    mesclados,
    comparativo: {
      total_linhas: comparativoItens.length,
      divergencias,
      somente_selimp: somenteSelimp,
      somente_nosso: somenteNosso,
      itens: comparativoItens,
    },
    itens: rowsFiltered,
    bateria_resumo: {
      total: bateriaResumoModulos.length,
      criticos: bateriaResumoModulos.filter((m) => m.nivel === "critico").length,
      alerta: bateriaResumoModulos.filter((m) => m.nivel === "alerta").length,
      ok: bateriaResumoModulos.filter((m) => m.nivel === "ok").length,
      modulos: bateriaResumoModulos,
    },
    preview_fonte: "report+ddmx",
  };
}
