"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/motion-ui/motion-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Switch } from "@/components/ui/switch"
import { apiService } from "@/lib/api"
import { descontoADC, pontuacaoIptDoPercentual, VALOR_MENSAL_CONTRATO } from "@/lib/adc-utils"
import { useAuth } from "@/lib/auth"
import { endOfMonth, format, startOfMonth } from "date-fns"
import { ptBR } from "date-fns/locale"
import { Calendar, Info, Sparkles, PencilLine } from "lucide-react"
import { cn } from "@/lib/utils"

interface AdcOverrideModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialMes?: Date
  onSuccess?: () => void
}

type ModoEntrada = "por_indicador" | "total"
type IptModo = "percentual" | "pontos"
type IndKey = "ird" | "ia" | "if"

type AutoSnapshot = {
  ird: number
  ia: number
  if: number
  ipt: number
  total: number
  iaPercentual?: number
  ifPercentual?: number
  iptPercentual?: number
}

const INDICADORES: Array<{ key: IndKey; label: string; nome: string; max: number; accent: string }> = [
  { key: "ia", label: "IA", nome: "Atendimento", max: 20, accent: "from-blue-500/20 to-cyan-500/5" },
  { key: "ird", label: "IRD", nome: "Reclamações / domicílio", max: 20, accent: "from-emerald-500/20 to-teal-500/5" },
  { key: "if", label: "IF", nome: "Fiscalização", max: 20, accent: "from-amber-500/20 to-orange-500/5" },
]

const fmtPts = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1))

