"use client";

import { useMemo, useRef, useState } from "react";
import { MainLayout } from "@/components/layout/main-layout";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { apiService, type AdcOverrideRecord, type EspelhoPareamentoResponse } from "@/lib/api";
import { descontoADC, glosaSimuladaFromTotal, pontuacaoIptDoPercentual } from "@/lib/adc-utils";
import { ManualIndicatorAlert } from "@/components/manual-indicator-badge";
import { endOfMonth, format, startOfMonth } from "date-fns";
import { ptBR } from "date-fns/locale";
import { ArrowRight, Calculator, ChartPie, Sparkles } from "lucide-react";
import { Label } from "@/components/ui/label";
import { DatePicker } from "@/components/ui/date-picker";
import { Button } from "@/components/ui/button";

interface ResultadoIndicadores {
  error?: string;
  ird?: { valor?: number; pontuacao?: number };
  ia?: { percentual?: number; valor?: number; pontuacao?: number };
  if?: { percentual?: number; valor?: number; pontuacao?: number };
  ipt?: { valor?: number; pontuacao?: number };
  ipt_pontuacao?: number;
  pontuacao_total?: number;
  percentual_contrato?: number;
  desconto?: number;
  glosa_real?: number;
}

function parseAnoMesFromPeriodo(periodoInicial: string): { ano: number; mes: number } | null {
  const m = periodoInicial.match(/^(\d{4})-(\d{2})-\d{2}$/);
  if (!m) return null;
  const ano = Number(m[1]);
  const mes = Number(m[2]);
  if (!ano || mes < 1 || mes > 12) return null;
  return { ano, mes };
}

