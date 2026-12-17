"use client"

import { useMemo, useState } from "react"
import useSWR from "swr"
import { format } from "date-fns"
import { ptBR } from "date-fns/locale"
import { Pencil, Plus, Scale, Trash2 } from "lucide-react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/motion-ui/motion-dialog"
import { apiService, type ComparativoAdcMes } from "@/lib/api"
import { useAuth } from "@/lib/auth"

/** Primeiro mês acompanhado no comparativo. */
const INICIO = { ano: 2026, mes: 6 }

const CAMPOS = [
  { key: "adc", label: "ADC total", max: 100 },
  { key: "ipt", label: "IPT", max: 40 },
  { key: "if", label: "IF", max: 20 },
  { key: "ird", label: "IRD", max: 20 },
  { key: "ia", label: "IA", max: 20 },
] as const

type CampoKey = (typeof CAMPOS)[number]["key"]

export interface AdcComparativoLive {
  ano: number
  mes: number
  adc: number
  ipt: number
  if: number
  ird: number
  ia: number
}

interface Props {
  /** Valores calculados pelo dashboard para o mês selecionado (usados como "estimado" quando não há lançamento). */
  live?: AdcComparativoLive | null
  onSaved?: () => void
}

type Form = Record<string, string>

const fmt = (v: number | null | undefined) => (v == null ? "—" : v.toLocaleString("pt-BR", { maximumFractionDigits: 2 }))

function meses(): Array<{ ano: number; mes: number }> {
  const hoje = new Date()
  const out: Array<{ ano: number; mes: number }> = []
  let a = INICIO.ano
  let m = INICIO.mes
  while (a < hoje.getFullYear() || (a === hoje.getFullYear() && m <= hoje.getMonth() + 1)) {
    out.push({ ano: a, mes: m })
    m += 1
    if (m > 12) {
      m = 1
      a += 1
    }
  }
  return out
}

function mesNome(ano: number, mes: number) {
  const raw = format(new Date(ano, mes - 1, 1), "MMM/yy", { locale: ptBR })
  return raw.charAt(0).toUpperCase() + raw.slice(1)
}