export function AdcOverrideModal({ open, onOpenChange, initialMes, onSuccess }: AdcOverrideModalProps) {
  const { user } = useAuth()
  const isHost = user?.role === "host"
  const monthInputRef = useRef<HTMLInputElement>(null)

  const [mes, setMes] = useState("")
  const [modoEntrada, setModoEntrada] = useState<ModoEntrada>("por_indicador")
  const [manual, setManual] = useState<Record<IndKey | "ipt", boolean>>({ ird: false, ia: false, if: false, ipt: false })
  const [valores, setValores] = useState<Record<IndKey, string>>({ ird: "0", ia: "0", if: "0" })
  const [iptModo, setIptModo] = useState<IptModo>("percentual")
  const [iptPercentual, setIptPercentual] = useState("70")
  const [iptPontos, setIptPontos] = useState("0")
  const [adcTotalInput, setAdcTotalInput] = useState("0")
  const [observacao, setObservacao] = useState("")
  const [autoSnapshot, setAutoSnapshot] = useState<AutoSnapshot | null>(null)
  const [carregando, setCarregando] = useState(false)
  const [salvando, setSalvando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)

  const desabilitado = !isHost || carregando || salvando

  const anoMes = useMemo(() => {
    if (!mes) return null
    const [y, m] = mes.split("-").map(Number)
    if (!y || !m) return null
    return { ano: y, mes: m }
  }, [mes])

  const mesLabel = useMemo(() => {
    if (!anoMes) return "—"
    const d = new Date(anoMes.ano, anoMes.mes - 1, 1)
    const raw = format(d, "MMMM yyyy", { locale: ptBR })
    return raw.charAt(0).toUpperCase() + raw.slice(1)
  }, [anoMes])

  /** Pontos efetivos de cada indicador (manual quando marcado, senão automático). */
  const efetivo = useMemo(() => {
    const auto = autoSnapshot
    const pts = (k: IndKey) => (manual[k] ? Number(valores[k]) || 0 : (auto?.[k] ?? 0))
    const ipt = manual.ipt
      ? iptModo === "percentual"
        ? pontuacaoIptDoPercentual(Number(iptPercentual) || 0)
        : Number(iptPontos) || 0
      : (auto?.ipt ?? 0)
    return { ird: pts("ird"), ia: pts("ia"), if: pts("if"), ipt }
  }, [autoSnapshot, manual, valores, iptModo, iptPercentual, iptPontos])

  const adcTotalPreview = useMemo(() => {
    if (modoEntrada === "total") return Number(adcTotalInput) || 0
    return efetivo.ird + efetivo.ia + efetivo.if + efetivo.ipt
  }, [modoEntrada, adcTotalInput, efetivo])

  const algumManual = modoEntrada === "total" || manual.ird || manual.ia || manual.if || manual.ipt

  const descontoInfo = useMemo(() => descontoADC(adcTotalPreview), [adcTotalPreview])
  const glosaPreview = useMemo(
    () => (VALOR_MENSAL_CONTRATO * (100 - descontoInfo.percentual)) / 100,
    [descontoInfo.percentual]
  )

  const openNativeMonthPicker = () => {
    const el = monthInputRef.current
    if (!el) return
    const withPicker = el as HTMLInputElement & { showPicker?: () => void }
    if (typeof withPicker.showPicker === "function") {
      try {
        withPicker.showPicker()
        return
      } catch {
        // fallback
      }
    }
    el.focus()
    el.click()
  }

  useEffect(() => {
    if (!open) return
    const mesStr = initialMes ? format(initialMes, "yyyy-MM") : format(new Date(), "yyyy-MM")
    setMes(mesStr)
    setErro(null)
  }, [open, initialMes])

  useEffect(() => {
    if (!open || !anoMes) return
    let cancelled = false

    const inicio = format(startOfMonth(new Date(anoMes.ano, anoMes.mes - 1, 1)), "yyyy-MM-dd")
    const fim = format(endOfMonth(new Date(anoMes.ano, anoMes.mes - 1, 1)), "yyyy-MM-dd")

    ;(async () => {
      setCarregando(true)
      try {
        const [override, auto] = await Promise.all([
          apiService.getAdcOverride(anoMes.ano, anoMes.mes),
          apiService.calcularADC(inicio, fim),
        ])
        if (cancelled) return

        const autoData: AutoSnapshot = {
          ird: Math.min(Number(auto.ird?.pontuacao ?? 0), 20),
          ia: Math.min(Number(auto.ia?.pontuacao ?? 0), 20),
          if: Math.min(Number(auto.if?.pontuacao ?? 0), 20),
          ipt: Number(auto.ipt?.pontuacao ?? 0),
          total: Number(auto.pontuacao_total ?? auto.total ?? 0),
          iaPercentual: auto.ia?.percentual ?? auto.ia?.valor,
          ifPercentual: auto.if?.percentual ?? auto.if?.valor,
          iptPercentual: auto.ipt?.percentual ?? auto.ipt?.valor,
        }
        setAutoSnapshot(autoData)

        const base = {
          ird: String(autoData.ird),
          ia: String(autoData.ia),
          if: String(autoData.if),
        }
        setAdcTotalInput(String(autoData.total))
        setIptPontos(String(autoData.ipt))
        setIptPercentual(autoData.iptPercentual ? String(Number(autoData.iptPercentual).toFixed(1)) : "70")

        if (override.ativo) {
          setObservacao(override.observacao ?? "")
          if (override.modo === "total") {
            setModoEntrada("total")
            setManual({ ird: false, ia: false, if: false, ipt: false })
            setValores(base)
            setAdcTotalInput(String(override.adc_total ?? autoData.total))
          } else {
            setModoEntrada("por_indicador")
            setManual({
              ird: override.pontuacao_ird != null,
              ia: override.pontuacao_ia != null,
              if: override.pontuacao_if != null,
              ipt: override.percentual_ipt != null || override.pontuacao_ipt != null,
            })
            setValores({
              ird: String(override.pontuacao_ird ?? base.ird),
              ia: String(override.pontuacao_ia ?? base.ia),
              if: String(override.pontuacao_if ?? base.if),
            })
            if (override.percentual_ipt != null) {
              setIptModo("percentual")
              setIptPercentual(String(override.percentual_ipt))
            } else if (override.pontuacao_ipt != null) {
              setIptModo("pontos")
              setIptPontos(String(override.pontuacao_ipt))
            }
          }
        } else {
          setModoEntrada("por_indicador")
          setManual({ ird: false, ia: false, if: false, ipt: false })
          setValores(base)
          setObservacao("")
        }
      } catch {
        if (!cancelled) setErro("Não foi possível carregar os dados do mês.")
      } finally {
        if (!cancelled) setCarregando(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [open, anoMes?.ano, anoMes?.mes])

  const toggleManual = (key: IndKey | "ipt", checked: boolean) => {
    setManual((prev) => ({ ...prev, [key]: checked }))
    // ao ligar, começa com o valor automático atual como ponto de partida
    if (checked && autoSnapshot && key !== "ipt") {
      setValores((prev) => ({ ...prev, [key]: String(autoSnapshot[key]) }))
    }
  }

  const handleSalvar = async () => {
    if (!isHost) return
    if (!anoMes) {
      setErro("Selecione um mês válido.")
      return
    }

    try {
      setSalvando(true)
      setErro(null)
      const obs = observacao.trim()

      if (modoEntrada === "total") {
        const total = Number(adcTotalInput)
        if (!Number.isFinite(total) || total < 0 || total > 100) {
          setErro("ADC total deve estar entre 0 e 100.")
          return
        }
        if (!obs) {
          setErro("Informe o texto de observação para o ADC total manual.")
          return
        }
        await apiService.saveAdcOverride({
          ano: anoMes.ano,
          mes: anoMes.mes,
          modo: "total",
          adc_total: total,
          observacao: obs,
        })
      } else if (!algumManual) {
        await apiService.deleteAdcOverride(anoMes.ano, anoMes.mes)
      } else {
        for (const ind of INDICADORES) {
          const v = Number(valores[ind.key])
          if (manual[ind.key] && (!Number.isFinite(v) || v < 0 || v > ind.max)) {
            setErro(`${ind.label} deve estar entre 0 e ${ind.max}.`)
            return
          }
        }
        if (manual.ipt) {
          const v = Number(iptModo === "percentual" ? iptPercentual : iptPontos)
          const max = iptModo === "percentual" ? 100 : 40
          if (!Number.isFinite(v) || v < 0 || v > max) {
            setErro(`IPT deve estar entre 0 e ${max}${iptModo === "percentual" ? "%" : " pts"}.`)
            return
          }
        }
        await apiService.saveAdcOverride({
          ano: anoMes.ano,
          mes: anoMes.mes,
          modo: "por_indicador",
          pontuacao_ird: manual.ird ? Number(valores.ird) : null,
          pontuacao_ia: manual.ia ? Number(valores.ia) : null,
          pontuacao_if: manual.if ? Number(valores.if) : null,
          pontuacao_ipt: manual.ipt && iptModo === "pontos" ? Number(iptPontos) : null,
          percentual_ipt: manual.ipt && iptModo === "percentual" ? Number(iptPercentual) : null,
          observacao: obs,
        })
      }

      onOpenChange(false)
      onSuccess?.()
    } catch (error: unknown) {
      const err = error as { response?: { data?: { detail?: string } }; message?: string }
      setErro(err.response?.data?.detail || err.message || "Erro ao salvar configuração.")
    } finally {
      setSalvando(false)
    }
  }

  const statusChip = (ativo: boolean) => (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
        ativo ? "bg-amber-500/15 text-amber-500" : "bg-emerald-500/10 text-emerald-500"
      )}
    >
      {ativo ? <PencilLine className="h-3 w-3" /> : <Sparkles className="h-3 w-3" />}
      {ativo ? "Manual" : "Automático"}
    </span>
  )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[640px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Configuração ADC mensal</DialogTitle>
          <DialogDescription>
            Ajuste só o que precisa: cada indicador pode ficar automático ou receber um valor manual.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 py-1">
          {/* Mês + modo */}
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-[200px] flex-1 space-y-1.5">
              <Label id="adc-override-mes-lbl" className="text-xs uppercase tracking-wide text-muted-foreground">
                Mês de referência
              </Label>
              <div
                className={cn(
                  "flex h-10 w-full cursor-pointer items-center gap-2 rounded-lg bg-muted/40 px-3 text-sm font-medium transition-colors",
                  "hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  carregando || salvando ? "pointer-events-none opacity-60" : ""
                )}
                role="button"
                tabIndex={0}
                aria-labelledby="adc-override-mes-lbl"
                onClick={openNativeMonthPicker}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault()
                    openNativeMonthPicker()
                  }
                }}
              >
                <Calendar className="h-4 w-4 shrink-0 text-primary/80" />
                <span className="truncate">{mesLabel}</span>
                <input
                  ref={monthInputRef}
                  type="month"
                  value={mes}
                  max={format(new Date(), "yyyy-MM")}
                  tabIndex={-1}
                  className="sr-only"
                  onChange={(e) => {
                    const val = e.target.value
                    if (val) setMes(val)
                  }}
                />
              </div>
            </div>

            <div className="inline-flex rounded-lg bg-muted/40 p-1 text-sm">
              {(
                [
                  { v: "por_indicador", l: "Por indicador" },
                  { v: "total", l: "ADC total" },
                ] as const
              ).map(({ v, l }) => (
                <button
                  key={v}
                  type="button"
                  disabled={desabilitado}
                  onClick={() => setModoEntrada(v)}
                  className={cn(
                    "rounded-md px-3 py-1.5 font-medium transition-colors disabled:opacity-60",
                    modoEntrada === v ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {l}
                </button>
              ))}
            </div>
          </div>

          {modoEntrada === "por_indicador" ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {INDICADORES.map((ind) => {
                const ativo = manual[ind.key]
                const auto = autoSnapshot?.[ind.key]
                const pct = ind.key === "ia" ? autoSnapshot?.iaPercentual : ind.key === "if" ? autoSnapshot?.ifPercentual : undefined
                return (
                  <div
                    key={ind.key}
                    className={cn(
                      "rounded-xl bg-linear-to-br p-3.5 transition-all",
                      ind.accent,
                      ativo ? "ring-1 ring-amber-500/50" : "ring-1 ring-border/40"
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="text-sm font-bold">{ind.label}</p>
                        <p className="text-[11px] text-muted-foreground">{ind.nome}</p>
                      </div>
                      <Switch
                        checked={ativo}
                        onCheckedChange={(c) => toggleManual(ind.key, c)}
                        disabled={desabilitado}
                        aria-label={`Valor manual para ${ind.label}`}
                      />
                    </div>
                    <div className="mt-3 flex items-end justify-between gap-2">
                      {ativo ? (
                        <div className="flex items-center gap-2">
                          <Input
                            type="number"
                            min={0}
                            max={ind.max}
                            step={0.1}
                            value={valores[ind.key]}
                            onChange={(e) => setValores((p) => ({ ...p, [ind.key]: e.target.value }))}
                            disabled={desabilitado}
                            className="h-9 w-24 bg-background/70 text-base font-semibold"
                          />
                          <span className="text-xs text-muted-foreground">/ {ind.max} pts</span>
                        </div>
                      ) : (
                        <div>
                          <p className="text-2xl font-bold tabular-nums">
                            {auto != null ? fmtPts(auto) : "—"}
                            <span className="ml-1 text-xs font-normal text-muted-foreground">pts</span>
                          </p>
                          {pct != null && (
                            <p className="text-[11px] text-muted-foreground">{Number(pct).toFixed(1)}%</p>
                          )}
                        </div>
                      )}
                      {statusChip(ativo)}
                    </div>
                  </div>
                )
              })}

              {/* IPT — ocupa a linha toda */}
              <div
                className={cn(
                  "rounded-xl bg-linear-to-br from-violet-500/20 to-fuchsia-500/5 p-3.5 transition-all sm:col-span-2",
                  manual.ipt ? "ring-1 ring-amber-500/50" : "ring-1 ring-border/40"
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-bold">IPT</p>
                    <p className="text-[11px] text-muted-foreground">Plano de trabalho · informe o percentual ou os pontos</p>
                  </div>
                  <Switch
                    checked={manual.ipt}
                    onCheckedChange={(c) => toggleManual("ipt", c)}
                    disabled={desabilitado}
                    aria-label="Valor manual para IPT"
                  />
                </div>
                <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
                  {manual.ipt ? (
                    <div className="flex flex-wrap items-center gap-3">
                      <div className="inline-flex rounded-lg bg-background/60 p-0.5 text-xs">
                        {(
                          [
                            { v: "percentual", l: "Percentual %" },
                            { v: "pontos", l: "Pontos" },
                          ] as const
                        ).map(({ v, l }) => (
                          <button
                            key={v}
                            type="button"
                            disabled={desabilitado}
                            onClick={() => setIptModo(v)}
                            className={cn(
                              "rounded-md px-2.5 py-1 font-medium transition-colors",
                              iptModo === v ? "bg-background shadow-sm" : "text-muted-foreground"
                            )}
                          >
                            {l}
                          </button>
                        ))}
                      </div>
                      <div className="flex items-center gap-2">
                        <Input
                          type="number"
                          min={0}
                          max={iptModo === "percentual" ? 100 : 40}
                          step={0.1}
                          value={iptModo === "percentual" ? iptPercentual : iptPontos}
                          onChange={(e) =>
                            iptModo === "percentual" ? setIptPercentual(e.target.value) : setIptPontos(e.target.value)
                          }
                          disabled={desabilitado}
                          className="h-9 w-24 bg-background/70 text-base font-semibold"
                        />
                        <span className="text-xs text-muted-foreground">
                          {iptModo === "percentual" ? `% → ${efetivo.ipt} pts (de 40)` : "/ 40 pts"}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <p className="text-2xl font-bold tabular-nums">
                        {autoSnapshot ? fmtPts(autoSnapshot.ipt) : "—"}
                        <span className="ml-1 text-xs font-normal text-muted-foreground">pts</span>
                      </p>
                      {autoSnapshot?.iptPercentual != null && (
                        <p className="text-[11px] text-muted-foreground">
                          {Number(autoSnapshot.iptPercentual).toFixed(1)}%
                        </p>
                      )}
                    </div>
                  )}
                  {statusChip(manual.ipt)}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-2 rounded-xl bg-muted/30 p-3.5">
              <Label htmlFor="adc-total" className="text-sm text-muted-foreground">
                ADC total <span className="font-normal opacity-80">(0–100 pts)</span>
              </Label>
              <Input
                id="adc-total"
                type="number"
                min={0}
                max={100}
                step={0.1}
                value={adcTotalInput}
                onChange={(e) => setAdcTotalInput(e.target.value)}
                disabled={desabilitado}
                className="h-10 max-w-[160px] bg-background/70 text-base font-semibold"
              />
              {autoSnapshot && isHost && (
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto justify-start px-0 text-xs text-muted-foreground"
                  onClick={() => setAdcTotalInput(String(autoSnapshot.total))}
                >
                  Usar total automático ({autoSnapshot.total.toFixed(1)} pts)
                </Button>
              )}
              <p className="text-[11px] text-muted-foreground">
                No modo ADC total os quatro cards do dashboard exibem o alerta de valor manual.
              </p>
            </div>
          )}

          {/* Observação */}
          {algumManual && (
            <div className="space-y-1.5">
              <Label htmlFor="observacao" className="text-sm text-muted-foreground">
                Observação {modoEntrada === "total" ? "(obrigatória)" : "(opcional — aparece no tooltip)"}
              </Label>
              <Textarea
                id="observacao"
                value={observacao}
                onChange={(e) => setObservacao(e.target.value)}
                placeholder="Ex.: Valor oficial informado pela SELIMP"
                rows={2}
                disabled={desabilitado}
                className="min-h-[60px] resize-y bg-background"
              />
            </div>
          )}

          {/* Resultado */}
          <div className="rounded-xl bg-linear-to-br from-primary/10 via-muted/30 to-transparent p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                <Info className="h-3.5 w-3.5" />
                {algumManual ? "Resultado com valores manuais" : "Resultado automático"}
              </div>
              <p className="text-2xl font-bold tabular-nums">
                {adcTotalPreview.toFixed(1)}
                <span className="ml-1 text-sm font-normal text-muted-foreground">/ 100 pts</span>
              </p>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-linear-to-r from-primary to-cyan-400 transition-all"
                style={{ width: `${Math.min(100, Math.max(0, adcTotalPreview))}%` }}
              />
            </div>
            <div className="mt-3 grid grid-cols-1 gap-1 text-sm sm:grid-cols-2">
              <p>
                <span className="text-muted-foreground">Recebimento: </span>
                <strong>{descontoInfo.percentual.toFixed(1)}%</strong>
              </p>
              <p>
                <span className="text-muted-foreground">Glosa estimada: </span>
                <strong>
                  R${" "}
                  {glosaPreview.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </strong>
              </p>
            </div>
            <p className="mt-1 text-[11px] text-muted-foreground">{descontoInfo.texto}</p>
          </div>

          {!isHost && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              Apenas usuários host podem alterar. Você pode visualizar o estado e os valores automáticos.
            </p>
          )}

          {carregando && <p className="animate-pulse text-xs text-muted-foreground">Carregando dados do mês…</p>}

          {erro && <div className="rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">{erro}</div>}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={salvando}>
            Cancelar
          </Button>
          {isHost && (
            <Button type="button" onClick={handleSalvar} disabled={salvando || carregando}>
              {salvando ? "Salvando..." : algumManual ? "Salvar" : "Manter automático"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