export default function IndicadoresPage() {
  const [calculando, setCalculando] = useState(false);
  const [resultado, setResultado] = useState<ResultadoIndicadores | null>(null);
  const [adcOverride, setAdcOverride] = useState<AdcOverrideRecord | null>(null);
  const [periodoInicial, setPeriodoInicial] = useState(format(startOfMonth(new Date()), "yyyy-MM-dd"));
  const [periodoFinal, setPeriodoFinal] = useState(format(endOfMonth(new Date()), "yyyy-MM-dd"));
  /** Resumo DDMX × espelho CLIMP do período (referência para o IPT). */
  const [espelho, setEspelho] = useState<EspelhoPareamentoResponse["resumo"] | null>(null);
  const [mesFiltro, setMesFiltro] = useState(format(new Date(), "yyyy-MM"));
  const monthInputRef = useRef<HTMLInputElement>(null);

  const openNativeMonthPicker = () => {
    const el = monthInputRef.current;
    if (!el) return;
    const withPicker = el as HTMLInputElement & { showPicker?: () => void };
    if (typeof withPicker.showPicker === "function") {
      try {
        withPicker.showPicker();
        return;
      } catch {
        // alguns browsers só permitem showPicker após gesto do usuário (clique já conta)
      }
    }
    el.focus();
    el.click();
  };

  const mesFiltroLabel = useMemo(() => {
    const [y, m] = mesFiltro.split("-").map(Number);
    if (!y || !m) return "—";
    const d = new Date(y, m - 1, 1);
    const raw = format(d, "MMMM yyyy", { locale: ptBR });
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }, [mesFiltro]);

  const syncMesFromYmd = (value: string) => {
    if (!value) return;
    const m = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return;
    setMesFiltro(`${m[1]}-${m[2]}`);
  };

  const calcularADC = async () => {
    try {
      setCalculando(true);
      setResultado(null);
      setAdcOverride(null);

      const anoMes = parseAnoMesFromPeriodo(periodoInicial);
      const [data, override] = await Promise.all([
        apiService.calcularADC(periodoInicial, periodoFinal),
        anoMes ? apiService.getAdcOverride(anoMes.ano, anoMes.mes) : Promise.resolve({ ativo: false }),
      ]);

      setResultado(data);
      setAdcOverride(override.ativo ? override : null);
      apiService
        .getEspelhoPareamento(periodoInicial, periodoFinal)
        .then((r) => setEspelho(r.despachos.length ? r.resumo : null))
        .catch(() => setEspelho(null));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : "Erro ao calcular ADC";
      console.error("Erro ao calcular ADC:", error);
      setResultado({ error: message });
      setAdcOverride(null);
    } finally {
      setCalculando(false);
    }
  };

  const exibicao = useMemo(() => {
    if (!resultado || resultado.error) return null;

    const base = resultado;
    if (!adcOverride?.ativo) {
      return {
        ...base,
        manualAtivo: false as const,
        manualPorIndicador: { ird: false, ia: false, if: false, ipt: false },
        adcTotalManual: false,
        observacao: "",
      };
    }

    const observacao = adcOverride.observacao ?? "";

    if (adcOverride.modo === "total") {
      const total = adcOverride.adc_total ?? 0;
      const descontoInfo = descontoADC(total);
      const glosa = glosaSimuladaFromTotal(total);
      return {
        ...base,
        manualAtivo: true as const,
        manualPorIndicador: { ird: false, ia: false, if: false, ipt: false },
        adcTotalManual: true,
        observacao,
        pontuacao_total: total,
        percentual_contrato: descontoInfo.percentual,
        desconto: 100 - descontoInfo.percentual,
        glosa_real: glosa,
      };
    }

    const pontIrd = adcOverride.pontuacao_ird ?? base.ird?.pontuacao ?? 0;
    const pontIa = adcOverride.pontuacao_ia ?? base.ia?.pontuacao ?? 0;
    const pontIf = adcOverride.pontuacao_if ?? base.if?.pontuacao ?? 0;
    const iptManualPct = adcOverride.percentual_ipt != null;
    const iptManual = iptManualPct || adcOverride.pontuacao_ipt != null;
    const pontIpt = iptManualPct
      ? pontuacaoIptDoPercentual(adcOverride.percentual_ipt as number)
      : (adcOverride.pontuacao_ipt ?? base.ipt?.pontuacao ?? base.ipt_pontuacao ?? 0);
    const total = pontIrd + pontIa + pontIf + pontIpt;
    const descontoInfo = descontoADC(total);
    const glosa = glosaSimuladaFromTotal(total);

    return {
      ...base,
      manualAtivo: true as const,
      manualPorIndicador: {
        ird: adcOverride.pontuacao_ird != null,
        ia: adcOverride.pontuacao_ia != null,
        if: adcOverride.pontuacao_if != null,
        ipt: iptManual,
      },
      adcTotalManual: true,
      observacao,
      ird: { ...base.ird, pontuacao: pontIrd },
      ia: { ...base.ia, pontuacao: pontIa },
      if: { ...base.if, pontuacao: pontIf },
      ipt: base.ipt
        ? { ...base.ipt, pontuacao: pontIpt, ...(iptManualPct ? { valor: adcOverride.percentual_ipt as number } : {}) }
        : { pontuacao: pontIpt, valor: iptManualPct ? (adcOverride.percentual_ipt as number) : 0 },
      ipt_pontuacao: pontIpt,
      pontuacao_total: total,
      percentual_contrato: descontoInfo.percentual,
      desconto: 100 - descontoInfo.percentual,
      glosa_real: glosa,
    };
  }, [resultado, adcOverride]);

  return (
    <MainLayout>
      <div className="space-y-8">
        <div className="relative overflow-hidden rounded-2xl bg-linear-to-br from-emerald-600 via-emerald-700 to-teal-800 p-8 shadow-xl shadow-emerald-900/35 dark:bg-linear-to-br dark:from-emerald-800 dark:via-emerald-900 dark:to-teal-950 dark:shadow-2xl dark:shadow-black/45">
          <div className="relative flex flex-col gap-6 lg:flex-row lg:items-start lg:justify-between">
            <div className="flex min-w-0 flex-1 flex-col gap-4 sm:flex-row sm:items-start sm:gap-6">
              <div
                className="flex h-22 w-22 shrink-0 items-center justify-center rounded-2xl bg-teal-950 shadow-lg dark:bg-teal-950"
                aria-hidden
              >
                <ChartPie className="h-11 w-11 text-white" strokeWidth={1.5} />
              </div>
              <div className="min-w-0">
                <h1 className="text-4xl font-bold tracking-tight text-white">Indicadores</h1>
                <p className="mt-3 max-w-2xl text-lg text-emerald-50">
                  Cálculo e visualização dos indicadores ADC (Avaliação de Desempenho da Contratada).
                </p>
              </div>
            </div>
            <div className="flex shrink-0 flex-col gap-2 sm:min-w-[min(100%,260px)]">
              <a
                href="/indicadores/explicacao"
                className="group flex items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-white px-5 py-3 text-sm font-semibold text-emerald-800 shadow-lg transition-all hover:-translate-y-0.5 hover:bg-emerald-50 hover:shadow-xl"
              >
                <Sparkles className="h-4 w-4 shrink-0 text-emerald-600" />
                <span>Ver Explicação Detalhada</span>
                <ArrowRight className="h-4 w-4 shrink-0 transition-transform group-hover:translate-x-0.5" />
              </a>
              <a
                href="/indicadores/simulador"
                className="group flex items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-linear-to-r from-red-600 to-rose-600 px-5 py-3 text-sm font-semibold text-white shadow-lg transition-all hover:-translate-y-0.5 hover:from-red-500 hover:to-rose-500 hover:shadow-xl"
              >
                <Calculator className="h-4 w-4 shrink-0" />
                <span>Simulador ADC</span>
                <ArrowRight className="h-4 w-4 shrink-0 transition-transform group-hover:translate-x-0.5" />
              </a>
            </div>
          </div>
        </div>

        <Card className="hover:shadow-md transition-shadow duration-200 border-l-4 border-l-emerald-500">
          <CardHeader>
            <CardTitle>Calcular ADC</CardTitle>
            <CardDescription>
              Calcule o ADC completo para um período específico
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-4 mb-4">
              <div className="flex flex-wrap items-end gap-3 p-3 rounded-lg bg-muted/30 border border-border">
                <div className="space-y-1.5 min-w-[200px] max-w-[min(100%,280px)]">
                  <Label
                    id="indicadores-mes-filtro-lbl"
                    className="text-sm text-muted-foreground cursor-pointer select-none"
                    onClick={(e) => {
                      e.preventDefault();
                      openNativeMonthPicker();
                    }}
                  >
                    Filtrar por mês
                  </Label>
                  {/* Input nativo invisível; clique na área chama showPicker() (readOnly/opacity-0 falham em vários browsers) */}
                  <div
                    className="flex h-9 w-full cursor-pointer items-center rounded-md border border-input bg-background px-3 text-sm shadow-sm outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    role="button"
                    tabIndex={0}
                    aria-labelledby="indicadores-mes-filtro-lbl"
                    onClick={(e) => {
                      e.preventDefault();
                      openNativeMonthPicker();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openNativeMonthPicker();
                      }
                    }}
                  >
                    <span className="truncate text-foreground">{mesFiltroLabel}</span>
                    <input
                      ref={monthInputRef}
                      id="indicadores-mes-filtro"
                      type="month"
                      value={mesFiltro}
                      max={format(new Date(), "yyyy-MM")}
                      tabIndex={-1}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (!val) return;
                        setMesFiltro(val);
                        const [y, m] = val.split("-").map(Number);
                        const inicio = startOfMonth(new Date(y, m - 1, 1));
                        const fim = endOfMonth(inicio);
                        setPeriodoInicial(format(inicio, "yyyy-MM-dd"));
                        setPeriodoFinal(format(fim, "yyyy-MM-dd"));
                      }}
                      className="sr-only"
                    />
                  </div>
                </div>
                <span className="text-xs text-muted-foreground pb-1">
                  Define período inicial e final do mês selecionado
                </span>
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-4 items-end">
              <div className="space-y-2">
                <Label className="text-sm text-muted-foreground">Período Inicial</Label>
                <DatePicker
                  value={periodoInicial}
                  onChange={(value) => {
                    setPeriodoInicial(value);
                    syncMesFromYmd(value);
                  }}
                  placeholder="Selecionar início"
                />
              </div>
              <div className="space-y-2">
                <Label className="text-sm text-muted-foreground">Período Final</Label>
                <DatePicker
                  value={periodoFinal}
                  onChange={(value) => {
                    setPeriodoFinal(value);
                    syncMesFromYmd(value);
                  }}
                  placeholder="Selecionar fim"
                />
              </div>
              <div>
                <Button
                  onClick={calcularADC}
                  disabled={calculando}
                  className="w-full bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {calculando ? (
                    <span className="flex items-center justify-center gap-2">
                      <div className="h-4 w-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      Calculando...
                    </span>
                  ) : (
                    "Calcular ADC"
                  )}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>

        {resultado && (
          <Card className="animate-in fade-in slide-in-from-bottom-4 duration-500 border-none shadow-lg bg-background/50 backdrop-blur-sm">
            <CardContent className="p-6">
              {resultado.error ? (
              <div className="p-4 bg-red-50/50 dark:bg-red-900/10 border border-red-200/50 dark:border-red-800/30 rounded-lg flex items-center gap-3 text-red-600 dark:text-red-400">
                <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="lucide lucide-alert-triangle"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>
                <span className="font-medium">{resultado.error}</span>
              </div>
            ) : exibicao && (
              <div className="space-y-8">
                <div className="flex flex-wrap items-center gap-3 pb-4 border-b border-border">
                  <h3 className="text-xl font-bold text-foreground">Resultado do ADC</h3>
                  <span className="px-3 py-1 rounded-full bg-emerald-100/50 dark:bg-emerald-900/20 text-emerald-700 dark:text-emerald-400 text-xs font-bold border border-emerald-200 dark:border-emerald-800/50">
                    FINALIZADO
                  </span>
                  {exibicao.manualAtivo && (
                    <span className="px-3 py-1 rounded-full bg-amber-500/10 text-amber-700 dark:text-amber-300 text-xs font-semibold">
                      Override manual ativo
                    </span>
                  )}
                </div>
                
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
                  <div className="bg-card p-5 rounded-xl border border-border hover:border-emerald-500/30 transition-colors shadow-sm group">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-600 dark:text-emerald-400 uppercase tracking-wider mb-2">
                      IRD
                      {exibicao.manualPorIndicador.ird && (
                        <ManualIndicatorAlert observacao={exibicao.observacao} />
                      )}
                    </div>
                    {exibicao.manualPorIndicador.ird ? (
                      <div className="text-3xl font-bold text-foreground">{exibicao.ird?.pontuacao ?? 0}</div>
                    ) : (
                      <div className="text-3xl font-bold text-foreground group-hover:scale-105 transition-transform origin-left">{exibicao.ird?.valor?.toFixed(3)}</div>
                    )}
                    <div className="text-sm text-muted-foreground mt-1 font-medium">
                      {exibicao.ird?.pontuacao} pontos
                      {exibicao.manualPorIndicador.ird && (
                        <span className="text-amber-600 dark:text-amber-400 ml-1">(manual)</span>
                      )}
                    </div>
                  </div>
                  
                  <div className="bg-card p-5 rounded-xl border border-border hover:border-blue-500/30 transition-colors shadow-sm group">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-blue-600 dark:text-blue-400 uppercase tracking-wider mb-2">
                      IA
                      {exibicao.manualPorIndicador.ia && (
                        <ManualIndicatorAlert observacao={exibicao.observacao} />
                      )}
                    </div>
                    {exibicao.manualPorIndicador.ia ? (
                      <div className="text-3xl font-bold text-foreground">{exibicao.ia?.pontuacao ?? 0}</div>
                    ) : (
                      <div className="text-3xl font-bold text-foreground group-hover:scale-105 transition-transform origin-left">
                        {(exibicao.ia?.percentual ?? exibicao.ia?.valor ?? 0).toFixed(1)}%
                      </div>
                    )}
                    <div className="text-sm text-muted-foreground mt-1 font-medium">
                      {exibicao.ia?.pontuacao} pontos
                      {exibicao.manualPorIndicador.ia && (
                        <span className="text-amber-600 dark:text-amber-400 ml-1">(manual)</span>
                      )}
                    </div>
                  </div>
                  
                  <div className="bg-card p-5 rounded-xl border border-border hover:border-amber-500/30 transition-colors shadow-sm group">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-amber-600 dark:text-amber-400 uppercase tracking-wider mb-2">
                      IF
                      {exibicao.manualPorIndicador.if && (
                        <ManualIndicatorAlert observacao={exibicao.observacao} />
                      )}
                    </div>
                    {exibicao.manualPorIndicador.if ? (
                      <div className="text-3xl font-bold text-foreground">{exibicao.if?.pontuacao ?? 0}</div>
                    ) : (
                      <div className="text-3xl font-bold text-foreground group-hover:scale-105 transition-transform origin-left">
                        {(exibicao.if?.percentual ?? ((exibicao.if?.valor ?? 0) / 10)).toFixed(1)}%
                      </div>
                    )}
                    <div className="text-sm text-muted-foreground mt-1 font-medium">
                      {exibicao.if?.pontuacao} pontos
                      {exibicao.manualPorIndicador.if && (
                        <span className="text-amber-600 dark:text-amber-400 ml-1">(manual)</span>
                      )}
                    </div>
                  </div>
                  
                  <div className={`bg-card p-5 rounded-xl border transition-colors shadow-sm group ${!exibicao.ipt && !exibicao.manualPorIndicador.ipt ? 'border-yellow-500/50 bg-yellow-50/10' : 'border-border hover:border-purple-500/30'}`}>
                    <div className="flex items-center gap-1.5 text-xs font-bold text-purple-600 dark:text-purple-400 uppercase tracking-wider mb-2">
                      IPT
                      {exibicao.manualPorIndicador.ipt && (
                        <ManualIndicatorAlert observacao={exibicao.observacao} />
                      )}
                    </div>
                    {exibicao.manualPorIndicador.ipt ? (
                      <div className="text-3xl font-bold text-foreground">{exibicao.ipt?.pontuacao ?? exibicao.ipt_pontuacao ?? 0}</div>
                    ) : (
                      <div className="text-3xl font-bold text-foreground group-hover:scale-105 transition-transform origin-left">
                        {exibicao.ipt?.valor?.toFixed(1) ?? '--'}%
                      </div>
                    )}
                    <div className="text-sm text-muted-foreground mt-1 font-medium">
                      {exibicao.ipt?.pontuacao ?? exibicao.ipt_pontuacao ?? 0} pontos
                      {exibicao.manualPorIndicador.ipt && (
                        <span className="text-amber-600 dark:text-amber-400 ml-1">(manual)</span>
                      )}
                      {!exibicao.ipt && !exibicao.manualPorIndicador.ipt && (
                        <span className="text-xs text-yellow-600 dark:text-yellow-400 ml-1 font-bold">(não informado)</span>
                      )}
                    </div>
                    {espelho && (
                      <div
                        className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground"
                        title="Execução do período (light e varrição). Real = maior entre o rastreador DDMX e o espelho CLIMP."
                      >
                        <span>CLIMP <b className="text-amber-600 dark:text-amber-400">{espelho.mediaClimp?.toFixed(1) ?? "--"}%</b></span>
                        <span>DDMX <b className="text-teal-600 dark:text-teal-400">{espelho.mediaDdmx?.toFixed(1) ?? "--"}%</b></span>
                        <span>Real <b className="text-violet-600 dark:text-violet-400">{espelho.mediaReal?.toFixed(1) ?? "--"}%</b></span>
                      </div>
                    )}
                  </div>
                  
                  <div className="bg-linear-to-br from-emerald-500/10 to-teal-500/10 p-5 rounded-xl border-2 border-emerald-500/20 hover:border-emerald-500/40 transition-colors shadow-sm relative overflow-hidden group">
                    <div className="absolute top-0 right-0 w-16 h-16 bg-emerald-500/10 rounded-bl-full -mr-8 -mt-8"></div>
                    <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-700 dark:text-emerald-300 uppercase tracking-wider mb-2">
                      ADC Total
                      {exibicao.adcTotalManual && (
                        <ManualIndicatorAlert observacao={exibicao.observacao} />
                      )}
                    </div>
                    <div className="text-4xl font-bold text-emerald-700 dark:text-emerald-300 group-hover:scale-105 transition-transform origin-left">
                      {exibicao.pontuacao_total?.toFixed(1)}
                    </div>
                    <div className="text-sm text-emerald-600/80 dark:text-emerald-400/80 mt-1 font-medium">
                      {exibicao.percentual_contrato?.toFixed(1)}% do contrato
                      {exibicao.adcTotalManual && (
                        <span className="text-amber-600 dark:text-amber-400 ml-1">(manual)</span>
                      )}
                    </div>
                  </div>
                </div>
                
                <div className="grid gap-4">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="p-4 rounded-xl border border-border bg-card">
                      <div className="text-xs font-bold text-muted-foreground uppercase tracking-wider mb-1">Desconto real</div>
                      <div className="text-2xl font-bold text-foreground">{exibicao.desconto?.toFixed(2) ?? 0}%</div>
                      <div className="text-sm text-muted-foreground mt-1">Percentual descontado do valor mensal</div>
                    </div>
                    <div className="p-4 rounded-xl border border-border bg-card">
                      <div className="text-xs font-bold text-muted-foreground uppercase tracking-wider mb-1">Valor da glosa (R$)</div>
                      <div className="text-2xl font-bold text-foreground">
                        {typeof exibicao.glosa_real === "number"
                          ? exibicao.glosa_real.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                          : "0,00"}
                      </div>
                      <div className="text-sm text-muted-foreground mt-1">Valor retido conforme ADC</div>
                    </div>
                  </div>

                  {(exibicao.desconto ?? 0) > 0 && (
                    <div className="p-4 bg-yellow-50/50 dark:bg-yellow-900/10 border border-yellow-200/50 dark:border-yellow-800/30 rounded-lg flex items-start gap-3">
                      <span className="text-2xl">⚠️</span>
                      <div>
                        <p className="text-yellow-800 dark:text-yellow-200 font-bold mb-1">
                          Desconto aplicado: {(exibicao.desconto ?? 0).toFixed(2)}%
                        </p>
                        <p className="text-sm text-yellow-700 dark:text-yellow-300">
                          Percentual do valor contratual a receber: <strong>{exibicao.percentual_contrato?.toFixed(2)}%</strong>
                        </p>
                        {typeof exibicao.glosa_real === "number" && exibicao.glosa_real > 0 && (
                          <p className="text-sm text-yellow-700 dark:text-yellow-300 mt-1">
                            Valor da glosa: <strong>R$ {exibicao.glosa_real.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                  
                  {(exibicao.desconto ?? 0) === 0 && (exibicao.pontuacao_total ?? 0) >= 90 && (
                    <div className="p-4 bg-green-50/50 dark:bg-green-900/10 border border-green-200/50 dark:border-green-800/30 rounded-lg flex items-center gap-3">
                      <div className="h-10 w-10 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center text-xl">🏆</div>
                      <div>
                        <p className="text-green-800 dark:text-green-200 font-bold">
                          Excelente Desempenho!
                        </p>
                        <p className="text-sm text-green-700 dark:text-green-300">
                          Sem desconto - 100% do valor mensal previsto será pago. Glosa: R$ 0,00.
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              </div>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </MainLayout>
  );
}
