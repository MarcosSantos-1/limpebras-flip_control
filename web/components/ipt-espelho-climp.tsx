"use client"

import { useEffect, useMemo, useState } from "react"
import dynamic from "next/dynamic"
import Link from "next/link"
import { useTheme } from "next-themes"
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  LineElement,
  PointElement,
  BarElement,
  Tooltip,
  Legend,
  type ChartOptions,
} from "chart.js"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { apiService, type DdmxResumoServico, type EspelhoPareamentoResponse } from "@/lib/api"

const Line = dynamic(() => import("react-chartjs-2").then((mod) => mod.Line), { ssr: false })
const Bar = dynamic(() => import("react-chartjs-2").then((mod) => mod.Bar), { ssr: false })

ChartJS.register(CategoryScale, LinearScale, LineElement, PointElement, BarElement, Tooltip, Legend)

interface Props {
  inicio: string
  fim: string
  monthLabel: string
}

const pct = (v: number | null | undefined) => (v == null ? "—" : `${v.toFixed(1)}%`)
const media = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null)

/**
 * Resumo do Dashboard: média diária DDMX × CLIMP (espelho) e, no fim, a média
 * por serviço de cada rastreador no período. O detalhe fica no IPT Geral.
 */
export function IptEspelhoClimp({ inicio, fim, monthLabel }: Props) {
  const chave = `${inicio}|${fim}`
  const [resp, setResp] = useState<{ chave: string; data: EspelhoPareamentoResponse | null } | null>(null)
  const [porServico, setPorServico] = useState<{
    chave: string
    ddmx: DdmxResumoServico[]
    climp: DdmxResumoServico[]
  } | null>(null)
  const loading = resp?.chave !== chave
  const data = loading ? null : resp?.data ?? null
  const { resolvedTheme } = useTheme()

  useEffect(() => {
    let cancel = false
    apiService
      .getEspelhoPareamento(inicio, fim)
      .then((r) => !cancel && setResp({ chave, data: r }))
      .catch(() => !cancel && setResp({ chave, data: null }))
    // Média por serviço no período, cada rastreador por conta própria.
    Promise.all([
      apiService.getDdmxSerie(inicio, fim, undefined, "ddmx"),
      apiService.getDdmxSerie(inicio, fim, undefined, "climp"),
    ])
      .then(([d, c]) => !cancel && setPorServico({ chave, ddmx: d.servicos ?? [], climp: c.servicos ?? [] }))
      .catch(() => !cancel && setPorServico({ chave, ddmx: [], climp: [] }))
    return () => {
      cancel = true
    }
  }, [inicio, fim, chave])

  const porDia = useMemo(() => {
    const map = new Map<string, { d: number[]; c: number[] }>()
    for (const p of data?.despachos ?? []) {
      const cur = map.get(p.data) ?? { d: [], c: [] }
      if (p.ddmx != null) cur.d.push(p.ddmx)
      if (p.climp != null) cur.c.push(p.climp)
      map.set(p.data, cur)
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [data])

  const r = data?.resumo
  const isDark = resolvedTheme === "dark"
  const gridColor = isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.08)"
  const tickColor = isDark ? "rgba(255,255,255,0.75)" : "rgba(0,0,0,0.65)"

  const linha = (label: string, valores: Array<number | null>, cor: string, dash?: number[]) => ({
    label,
    data: valores,
    borderColor: cor,
    backgroundColor: cor,
    borderDash: dash,
    tension: 0.3,
    pointRadius: 2,
    spanGaps: true,
  })
  const chartData = {
    labels: porDia.map(([d]) => `${d.slice(8, 10)}/${d.slice(5, 7)}`),
    datasets: [
      linha("CLIMP", porDia.map(([, v]) => media(v.c)), "rgb(245, 158, 11)"),
      linha("DDMX", porDia.map(([, v]) => media(v.d)), "rgb(20, 184, 166)"),
    ],
  }
  const options: ChartOptions<"line"> = {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { position: "top", labels: { color: tickColor, boxWidth: 12 } },
      tooltip: {
        backgroundColor: isDark ? "rgba(0,0,0,0.85)" : "rgba(255,255,255,0.95)",
        titleColor: tickColor,
        bodyColor: tickColor,
        borderColor: gridColor,
        borderWidth: 1,
        padding: 10,
        callbacks: { label: (ctx) => `${ctx.dataset.label}: ${pct(ctx.parsed.y as number | null)}` },
      },
    },
    scales: {
      x: { grid: { display: false }, ticks: { color: tickColor } },
      y: { min: 0, max: 100, grid: { color: gridColor }, ticks: { color: tickColor, callback: (v) => `${v}%` } },
    },
  }

  // Serviços com espelho CLIMP: média do período de cada rastreador.
  const servicosCmp = (() => {
    if (!porServico || porServico.chave !== chave) return []
    const ddmxPor = new Map(porServico.ddmx.map((s) => [s.servico, s.percentual]))
    return porServico.climp
      .filter((s) => s.percentual != null)
      .map((s) => ({ servico: s.servico, climp: s.percentual, ddmx: ddmxPor.get(s.servico) ?? null }))
      .sort((a, b) => (a.climp ?? 0) - (b.climp ?? 0))
  })()
  const mediaGeralClimp = media(servicosCmp.map((s) => s.climp).filter((v): v is number => v != null))
  const mediaGeralDdmx = media(servicosCmp.map((s) => s.ddmx).filter((v): v is number => v != null))
  const barData = {
    labels: servicosCmp.map((s) => s.servico),
    datasets: [
      { label: "CLIMP", data: servicosCmp.map((s) => s.climp), backgroundColor: "rgba(245, 158, 11, 0.75)", borderRadius: 4 },
      { label: "DDMX", data: servicosCmp.map((s) => s.ddmx), backgroundColor: "rgba(20, 184, 166, 0.65)", borderRadius: 4 },
    ],
  }
  const barOptions: ChartOptions<"bar"> = {
    indexAxis: "y",
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { position: "top", labels: { color: tickColor, boxWidth: 12 } },
      tooltip: {
        backgroundColor: isDark ? "rgba(0,0,0,0.85)" : "rgba(255,255,255,0.95)",
        titleColor: tickColor,
        bodyColor: tickColor,
        borderColor: gridColor,
        borderWidth: 1,
        padding: 10,
        callbacks: { label: (ctx) => `${ctx.dataset.label}: ${pct(ctx.parsed.x as number | null)}` },
      },
    },
    scales: {
      x: { min: 0, max: 100, grid: { color: gridColor }, ticks: { color: tickColor, callback: (v) => `${v}%` } },
      y: { grid: { display: false }, ticks: { color: tickColor, font: { size: 11 } } },
    },
  }

  return (
    <Card className="h-full transition-shadow duration-200 hover:shadow-md">
      <CardHeader className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-lg font-semibold text-amber-600 dark:text-amber-400">
            IPT — Espelho CLIMP × DDMX
          </CardTitle>
          <Link href="/ipt" className="text-xs text-muted-foreground hover:text-foreground hover:underline">
            Detalhe no IPT Geral →
          </Link>
        </div>
        <CardDescription>
          {monthLabel} · média diária por despacho dos dois rastreadores (light e varrição).
        </CardDescription>
        {r && (
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
            <span>
              CLIMP: <span className="font-semibold text-amber-600 dark:text-amber-400">{pct(r.mediaClimp)}</span>
            </span>
            <span>
              DDMX: <span className="font-semibold text-teal-600 dark:text-teal-400">{pct(r.mediaDdmx)}</span>
            </span>
            <span>
              CLIMP maior em <span className="font-semibold text-foreground">{r.climpMaior}</span> · DDMX maior em{" "}
              <span className="font-semibold text-foreground">{r.ddmxMaior}</span>
            </span>
          </div>
        )}
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="flex h-56 items-center justify-center text-sm text-muted-foreground">Carregando gráfico...</div>
        ) : porDia.length === 0 ? (
          <div className="flex h-56 items-center justify-center text-sm text-muted-foreground">
            Sem espelho CLIMP neste período.
          </div>
        ) : (
          <div className="h-56">
            <Line data={chartData} options={options} />
          </div>
        )}
        {servicosCmp.length > 0 && (
          <div className="mt-6 border-t pt-4">
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-sm font-semibold">Média por serviço no período</p>
              <p className="text-sm text-muted-foreground">
                Média geral dos serviços: CLIMP{" "}
                <span className="font-semibold text-amber-600 dark:text-amber-400">{pct(mediaGeralClimp)}</span> · DDMX{" "}
                <span className="font-semibold text-teal-600 dark:text-teal-400">{pct(mediaGeralDdmx)}</span>
              </p>
            </div>
            <p className="mb-3 text-xs text-muted-foreground">
              Cada rastreador no período todo; o espelho CLIMP só começou no meio do mês, então a comparação mostra a discrepância, não um empate justo.
            </p>
            <div style={{ height: Math.max(220, servicosCmp.length * 44) }}>
              <Bar data={barData} options={barOptions} />
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
