import { pool } from "../db.js";
import { getSubFromPlano, parseSetor } from "../constants/ipt.js";
import { parseCronogramaOperacao } from "./parseCronogramaOperacao.js";
import { aplicarVigenciasNosModulos, carregarVigencias, diasVigentes, rotuloDias } from "./vigencia.js";
import { refreshModuloSelimp } from "./refreshModuloSelimp.js";
import type { CronogramaImportFile, CronogramaImportReport } from "./importCronogramaPlano.js";

interface SetorBanco {
  setor: string;
  modelo: string;
  servico: string | null;
  dias_semana: string[] | null;
}

/** Mesmo setor com outro código de frequência (ex.: JT10102VJ0001 → JT10101VJ0001). */
const chaveSemFrequencia = (setor: string): string => {
  const p = parseSetor(setor);
  return p ? `${p.sub}${p.turno}${p.servico}${p.mapa}` : setor;
};

/**
 * Importa a planilha "Cronograma Operação" sem reescrever o passado:
 *  - fixos: grava uma vigência a partir da DATA INÍCIO (os dias antigos continuam antes dela);
 *  - escalonados: troca só as datas da vigência em diante;
 *  - setor recodificado: cria o novo código, encerra o antigo e move os módulos;
 *  - setor de um serviço da planilha que sumiu: fica sem programação a partir da vigência;
 *  - serviços que não estão na planilha: intocados.
 */
