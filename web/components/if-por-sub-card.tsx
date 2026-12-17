"use client"

import Link from "next/link"
import useSWR from "swr"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartMonthNav } from "@/components/chart-month-nav"
import { SUBPREFEITURAS } from "@/constants/sacs"
import { apiService } from "@/lib/api"

interface IfPorSubRow {
  subprefeitura: string
  sem_irregularidades: number
  vistorias_total: number
  if_percentual: number
  media_mesclada?: number | null
  pontuacao_mesclada?: number | null
}

interface IfPorSubCardProps {
  inicio: string
  fim: string
  monthLabel: string
  onPrevMonth: () => void
  onNextMonth: () => void
  disableNextMonth?: boolean
}

/** Cada sub com sua cor: CV verde, JT azul escuro, MG ciano, ST amarelo. */
const SUB_STYLE: Record<string, { bar: string; border: string; text: string; chip: string }> = {
  CV: {
    bar: "rgba(16, 185, 129, 0.7)",
    border: "rgb(16, 185, 129)",
    text: "text-emerald-600 dark:text-emerald-400",
    chip: "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  },
  JT: {
    bar: "rgba(37, 99, 235, 0.7)",
    border: "rgb(37, 99, 235)",
    text: "text-blue-600 dark:text-blue-400",
    chip: "border-blue-600/60 bg-blue-600/15 text-blue-700 dark:text-blue-300",
  },
  MG: {
    bar: "rgba(6, 182, 212, 0.7)",
    border: "rgb(6, 182, 212)",
    text: "text-cyan-600 dark:text-cyan-400",
    chip: "border-cyan-500/60 bg-cyan-500/15 text-cyan-700 dark:text-cyan-300",
  },
  ST: {
    bar: "rgba(245, 158, 11, 0.7)",
    border: "rgb(245, 158, 11)",
    text: "text-amber-600 dark:text-amber-400",
    chip: "border-amber-500/60 bg-amber-500/15 text-amber-700 dark:text-amber-300",
  },
}

const ORDEM = ["CV", "JT", "MG", "ST"]

export function IfPorSubCard({ inicio, fim, monthLabel, onPrevMonth, onNextMonth, disableNextMonth }: IfPorSubCardProps) {
  const { data, isLoading } = useSWR(
    inicio && fim ? `if-por-sub:${inicio}:${fim}` : null,
    () => apiService.getIndicadoresDetalhes(inicio, fim),
    { revalidateOnFocus: false, dedupingInterval: 90 * 1000 }
  )

  const rowsRaw: IfPorSubRow[] = data?.if?.if_por_sub ?? []
  const rows = ORDEM.map(
    (sigla) =>
      rowsRaw.find((r) => r.subprefeitura === sigla) ?? {
        subprefeitura: sigla,
        sem_irregularidades: 0,
        vistorias_total: 0,
        if_percentual: 0,
      }
  )
  const media = rowsRaw[0]?.media_mesclada ?? data?.if?.valor ?? null
  const pontos = rowsRaw[0]?.pontuacao_mesclada ?? data?.if?.pontuacao ?? null
  const totalVistorias = rows.reduce((a, r) => a + r.vistorias_total, 0)

  return (
    <Card className="h-full transition-shadow duration-200 hover:shadow-md">
      <CardHeader className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <CardTitle className="text-lg font-semibold text-amber-500">IF por Subprefeitura</CardTitle>
              <ChartMonthNav label={monthLabel} onPrev={onPrevMonth} onNext={onNextMonth} disableNext={disableNextMonth} />
            </div>
            <CardDescription>Índice de Fiscalização (BFS sem irregularidade) em cada sub</CardDescription>
          </div>
          <Link
            href="/indicadores/explicacao"
            className="text-right text-sm transition-opacity hover:opacity-80"
            title="Ver explicação detalhada do IF"
          >
            <p className="text-muted-foreground">IF do mês</p>
            <p className="text-2xl font-semibold text-foreground">{media != null ? `${Number(media).toFixed(1)}%` : "--"}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {pontos != null ? `${pontos} pts` : "--"} | {totalVistorias} vistorias
            </p>
          </Link>
        </div>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="flex h-64 items-center justify-center text-muted-foreground">Carregando IF...</div>
        ) : totalVistorias === 0 ? (
          <div className="flex h-64 items-center justify-center text-muted-foreground">
            Nenhuma vistoria registrada neste período.
          </div>
        ) : (
          <div className="space-y-4">
            {rows.map((row) => {
              const st = SUB_STYLE[row.subprefeitura] ?? SUB_STYLE.CV
              const label = SUBPREFEITURAS.find((s) => s.code === row.subprefeitura)?.label ?? row.subprefeitura
              const com = Math.max(0, row.vistorias_total - row.sem_irregularidades)
              const temVistoria = row.vistorias_total > 0
              const pct = temVistoria ? Math.max(0, Math.min(100, row.if_percentual)) : 0
              return (
                <div key={row.subprefeitura} className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`rounded-md border px-1.5 py-0.5 text-[11px] font-bold ${st.chip}`}>
                        {row.subprefeitura}
                      </span>
                      <span className="truncate text-sm text-foreground/90">{label}</span>
                    </div>
                    <span className={`font-mono text-base font-semibold tabular-nums ${st.text}`}>
                      {temVistoria ? `${row.if_percentual.toFixed(1)}%` : "—"}
                    </span>
                  </div>
                  <div className="h-3 w-full overflow-hidden rounded-full bg-muted/60">
                    <div
                      className="h-full rounded-full border transition-all"
                      style={{ width: `${pct}%`, backgroundColor: st.bar, borderColor: st.border }}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <span className="text-emerald-600 dark:text-emerald-400">{row.sem_irregularidades} sem irreg.</span>
                    {" · "}
                    <span className="text-rose-500">{com} com irreg.</span>
                    {" · "}
                    {row.vistorias_total} vistorias
                  </p>
                </div>
              )
            })}
          </div>
        )}
        <p className="mt-4 text-xs text-muted-foreground">
          IF final = média das subs com BFS. Sub sem vistoria não entra no divisor.
        </p>
      </CardContent>
    </Card>
  )
}
