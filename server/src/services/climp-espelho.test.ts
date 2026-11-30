import test from "node:test";
import assert from "node:assert/strict";
import { agruparDespachosDdmx } from "./ddmx-diario.js";
import { despachosReais, isRotaEspelhoClimp, maiorPercentual, parearDespachos, planoBaseEspelho } from "./climp-espelho.js";

const linha = (rota: string, data: string, pct: number) => ({
  setor: rota,
  data_referencia: data,
  raw: { rota, percentual_execucao: pct },
});

test("rota com -AAAA é espelho CLIMP; sem sufixo é DDMX", () => {
  assert.equal(isRotaEspelhoClimp("CV10500GO0005-2026"), true);
  assert.equal(isRotaEspelhoClimp("ST20405LF0019"), false);
  assert.equal(planoBaseEspelho("CV10500GO0005-2026"), "CV10500GO0005");
});

test("percentual real = maior dos dois rastreadores", () => {
  assert.deepEqual(maiorPercentual(60, 90), { real: 90, fonte: "CLIMP" });
  assert.deepEqual(maiorPercentual(95, 90), { real: 95, fonte: "DDMX" });
  assert.deepEqual(maiorPercentual(null, 40), { real: 40, fonte: "CLIMP" });
  assert.deepEqual(maiorPercentual(null, null), { real: null, fonte: null });
});

test("pareia por plano/dia e monta despachos reais", () => {
  const ddmx = agruparDespachosDdmx([linha("CV10500GO0005", "2026-11-26", 50), linha("JT10500GO0001", "2026-11-26", 80)], "2026-11-26", "2026-11-26");
  const climp = agruparDespachosDdmx([linha("CV10500GO0005-2026", "2026-11-26", 100)], "2026-11-26", "2026-11-26");
  const p = parearDespachos(ddmx, climp);
  const cv = p.find((x) => x.plano === "CV10500GO0005")!;
  assert.equal(cv.ddmx, 50);
  assert.equal(cv.climp, 100);
  assert.equal(cv.real, 100);
  assert.equal(cv.fonteReal, "CLIMP");
  const reais = despachosReais(ddmx, climp);
  assert.equal(reais.length, 2);
  assert.equal(reais.find((d) => d.plano === "CV10500GO0005")!.percentual, 100);
});