export async function importarCronogramaOperacao(
  file: CronogramaImportFile,
  opts: { dryRun: boolean; hoje: string },
): Promise<CronogramaImportReport> {
  const parsed = parseCronogramaOperacao(file.buffer);
  const avisos = [...parsed.avisos];
  const inicio = parsed.vigenciaInicio ?? opts.hoje;
  if (!parsed.vigenciaInicio) {
    avisos.push(`Planilha sem DATA INÍCIO: a vigência começa hoje (${inicio}).`);
  }

  const client = await pool.connect();
  try {
    if (!opts.dryRun) await client.query("BEGIN");

    const banco = (
      await client.query<SetorBanco>(`SELECT setor, modelo, servico, dias_semana FROM cronograma_setores`)
    ).rows;
    const porSetor = new Map(banco.map((s) => [s.setor, s]));
    // Na simulação a tabela pode ainda não existir (servidor não reiniciado).
    const temTabela = (await client.query(`SELECT to_regclass('cronograma_vigencias') AS t`)).rows[0]?.t;
    const vigencias = temTabela ? await carregarVigencias(client) : new Map();

    const naPlanilha = new Set([...parsed.fixos, ...parsed.escalonados].map((s) => s.setor));
    const servicosFixos = new Set(parsed.fixos.map((s) => parseSetor(s.setor)!.servico));
    const ausentes = banco.filter(
      (s) => s.modelo === "fixo" && s.servico && servicosFixos.has(s.servico) && !naPlanilha.has(s.setor),
    );
    const ausentePorChave = new Map(ausentes.map((s) => [chaveSemFrequencia(s.setor), s.setor]));

    const recodificados: Array<{ de: string; para: string; modulos: number }> = [];
    for (const f of parsed.fixos) {
      if (porSetor.has(f.setor)) continue;
      const antigo = ausentePorChave.get(chaveSemFrequencia(f.setor));
      if (!antigo) continue;
      const cnt = await client.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM setores_modulos WHERE setor = $1`,
        [antigo],
      );
      recodificados.push({ de: antigo, para: f.setor, modulos: cnt.rows[0]?.c ?? 0 });
    }
    const antigoDe = new Map(recodificados.map((r) => [r.para, r.de]));
    const recodificadosDe = new Set(recodificados.map((r) => r.de));
    const encerrados = ausentes.map((s) => s.setor).filter((s) => !recodificadosDe.has(s)).sort();

    const mudancas: Array<{ setor: string; de: string; para: string }> = [];
    for (const f of parsed.fixos) {
      const origem = antigoDe.get(f.setor) ?? f.setor;
      const atual = porSetor.get(origem);
      if (!atual) continue;
      const antes = diasVigentes(vigencias.get(origem), inicio) ?? atual.dias_semana ?? [];
      const de = rotuloDias(antes);
      const para = rotuloDias(f.diasSemana);
      if (de !== para) mudancas.push({ setor: f.setor, de, para });
    }

    const novos = [...naPlanilha].filter((s) => !porSetor.has(s) && !antigoDe.has(s));
    const datasNovas = parsed.escalonados.flatMap((s) =>
      s.datas.filter((d) => d >= inicio).map((data) => ({ setor: s.setor, data })),
    );
    const antigas = await client.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM cronograma_datas WHERE setor = ANY($1) AND data >= $2::date`,
      [parsed.escalonados.map((s) => s.setor), inicio],
    );
    const datasRemovidas = antigas.rows[0]?.c ?? 0;
    let datasInseridas = 0;

    const intocados = Array.from(
      new Set(banco.filter((s) => !naPlanilha.has(s.setor) && !ausentes.includes(s)).map((s) => s.servico)),
    ).filter(Boolean);
    if (intocados.length) {
      avisos.push(`Serviços fora da planilha, mantidos como estão: ${intocados.sort().join(", ")}.`);
    }

    if (!opts.dryRun) {
      const inserirSetor = async (setor: string, modelo: string, antigo: string | null) => {
        const p = parseSetor(setor)!;
        await client.query(
          `INSERT INTO cronograma_setores
             (setor, modelo, servico, subprefeitura, sub_sigla, frequencia_codigo, turno, local, feira,
              dias_semana, setor_anterior, source_file, updated_at)
           SELECT $1, $2, $3, a.subprefeitura, $4, $5, a.turno, a.local, a.feira, $6, $7, $8, NOW()
             FROM (SELECT 1) AS x
             LEFT JOIN cronograma_setores a ON a.setor = $7
           ON CONFLICT (setor) DO NOTHING`,
          [setor, modelo, p.servico, getSubFromPlano(setor), p.frequencia, modelo === "fixo" ? [] : null, antigo, file.filename],
        );
      };
      for (const f of parsed.fixos) {
        if (!porSetor.has(f.setor)) await inserirSetor(f.setor, "fixo", antigoDe.get(f.setor) ?? null);
      }
      for (const e of parsed.escalonados) {
        if (!porSetor.has(e.setor)) await inserirSetor(e.setor, "escalonado", null);
      }

      const linhas = [
        ...parsed.fixos,
        ...[...encerrados, ...recodificadosDe].map((setor) => ({ setor, diasSemana: [] as string[] })),
      ];
      // Reimportar a mesma planilha corrigida substitui a vigência anterior dela.
      await client.query(`DELETE FROM cronograma_vigencias WHERE source_file = $1 AND setor = ANY($2)`, [
        file.filename,
        linhas.map((l) => l.setor),
      ]);
      await client.query(
        `INSERT INTO cronograma_vigencias (setor, inicio, dias_semana, source_file)
         SELECT x.setor, $2::date, ARRAY(SELECT jsonb_array_elements_text(x.dias)), $3
           FROM jsonb_to_recordset($1::jsonb) AS x(setor text, dias jsonb)
         ON CONFLICT (setor, inicio) DO UPDATE SET
           dias_semana = EXCLUDED.dias_semana, source_file = EXCLUDED.source_file`,
        [JSON.stringify(linhas.map((l) => ({ setor: l.setor, dias: l.diasSemana }))), inicio, file.filename],
      );

      await aplicarVigenciasNosModulos(client, opts.hoje);
      await refreshModuloSelimp(client);

      await client.query(`DELETE FROM cronograma_datas WHERE setor = ANY($1) AND data >= $2::date`, [
        parsed.escalonados.map((s) => s.setor),
        inicio,
      ]);
      const ins = await client.query(
        `INSERT INTO cronograma_datas (setor, data, ano, source_file)
         SELECT x.setor, x.data, EXTRACT(YEAR FROM x.data)::int, $2
           FROM jsonb_to_recordset($1::jsonb) AS x(setor text, data date)
         ON CONFLICT (setor, data) DO NOTHING`,
        [JSON.stringify(datasNovas), file.filename],
      );
      datasInseridas = ins.rowCount ?? 0;

      await client.query("COMMIT");
    }

    return {
      dry_run: opts.dryRun,
      modo_datas: "substituir",
      por_arquivo: [{ arquivo: file.filename, modelo: "operacao", setores: naPlanilha.size }],
      setores_arquivo: naPlanilha.size,
      novos: novos.length,
      atualizados: naPlanilha.size - novos.length - recodificados.length,
      datas_inseridas: datasInseridas,
      datas_removidas: datasRemovidas,
      removidos: [],
      delecao_aplicada: false,
      avisos,
      vigencia_inicio: inicio,
      mudancas,
      recodificados,
      encerrados,
    };
  } catch (err) {
    if (!opts.dryRun) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