export function AdcComparativoCard({ live, onSaved }: Props) {
  const { user } = useAuth()
  const isHost = user?.role === "host"
  const { data, mutate, isLoading } = useSWR("comparativo-adc", () => apiService.getComparativoAdc(), {
    revalidateOnFocus: false,
  })

  const [editing, setEditing] = useState<{ ano: number; mes: number } | null>(null)
  const [form, setForm] = useState<Form>({})
  const [observacao, setObservacao] = useState("")
  const [saving, setSaving] = useState(false)
  const [erro, setErro] = useState<string | null>(null)

  const porMes = useMemo(() => {
    const map = new Map<string, ComparativoAdcMes>()
    for (const it of data?.items ?? []) map.set(`${it.ano}-${it.mes}`, it)
    return map
  }, [data])

  const linhas = useMemo(() => meses().reverse(), [])

  function valor(item: ComparativoAdcMes | undefined, prefixo: "oficial" | "est", k: CampoKey): number | null {
    return (item?.[`${prefixo}_${k}` as keyof ComparativoAdcMes] as number | null | undefined) ?? null
  }

  function abrir(ano: number, mes: number) {
    const item = porMes.get(`${ano}-${mes}`)
    const f: Form = {}
    for (const c of CAMPOS) {
      f[`oficial_${c.key}`] = valor(item, "oficial", c.key)?.toString() ?? ""
      f[`est_${c.key}`] = valor(item, "est", c.key)?.toString() ?? ""
    }
    setForm(f)
    setObservacao(item?.observacao ?? "")
    setErro(null)
    setEditing({ ano, mes })
  }

  function preencherComDashboard() {
    if (!live || !editing || live.ano !== editing.ano || live.mes !== editing.mes) return
    setForm((prev) => {
      const next = { ...prev }
      for (const c of CAMPOS) next[`est_${c.key}`] = String(Number(live[c.key].toFixed(2)))
      return next
    })
  }

  async function salvar() {
    if (!editing) return
    setSaving(true)
    setErro(null)
    try {
      const payload: Record<string, unknown> = { ano: editing.ano, mes: editing.mes, observacao }
      for (const [k, v] of Object.entries(form)) payload[k] = v.trim() === "" ? null : Number(v.replace(",", "."))
      await apiService.saveComparativoAdc(payload as never)
      await mutate()
      onSaved?.()
      setEditing(null)
    } catch (e: unknown) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail
      setErro(detail ?? (e instanceof Error ? e.message : "Falha ao salvar."))
    } finally {
      setSaving(false)
    }
  }

  async function remover() {
    if (!editing) return
    if (!confirm("Remover os lançamentos deste mês?")) return
    setSaving(true)
    try {
      await apiService.deleteComparativoAdc(editing.ano, editing.mes)
      await mutate()
      setEditing(null)
    } catch (e: unknown) {
      setErro(e instanceof Error ? e.message : "Falha ao remover.")
    } finally {
      setSaving(false)
    }
  }

  const liveMatch = live && editing && live.ano === editing.ano && live.mes === editing.mes

  return (
    <>
      <Card className="border-0 bg-linear-to-br from-background to-muted/25 shadow-xl shadow-zinc-900/10">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2 text-xl">
                <Scale className="h-5 w-5 text-violet-500" />
                Comparativo ADC — CLIMP (oficial) × Limpebras (estimado)
              </CardTitle>
              <CardDescription>
                Resultado mensal desde junho/2026. Em cada indicador: <span className="font-semibold text-sky-500">oficial</span>{" "}
                / <span className="font-semibold text-violet-500">nosso</span> (pontos). Lançamentos ficam salvos por mês.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto rounded-xl border border-border/60">
            <table className="w-full min-w-[720px] text-sm">
              <thead>
                <tr className="bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="px-3 py-2 text-left">Mês</th>
                  {CAMPOS.map((c) => (
                    <th key={c.key} className="px-3 py-2 text-center">
                      {c.label}
                      <span className="block text-[10px] normal-case opacity-70">/{c.max}</span>
                    </th>
                  ))}
                  <th className="px-3 py-2 text-center">Δ ADC</th>
                  {isHost && <th className="w-10 px-2 py-2" />}
                </tr>
              </thead>
              <tbody>
                {linhas.map(({ ano, mes }) => {
                  const item = porMes.get(`${ano}-${mes}`)
                  const isLiveMonth = live && live.ano === ano && live.mes === mes
                  const est = (k: CampoKey) => valor(item, "est", k) ?? (isLiveMonth ? Number(live![k].toFixed(2)) : null)
                  const ofiAdc = valor(item, "oficial", "adc")
                  const estAdc = est("adc")
                  const delta = ofiAdc != null && estAdc != null ? estAdc - ofiAdc : null
                  return (
                    <tr key={`${ano}-${mes}`} className="border-t border-border/50 hover:bg-muted/30">
                      <td className="px-3 py-2 font-semibold">{mesNome(ano, mes)}</td>
                      {CAMPOS.map((c) => {
                        const o = valor(item, "oficial", c.key)
                        const e = est(c.key)
                        return (
                          <td key={c.key} className="px-3 py-2 text-center font-mono tabular-nums">
                            <span className="text-sky-500">{fmt(o)}</span>
                            <span className="mx-1 text-muted-foreground">/</span>
                            <span className="text-violet-500">{fmt(e)}</span>
                            {!item && isLiveMonth && c.key === "adc" && (
                              <span className="ml-1 text-[9px] text-muted-foreground" title="Valor calculado no dashboard">
                                ao vivo
                              </span>
                            )}
                          </td>
                        )
                      })}
                      <td
                        className={`px-3 py-2 text-center font-mono font-semibold tabular-nums ${
                          delta == null ? "text-muted-foreground" : delta >= 0 ? "text-emerald-500" : "text-rose-500"
                        }`}
                      >
                        {delta == null ? "—" : `${delta > 0 ? "+" : ""}${delta.toFixed(2)}`}
                      </td>
                      {isHost && (
                        <td className="px-2 py-2 text-center">
                          <button
                            type="button"
                            onClick={() => abrir(ano, mes)}
                            className="inline-flex rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                            title={item ? "Editar lançamento" : "Lançar valores"}
                          >
                            {item ? <Pencil className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
                          </button>
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {isLoading && <p className="mt-2 text-xs text-muted-foreground">Carregando lançamentos...</p>}
          <p className="mt-3 text-xs text-muted-foreground">
            Δ ADC = nosso − oficial. Preencha o oficial quando chegar o e-mail da CLIMP; o nosso pode ser trazido do dashboard.
            {!isHost && " Apenas o usuário host pode lançar valores."}
          </p>
        </CardContent>
      </Card>

      <Dialog open={editing != null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>Comparativo ADC — {editing ? mesNome(editing.ano, editing.mes) : ""}</DialogTitle>
            <DialogDescription>Informe os pontos de cada indicador. Campos vazios ficam como “—”.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-[1fr_1fr_1fr] items-center gap-2 text-sm">
              <span />
              <span className="text-center text-xs font-semibold uppercase text-sky-500">Oficial (CLIMP)</span>
              <span className="text-center text-xs font-semibold uppercase text-violet-500">Nosso (Limpebras)</span>
              {CAMPOS.map((c) => (
                <div key={c.key} className="contents">
                  <Label className="text-sm">
                    {c.label} <span className="text-xs text-muted-foreground">(0–{c.max})</span>
                  </Label>
                  <Input
                    inputMode="decimal"
                    value={form[`oficial_${c.key}`] ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, [`oficial_${c.key}`]: e.target.value }))}
                    className="text-center"
                  />
                  <Input
                    inputMode="decimal"
                    value={form[`est_${c.key}`] ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, [`est_${c.key}`]: e.target.value }))}
                    className="text-center"
                  />
                </div>
              ))}
            </div>
            {liveMatch && (
              <Button type="button" variant="outline" size="sm" onClick={preencherComDashboard}>
                Preencher “nosso” com os valores do dashboard
              </Button>
            )}
            <div className="space-y-1.5">
              <Label className="text-sm">Observação (opcional)</Label>
              <Textarea value={observacao} onChange={(e) => setObservacao(e.target.value)} rows={2} />
            </div>
            {erro && <p className="text-sm text-rose-500">{erro}</p>}
          </div>
          <DialogFooter className="gap-2 sm:justify-between">
            {editing && porMes.has(`${editing.ano}-${editing.mes}`) ? (
              <Button type="button" variant="outline" onClick={remover} disabled={saving} className="gap-1.5 text-rose-500">
                <Trash2 className="h-4 w-4" /> Remover
              </Button>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => setEditing(null)} disabled={saving}>
                Cancelar
              </Button>
              <Button type="button" onClick={salvar} disabled={saving}>
                {saving ? "Salvando..." : "Salvar"}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
