import { brl, monthLabelFromISO, textOnColor } from "./format";
import type { TableData } from "./whatsapp";

/**
 * Desenha a tabela do fechamento (mesmo layout da prévia em Faturas) numa
 * imagem PNG, para colar ou anexar no WhatsApp. Feito em canvas puro, sem
 * dependência nova.
 */
export async function renderWaTablePng(clientName: string, t: TableData): Promise<Blob> {
  const scale = 2;
  const pad = 16;
  const cols = [150, 150, 125, 125, 135, 150, 145, 165];
  const headers = [
    "MÊS REFERÊNCIA",
    "UC",
    "CONSUMO KW",
    "PREÇO KW",
    "ILUM. PÚBLICA",
    "JUROS MORATÓRIA/MULTA",
    "VALOR S/ USINA",
    `VALOR C/ ${t.discountPct}% DESCONTO`,
  ];
  const values = [
    monthLabelFromISO(`${t.referenceMonth}-01`),
    t.ucNumber,
    String(t.consumptionKw),
    t.priceKw,
    brl(t.publicLighting),
    brl(t.interestFine),
    brl(t.valueWithoutPlant),
    brl(t.clientPays),
  ];
  const tableW = cols.reduce((a, b) => a + b, 0);
  const bandH = 40;
  const headH = 50;
  const rowH = 38;
  const width = tableW + pad * 2;
  const height = pad + bandH + headH + rowH + pad;

  const canvas = document.createElement("canvas");
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas indisponível");
  ctx.scale(scale, scale);

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  // Faixa com o nome na cor do cliente
  const color = t.color ?? "#FDE047";
  ctx.fillStyle = color;
  ctx.fillRect(pad, pad, tableW, bandH);
  ctx.fillStyle = textOnColor(color);
  ctx.font = "bold 20px Arial, Helvetica, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(clientName.toUpperCase(), pad + tableW / 2, pad + bandH / 2);

  const headY = pad + bandH;
  const rowY = headY + headH;
  ctx.strokeStyle = "#9ca3af";
  ctx.lineWidth = 1;

  let x = pad;
  cols.forEach((w, i) => {
    // Cabeçalho (quebra em até 2 linhas)
    ctx.strokeRect(x + 0.5, headY + 0.5, w, headH);
    ctx.fillStyle = "#111827";
    ctx.font = "bold 13px Arial, Helvetica, sans-serif";
    const lines = wrap(ctx, headers[i], w - 10);
    const lh = 16;
    const startY = headY + headH / 2 - ((lines.length - 1) * lh) / 2;
    lines.forEach((ln, k) => ctx.fillText(ln, x + w / 2, startY + k * lh));

    // Valor
    ctx.strokeRect(x + 0.5, rowY + 0.5, w, rowH);
    const last = i === cols.length - 1;
    ctx.fillStyle = last ? "#dc2626" : "#111827";
    ctx.font = `${last ? "bold " : ""}15px Arial, Helvetica, sans-serif`;
    ctx.fillText(values[i], x + w / 2, rowY + rowH / 2);
    x += w;
  });

  return await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Falha ao gerar a imagem"))), "image/png"),
  );
}

function wrap(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const words = text.split(" ");
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (ctx.measureText(next).width <= maxW || !cur) cur = next;
    else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}
