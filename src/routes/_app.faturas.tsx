import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { Card } from "@/components/ui/card";
import { PdfViewer } from "@/components/PdfViewer";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Plus, Zap, FileText, Power, PowerOff, Settings, TrendingUp, Pencil, Trash2, Eye, ShieldAlert, Paperclip, Loader2, MessageCircle, Send, RefreshCw, Check, ChevronDown, History, Clock, Copy, Download, Share2, Users } from "lucide-react";
import { CLIENT_COLORS, brl, initial, monthLabelFromISO, getClientButtonStyles, textOnColor } from "@/lib/format";
import { buildWhatsAppMessage, DEFAULT_WHATSAPP_TEMPLATE, formatPriceKw, type TableData } from "@/lib/whatsapp";
import { extractPdfText, parseInvoiceText, type DemaeParsed, type EquatorialParsed, type ParsedInvoicePdf } from "@/lib/parseInvoicePdf";
import { ImportReviewDialog } from "@/components/ImportReviewDialog";
import { fetchInvoicePdf } from "@/lib/invoicePdf";
import { renderWaTablePng } from "@/lib/waTableImage";
import { useState, useEffect } from "react";
import { toast } from "sonner";

type Client = {
  id: string; name: string; phone: string | null; email: string | null;
  color: string; uc_number: string; notes: string | null; active: boolean;
  discount_pct: number;
  public_lighting_value: number;
};
type InvoiceRow = { id: string; client_id: string; reference_date: string; attachment_url: string | null; notes: string | null };

/** Fatura extraída do PDF do e-mail e aguardando importação. Não aparece como lista: só faz o avatar do cliente pulsar — verde quando completa, vermelho quando falta dado (ex.: preço do kW). */

/** Pendência completa quando tem preço do kW: sem ele a fatura não pode ser lançada (o diálogo exige o preço). */
function isPendingComplete(p: PendingImport): boolean {
  return Number.isFinite(p.price_kw) && p.price_kw > 0;
}

/** O que falta numa pendência incompleta (ex.: preço do kW). */
function missingPendingInfo(p: PendingImport): string[] {
  const missing: string[] = [];
  if (!Number.isFinite(p.price_kw) || p.price_kw <= 0) missing.push("preço do kW");
  return missing;
}

/** "1.146,179" / "1,146179" -> número. Igual ao parseNum do diálogo de lançamento. */
function parseNumBR(value: string | number): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const normalized = String(value).trim().replace(/\s/g, "");
  if (!normalized) return 0;
  const decimalValue = normalized.includes(",")
    ? normalized.replace(/\./g, "").replace(",", ".")
    : normalized;
  const parsed = Number(decimalValue);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Preço exato limpo ("None"/vazio -> null). */
function cleanExactPrice(pending: PendingImport): string | null {
  const exact = (pending.price_kw_exact ?? "").trim();
  if (exact && exact !== "None") return exact;
  return null;
}

/** Valores do lançamento a partir da pendência — mesma fórmula do diálogo (desconto do cliente, regra pós-10/2026). */
function launchValuesFromPending(client: Client, pending: PendingImport): { sUsina: number; cPaga: number } {
  const c = pending.consumption_kw;
  const p = parseNumBR(cleanExactPrice(pending) ?? String(pending.price_kw));
  const l = pending.public_lighting;
  const j = pending.interest_fine;
  const discount = (client.discount_pct ?? 30) / 100;
  const baseWithoutFine = c * p + l;
  if (pending.reference_date.slice(0, 7) >= "2026-10") {
    return { sUsina: baseWithoutFine, cPaga: baseWithoutFine * (1 - discount) + j };
  }
  const sUsina = baseWithoutFine + j;
  return { sUsina, cPaga: sUsina * (1 - discount) };
}

/** UC da usina (geradora) e matrícula da água da usina. */
const GENERATING_UC = "423837601225";
const PLANT_MATRICULA = "59289-7";
type PendingImport = {
  id: string;
  client_id: string;
  reference_date: string;
  consumption_kw: number;
  price_kw: number;
  price_kw_exact: string | null;
  public_lighting: number;
  interest_fine: number;
  distributor_invoice: number;
  due_date: string | null;
  attachment_url: string | null;
  source_pdf_filename: string | null;
};

type Invoice = {
  id: string;
  client_id: string;
  reference_date: string;
  consumption_kw: number;
  price_kw: number;
  public_lighting: number;
  interest_fine: number;
  value_without_plant: number;
  client_pays: number;
  distributor_invoice: number;
  notes: string | null;
  attachment_url: string | null;
};

/** Mensagem de fechamento na fila do WhatsApp (tabela whatsapp_queue). */
type WhatsAppQueue = {
  id: string;
  client_id: string;
  client_name: string;
  phone: string;
  reference_month: string;
  message_text: string;
  status: string;
  error: string | null;
  created_at: string;
  sent_at: string | null;
  table_data: TableData | null;
  attachment_path: string | null;
};

/** Prévia do fechamento antes de entrar na fila: o usuário analisa e confirma. */
type WhatsAppPreview = {
  client_id: string;
  client_name: string;
  phone: string;
  reference_month: string;
  message_text: string;
  table_data: TableData;
  attachment_path: string | null;
  /** Linha já existente na fila (enviada ou falhou): o confirmar volta ela para pendente em vez de inserir outra — o banco só aceita uma linha ativa por cliente/mês. */
  queueId?: string | null;
  queueStatus?: "sent" | "failed" | null;
};

/** Despesa da usina (tabela expenses): só "Fatura Usina" com boleto vai ao grupo. */
type Expense = {
  id: string;
  reference_date: string;
  category: string;
  description: string;
  amount: number;
  notes: string | null;
  attachment_path?: string | null;
};

/** Envio de despesa no WhatsApp (tabela expense_whatsapp_queue). */
type ExpenseWhatsAppQueue = {
  id: string;
  expense_id: string;
  message_text: string;
  status: string;
  error: string | null;
  created_at: string;
  sent_at: string | null;
};

/** Prévia do boleto antes de entrar na fila: o usuário analisa e confirma. */
type ExpenseWhatsAppPreview = {
  expense_id: string;
  description: string;
  reference_date: string;
  amount: number;
  message_text: string;
  attachment_path: string;
};

/** Fechamento de um cliente para postar no grupo (tabela em imagem + PDF + legenda). */
type GroupPackItem = {
  client_id: string;
  client_name: string;
  caption: string;
  table_data: TableData;
  attachment_path: string | null;
};

/** Nome de arquivo seguro: "Regis - Nov 2026 - tabela.png". */
function packFileName(client: string, month: string, kind: "tabela" | "fatura"): string {
  const base = `${client} - ${monthLabelFromISO(`${month}-01`).replace("/", " ")} - ${kind}`.replace(/[\\/:*?"<>|]/g, "").trim();
  return `${base}.${kind === "tabela" ? "png" : "pdf"}`;
}

function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Status de pagamento em notes: [[status:pendente]] — sem tag = pago */
function invoicePaymentStatus(notes: string | null | undefined): "pago" | "pendente" {
  if (notes?.includes("[[status:pendente]]")) return "pendente";
  return "pago";
}
function stripPaymentTag(notes: string | null | undefined): string {
  return (notes || "")
    .replace(/\[\[status:(pago|pendente)\]\]/g, "")
    .replace(/\[\[due:\d{4}-\d{2}-\d{2}\]\]/g, "")
    .replace(/\[\[price_kw_exact:[^\]]+\]\]/g, "")
    .trim();
}

function invoiceExactPrice(notes: string | null | undefined, fallback: number): string {
  const exact = (notes || "").match(/\[\[price_kw_exact:([^\]]+)\]\]/)?.[1]?.trim();
  return exact || String(fallback);
}

function normalizeExactDecimal(value: string): string {
  const normalized = value.trim().replace(/\s/g, "");
  if (!normalized) return "0";
  return normalized.includes(",")
    ? normalized.replace(/\./g, "").replace(",", ".")
    : normalized;
}

/** Vencimento da fatura em notes: [[due:yyyy-mm-dd]] */
function invoiceDueDate(notes: string | null | undefined): string {
  return (notes || "").match(/\[\[due:(\d{4}-\d{2}-\d{2})\]\]/)?.[1] ?? "";
}
function withPaymentTag(
  notes: string | null | undefined,
  status: "pago" | "pendente",
  due?: string,
  exactPriceKw?: string,
): string | null {
  const cleaned = stripPaymentTag(notes);
  const tags = [
    status === "pendente" ? "[[status:pendente]]" : "",
    due && /^\d{4}-\d{2}-\d{2}$/.test(due) ? `[[due:${due}]]` : "",
    exactPriceKw ? `[[price_kw_exact:${normalizeExactDecimal(exactPriceKw)}]]` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const out = [cleaned, tags].filter(Boolean).join(" ").trim();
  return out || null;
}

async function fetchFaturasPage() {
  const [c, i, p, w, cfg, s, ew, exPrimary] = await Promise.all([
    supabase.from("clients").select("*").order("created_at", { ascending: true }),
    supabase.from("invoices").select("id,client_id,reference_date,attachment_url,notes"),
    supabase
      .from("pending_invoice_imports")
      .select("id,client_id,reference_date,consumption_kw,price_kw,price_kw_exact,public_lighting,interest_fine,distributor_invoice,due_date,attachment_url,source_pdf_filename")
      .eq("status", "pending")
      .order("reference_date", { ascending: true }),
    supabase
      .from("whatsapp_queue")
      .select("id,client_id,client_name,phone,reference_month,message_text,status,error,created_at,sent_at,table_data,attachment_path")
      .order("created_at", { ascending: false })
      .limit(200),
    supabase.from("plant_config").select("pix_key, whatsapp_message_template").eq("id", 1).maybeSingle(),
    supabase.from("whatsapp_status").select("linked,checked_at,error").eq("id", 1).maybeSingle(),
    supabase
      .from("expense_whatsapp_queue")
      .select("id,expense_id,message_text,status,error,created_at,sent_at")
      .order("created_at", { ascending: false })
      .limit(200),
    // attachment_path só existe após aplicar a migration; sem ela, a página
    // segue sem o botão de envio (mesmo cuidado da página Fluxo de Caixa).
    supabase
      .from("expenses")
      .select("id,reference_date,category,description,amount,notes,attachment_path")
      .order("reference_date", { ascending: false }),
  ]);
  if (c.error) throw new Error(c.error.message || "Erro ao carregar clientes");
  if (i.error) throw new Error(i.error.message || "Erro ao carregar faturas");
  let ex: { data: (Omit<Expense, "attachment_path"> & { attachment_path?: string | null })[] | null; error: { message: string } | null } = exPrimary;
  if (ex.error) {
    ex = await supabase
      .from("expenses")
      .select("id,reference_date,category,description,amount,notes")
      .order("reference_date", { ascending: false });
  }
  return {
    clients: (c.data ?? []) as Client[],
    invoices: (i.data ?? []) as InvoiceRow[],
    // A tabela de pendentes só existe após aplicar a migration; sem ela, a página segue sem pulsar.
    pending: (p.error ? [] : (p.data ?? [])) as PendingImport[],
    // Idem para a fila do WhatsApp: sem a migration, a seção aparece vazia.
    whatsapp: (w.error ? [] : (w.data ?? [])) as WhatsAppQueue[],
    // Idem para a fila de despesas e as despesas: sem a migration, a prévia de despesas aparece vazia.
    expenseWaQueue: (ew.error ? [] : (ew.data ?? [])) as ExpenseWhatsAppQueue[],
    expenses: (ex.error ? [] : (ex.data ?? []).map((x: any) => ({ ...x, attachment_path: x.attachment_path ?? null }))) as Expense[],
    // Chave Pix do fechamento (plant_config.pix_key); sem ela, a linha do Pix sai da mensagem.
    pixKey: (cfg.error ? null : (cfg.data?.pix_key ?? null)) as string | null,
    // Modelo da mensagem (plant_config.whatsapp_message_template); vazio = padrão do código.
    waTemplate: (cfg.error ? null : (cfg.data?.whatsapp_message_template ?? null)) as string | null,
    // Estado da sessão do WhatsApp (tabela whatsapp_status, gravada pelo remetente); sem a migration, sem selo.
    whatsappStatus: (s.error ? null : (s.data ?? null)) as { linked: boolean; checked_at: string; error: string | null } | null,
  };
}

/** Seletor de mês/ano com dropdowns — o calendário nativo do campo mês não mostra 2027 de forma óbvia. */
const MONTH_NAMES = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
const YEAR_OPTIONS = Array.from({ length: 16 }, (_, i) => 2020 + i); // 2020–2035
function MonthYearSelect({ value, onChange, monthClassName, yearClassName }: {
  value: string;
  onChange: (v: string) => void;
  monthClassName?: string;
  yearClassName?: string;
}) {
  const year = value.slice(0, 4);
  const month = value.slice(5, 7);
  return (
    <div className="flex gap-2">
      <Select value={month} onValueChange={(m) => onChange(`${year}-${m}`)}>
        <SelectTrigger className={monthClassName ?? "flex-1"}>
          <SelectValue placeholder="Mês" />
        </SelectTrigger>
        <SelectContent>
          {MONTH_NAMES.map((name, i) => (
            <SelectItem key={name} value={String(i + 1).padStart(2, "0")}>{name}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select value={year} onValueChange={(y) => onChange(`${y}-${month}`)}>
        <SelectTrigger className={yearClassName ?? "w-28"}>
          <SelectValue placeholder="Ano" />
        </SelectTrigger>
        <SelectContent>
          {YEAR_OPTIONS.map((y) => (
            <SelectItem key={y} value={String(y)}>{y}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Renderiza o texto do WhatsApp com a chave Pix em monospace (como o cliente vê no app). */
function renderWaText(text: string) {
  return text.split("`").map((part, i) =>
    i % 2 === 1 ? (
      <code key={i} className="rounded bg-black/10 px-1 font-mono text-[13px]">{part}</code>
    ) : (
      part
    ),
  );
}

/** Tabela do fechamento (faixa com o nome na cor do cliente + valores). Usada na prévia do envio e no detalhe do histórico. */
function WaTablePreview({ clientName, tableData }: { clientName: string; tableData: TableData }) {
  return (
    <div className="space-y-0">
      <div
        className="px-2 py-1 text-center text-sm font-bold uppercase"
        style={{
          backgroundColor: tableData.color ?? "#FDE047",
          color: textOnColor(tableData.color ?? "#FDE047"),
        }}
      >
        {clientName}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-center text-xs">
          <thead>
            <tr className="[&>th]:border [&>th]:border-border [&>th]:px-1.5 [&>th]:py-1 [&>th]:font-bold">
              <th>MÊS REFERÊNCIA</th>
              <th>UC</th>
              <th>CONSUMO KW</th>
              <th>PREÇO KW</th>
              <th>ILUM. PÚBLICA</th>
              <th>JUROS MORATÓRIA/MULTA</th>
              <th>VALOR S/ USINA</th>
              <th>VALOR C/ {tableData.discountPct}% DESCONTO</th>
            </tr>
          </thead>
          <tbody>
            <tr className="[&>td]:border [&>td]:border-border [&>td]:px-1.5 [&>td]:py-1 [&>td]:tabular-nums">
              <td>{monthLabelFromISO(`${tableData.referenceMonth}-01`)}</td>
              <td>{tableData.ucNumber}</td>
              <td>{tableData.consumptionKw}</td>
              <td>{tableData.priceKw}</td>
              <td>{brl(tableData.publicLighting)}</td>
              <td>{brl(tableData.interestFine)}</td>
              <td>{brl(tableData.valueWithoutPlant)}</td>
              <td className="font-bold text-red-600">{brl(tableData.clientPays)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

export const Route = createFileRoute("/_app/faturas")({
  ssr: false,
  component: FaturasPage,
  head: () => ({
    meta: [
      { title: "Faturas — Usina dos Irmãos" },
      { name: "description", content: "Gestão de clientes e lançamento de faturas mensais." },
      { property: "og:title", content: "Faturas — Usina dos Irmãos" },
      { property: "og:description", content: "Gestão de clientes e lançamento de faturas mensais." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
});

function FaturasPage() {
  const qc = useQueryClient();
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ["faturas-page"],
    queryFn: fetchFaturasPage,
    retry: 1,
    staleTime: 2 * 60_000,
    // A fila do WhatsApp muda sozinha (o remetente envia em segundo plano):
    // sem isso, "Na fila" ficava parado na tela mesmo depois de enviado.
    refetchInterval: 30_000,
  });

  const [showInactive, setShowInactive] = useState(false);
  const [newClientOpen, setNewClientOpen] = useState(false);
  const [editClient, setEditClient] = useState<Client | null>(null);
  const [invoiceFor, setInvoiceFor] = useState<Client | null>(null);
  const [pendingChoice, setPendingChoice] = useState<{ client: Client; pending: PendingImport } | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkStatus, setBulkStatus] = useState<"pago" | "pendente">("pendente");
  const [bulkRunning, setBulkRunning] = useState(false);
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null);
  const [uploadingInvoice, setUploadingInvoice] = useState(false);
  const [uploadInvoiceResult, setUploadInvoiceResult] = useState<string | null>(null);
  // PDF lido e aguardando conferência: nada é gravado até o "Confirmar lançamento".
  const [importReview, setImportReview] = useState<{
    parsed: ParsedInvoicePdf;
    file: File;
    target: string;
    error: string | null;
    note: string | null;
  } | null>(null);
  const [historyFor, setHistoryFor] = useState<Client | null>(null);
  const [waMonth, setWaMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [waSending, setWaSending] = useState(false);
  const [waPreview, setWaPreview] = useState<WhatsAppPreview[] | null>(null);
  const [waSelected, setWaSelected] = useState<Set<string>>(new Set());
  const [expenseWaPreview, setExpenseWaPreview] = useState<ExpenseWhatsAppPreview[] | null>(null);
  const [expenseWaSelected, setExpenseWaSelected] = useState<Set<string>>(new Set());
  const [expenseWaSending, setExpenseWaSending] = useState(false);
  const [expenseWaConfirming, setExpenseWaConfirming] = useState(false);
  const [groupPack, setGroupPack] = useState<GroupPackItem[] | null>(null);
  const [groupLoading, setGroupLoading] = useState(false);
  const [groupBusy, setGroupBusy] = useState<string | null>(null);
  const [waConfirming, setWaConfirming] = useState(false);
  const [waHistoryOpen, setWaHistoryOpen] = useState(false);
  const [waExpanded, setWaExpanded] = useState<string | null>(null);
  const [waExpenseExpanded, setWaExpenseExpanded] = useState<string | null>(null);
  const [waTemplateOpen, setWaTemplateOpen] = useState(false);
  const [waTemplateDraft, setWaTemplateDraft] = useState("");
  const [waTemplateSaving, setWaTemplateSaving] = useState(false);
  const [waPdf, setWaPdf] = useState<{ title: string; fileName: string; url: string | null; error: string | null; loading: boolean } | null>(null);

  /** Abre o PDF da fatura num visualizador dentro do app: busca por POST (o caminho vai no corpo, fora da URL) e exibe num iframe. O Chrome do usuário bloqueia abrir nova aba com ".pdf" na URL. */
  async function openWaPdf(title: string, path: string) {
    const fileName = path.split("/").pop() || "fatura.pdf";
    setWaPdf({ title, fileName, url: null, error: null, loading: true });
    try {
      const blob = await fetchInvoicePdf(path);
      const url = URL.createObjectURL(blob);
      setWaPdf((v) => (v ? { ...v, url, loading: false } : v));
    } catch (e) {
      setWaPdf((v) => (v ? { ...v, error: "Não foi possível carregar o PDF. " + ((e as Error)?.message || ""), loading: false } : v));
    }
  }
  function closeWaPdf() {
    if (waPdf?.url) URL.revokeObjectURL(waPdf.url);
    setWaPdf(null);
  }

  if (isLoading) {
    return (
      <div className="flex min-h-[40vh] flex-col items-center justify-center gap-3 text-muted-foreground">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="text-sm">Carregando faturas e clientes...</p>
      </div>
    );
  }

  if (isError || !data) {
    return (
      <Card className="mx-auto max-w-lg space-y-4 border-border p-8 text-center">
        <h2 className="text-lg font-bold text-foreground">Não foi possível carregar</h2>
        <p className="text-sm text-muted-foreground">
          {(error as Error)?.message || "Erro desconhecido ao buscar dados."}
        </p>
        <Button onClick={() => refetch()} disabled={isFetching} className="gap-2">
          {isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          Tentar de novo
        </Button>
      </Card>
    );
  }

  const active = data.clients.filter((c) => c.active);
  const inactive = data.clients.filter((c) => !c.active);
  const shown = showInactive ? inactive : active;

  const invCount = (id: string) => data.invoices.filter((i) => i.client_id === id).length;

  // Faturas do mês escolhido no seletor (o mesmo do fechamento) já lançadas, por cliente.
  const launchedInMonth = new Set(
    data.invoices.filter((i) => i.reference_date.slice(0, 7) === waMonth).map((i) => i.client_id),
  );
  const monthShort = monthLabelFromISO(`${waMonth}-01`);

  // Uma pendência por cliente (a mais antiga, se houver mais de uma).
  const pendingByClient = new Map<string, PendingImport>();
  for (const p of data.pending) {
    if (!pendingByClient.has(p.client_id)) pendingByClient.set(p.client_id, p);
  }

  /** Abrir o lançamento: pendência incompleta pergunta antes se preenche manualmente ou aguarda os dados. */
  function handleLaunchClick(c: Client) {
    const pend = pendingByClient.get(c.id);
    if (pend && !isPendingComplete(pend)) {
      setPendingChoice({ client: c, pending: pend });
    } else {
      setInvoiceFor(c);
    }
  }

  const clientById = new Map(data.clients.map((c) => [c.id, c]));
  const completePendings = data.pending.filter(isPendingComplete);
  const incompletePendings = data.pending.filter((p) => !isPendingComplete(p));
  /** Pendências prontas para o lançamento em lote: cliente ativo e mês ainda não lançado. */
  const bulkTargets = completePendings.filter((p) => {
    const c = clientById.get(p.client_id);
    if (!c || !c.active) return false;
    return !data.invoices.some((inv) => inv.client_id === p.client_id && inv.reference_date === p.reference_date);
  });

  /** Lança todas as faturas completas de uma vez, na mesma conta do lançamento individual. */
  async function runBulkLaunch() {
    if (bulkRunning || bulkTargets.length === 0) return;
    setBulkRunning(true);
    setBulkProgress({ done: 0, total: bulkTargets.length });
    const failed: string[] = [];
    let launched = 0;
    for (const [index, p] of bulkTargets.entries()) {
      const client = clientById.get(p.client_id)!;
      const { sUsina, cPaga } = launchValuesFromPending(client, p);
      const priceStr = cleanExactPrice(p) ?? String(p.price_kw);
      const payload = {
        client_id: client.id,
        uc_number: client.uc_number,
        reference_date: p.reference_date,
        consumption_kw: p.consumption_kw,
        price_kw: parseNumBR(priceStr),
        public_lighting: p.public_lighting,
        interest_fine: p.interest_fine,
        value_without_plant: sUsina,
        client_pays: cPaga,
        distributor_invoice: p.distributor_invoice,
        notes: withPaymentTag("", bulkStatus, p.due_date ?? "", priceStr),
        attachment_url: p.attachment_url ?? null,
      };
      const { error } = await supabase.from("invoices").insert(payload);
      if (error) {
        failed.push(`${client.name} (${error.message})`);
      } else {
        const { error: pendingError } = await supabase
          .from("pending_invoice_imports")
          .update({ status: "imported" })
          .eq("id", p.id);
        if (pendingError) failed.push(`${client.name} (lançada, mas a pendência não foi marcada)`);
        else launched++;
      }
      setBulkProgress({ done: index + 1, total: bulkTargets.length });
    }
    setBulkRunning(false);
    setBulkProgress(null);
    setBulkOpen(false);
    qc.invalidateQueries({ queryKey: ["faturas-page"] });
    qc.invalidateQueries({ queryKey: ["relatorio-page"] });
    if (failed.length === 0) toast.success(`${launched} fatura${launched === 1 ? "" : "s"} lançada${launched === 1 ? "" : "s"}.`);
    else toast.error(`Lançadas ${launched} de ${bulkTargets.length}. Falhas: ${failed.join("; ")}`);
  }

  /** Sobe o PDF no bucket de faturas (mesmo caminho do diálogo de lançamento). */
  async function uploadInvoiceFile(path: string, file: File): Promise<string | null> {
    const { error } = await supabase.storage.from("faturas_v3_privado_v2").upload(path, file);
    if (error) {
      toast.error(`PDF não subiu: ${error.message}`);
      return null;
    }
    return path;
  }

  /** Despesa da usina a partir de um PDF (energia da UC geradora ou água do Demae). */
  async function integrateExpense(args: { description: string; amount: number; referenceDate: string; dueDate: string | null; file: File }) {
    const month = args.referenceDate.slice(0, 7);
    const monthStart = `${month}-01`;
    const next = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1);
    const monthEnd = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-01`;
    const oldDescription =
      args.description === "Fatura Energia Usina"
        ? "Fatura de Energia Usina"
        : args.description === "Fatura Agua Usina"
          ? "Fatura de Agua Usina"
          : null;
    const descriptions = oldDescription ? [args.description, oldDescription] : [args.description];
    const { data: existing } = await supabase
      .from("expenses")
      .select("id,attachment_path")
      .eq("category", "Fatura Usina")
      .in("description", descriptions)
      .gte("reference_date", monthStart)
      .lt("reference_date", monthEnd)
      .maybeSingle();
    const attachmentPath = await uploadInvoiceFile(`expenses/${Date.now()}.pdf`, args.file);
    if (existing) {
      if (!existing.attachment_path && attachmentPath) {
        await supabase.from("expenses").update({ attachment_path: attachmentPath }).eq("id", existing.id);
        const msg = `A despesa "${args.description}" de ${monthLabelFromISO(args.referenceDate)} já existia — anexei o PDF nela.`;
        toast.success(msg);
        setUploadInvoiceResult(msg);
      } else {
        const msg = `A despesa "${args.description}" de ${monthLabelFromISO(args.referenceDate)} já existe.`;
        toast.error(msg);
        setUploadInvoiceResult(msg);
      }
      return;
    }
    const notes = args.dueDate ? `[[status:pendente]] [[due:${args.dueDate}]]` : "[[status:pendente]]";
    const { error } = await supabase.from("expenses").insert({
      category: "Fatura Usina",
      description: args.description,
      amount: args.amount,
      reference_date: args.referenceDate,
      notes,
      attachment_path: attachmentPath,
    });
    if (error) {
      toast.error(error.message);
      setUploadInvoiceResult(error.message);
      return;
    }
    const msg = `Despesa "${args.description}" de ${monthLabelFromISO(args.referenceDate)} criada (${brl(args.amount)}) — aparece no Fluxo de Caixa como pendente.`;
    toast.success(msg);
    setUploadInvoiceResult(msg);
  }

  /** Conta de água do Demae a partir do PDF. */
  async function integrateDemaeBill(parsed: DemaeParsed, file: File) {
    if (parsed.matricula !== PLANT_MATRICULA) {
      const msg = `Matrícula ${parsed.matricula} não é da usina (é de outro imóvel).`;
      toast.error(msg);
      setUploadInvoiceResult(msg);
      return;
    }
    await integrateExpense({
      description: "Fatura Agua Usina",
      amount: parsed.total,
      referenceDate: `${parsed.referenceMonth}-01`,
      dueDate: parsed.due_date,
      file,
    });
  }

  /** Fatura da Equatorial a partir do PDF: cliente vira pendência; UC geradora vira despesa de energia. */
  async function integrateEquatorialBill(parsed: EquatorialParsed, file: File) {
    if (!data) return;
    const referenceDate = `${parsed.referenceMonth}-01`;
    if (parsed.uc_number === GENERATING_UC) {
      await integrateExpense({
        description: "Fatura Energia Usina",
        amount: parsed.distributor_invoice ?? 0,
        referenceDate,
        dueDate: parsed.due_date,
        file,
      });
      return;
    }
    const client = data.clients.find((c) => c.uc_number.replace(/\D/g, "") === parsed.uc_number);
    if (!client) {
      const msg = `UC ${parsed.uc_number} não é de nenhum cliente da usina.`;
      toast.error(msg);
      setUploadInvoiceResult(msg);
      return;
    }
    if (data.invoices.some((inv) => inv.client_id === client.id && inv.reference_date === referenceDate)) {
      const msg = `A fatura de ${monthLabelFromISO(referenceDate)} de ${client.name} já foi lançada.`;
      toast.error(msg);
      setUploadInvoiceResult(msg);
      return;
    }
    const attachmentUrl = await uploadInvoiceFile(`${client.id}/${Date.now()}.pdf`, file);
    const existingPending = data.pending.find((p) => p.client_id === client.id && p.reference_date === referenceDate);
    if (existingPending) {
      if (!existingPending.attachment_url && attachmentUrl) {
        await supabase.from("pending_invoice_imports").update({ attachment_url: attachmentUrl }).eq("id", existingPending.id);
        const msg = `A pendência de ${client.name} já existia — anexei o PDF nela.`;
        toast.success(msg);
        setUploadInvoiceResult(msg);
      } else {
        const msg = `Já existe uma pendência de ${client.name} para ${monthLabelFromISO(referenceDate)}.`;
        toast.error(msg);
        setUploadInvoiceResult(msg);
      }
      qc.invalidateQueries({ queryKey: ["faturas-page"] });
      return;
    }
    // Preço do mês: usa o da fatura; sem preço, busca em outra pendência ou fatura lançada do mês.
    let priceKw = parsed.price_kw ?? 0;
    let exactStr = parsed.price_kw !== null ? String(parsed.price_kw) : null;
    if (!priceKw) {
      const monthPending = data.pending.find((p) => p.reference_date.slice(0, 7) === parsed.referenceMonth && p.price_kw > 0);
      if (monthPending) {
        priceKw = monthPending.price_kw;
        exactStr = cleanExactPrice(monthPending);
      } else {
        const monthInvoice = data.invoices.find(
          (inv) => inv.reference_date.slice(0, 7) === parsed.referenceMonth && /\[\[price_kw_exact:([^\]]+)\]\]/.test(inv.notes ?? ""),
        );
        if (monthInvoice) {
          exactStr = monthInvoice.notes?.match(/\[\[price_kw_exact:([^\]]+)\]\]/)?.[1]?.trim() ?? null;
          priceKw = parseNumBR(exactStr ?? "0");
        }
      }
    }
    const { error } = await supabase.from("pending_invoice_imports").insert({
      client_id: client.id,
      uc_number: parsed.uc_number,
      reference_date: referenceDate,
      consumption_kw: parsed.consumption_kw ?? 0,
      price_kw: priceKw,
      price_kw_exact: exactStr,
      public_lighting: parsed.public_lighting ?? 0,
      interest_fine: parsed.interest_fine ?? 0,
      distributor_invoice: parsed.distributor_invoice ?? 0,
      due_date: parsed.due_date,
      attachment_url: attachmentUrl,
      source_pdf_filename: file.name,
      status: "pending",
    });
    if (error) {
      if (/duplicate key/i.test(error.message)) {
        const msg = `Já existe uma pendência de ${client.name} para ${monthLabelFromISO(referenceDate)}.`;
        toast.error(msg);
        setUploadInvoiceResult(msg);
      } else {
        toast.error(error.message);
        setUploadInvoiceResult(error.message);
      }
      return;
    }
    // Com preço: preenche as outras pendências do mês que estavam sem preço.
    if (priceKw > 0) {
      const blanks = data.pending.filter((p) => p.reference_date.slice(0, 7) === parsed.referenceMonth && !(p.price_kw > 0));
      for (const b of blanks) {
        await supabase.from("pending_invoice_imports").update({ price_kw: priceKw, price_kw_exact: exactStr }).eq("id", b.id);
      }
    }
    const msg = `Fatura de ${client.name} (${monthLabelFromISO(referenceDate)}) integrada — ícone pulsando ${priceKw > 0 ? "verde" : "vermelho (falta o preço do kW)"}.`;
    toast.success(msg);
    setUploadInvoiceResult(msg);
    qc.invalidateQueries({ queryKey: ["faturas-page"] });
  }

  /** Para quem vai a fatura lida e se dá para lançar — mostrado na conferência. */
  function describeImport(parsed: ParsedInvoicePdf): { target: string; error: string | null; note: string | null } {
    if (parsed.kind === "demae") {
      if (parsed.matricula !== PLANT_MATRICULA) {
        return { target: "Conta de água (Demae)", error: `Matrícula ${parsed.matricula} não é da usina (é de outro imóvel).`, note: null };
      }
      return { target: "Despesa: Fatura Agua Usina", error: null, note: null };
    }
    if (parsed.uc_number === GENERATING_UC) return { target: "Despesa: Fatura Energia Usina", error: null, note: null };
    const client = data?.clients.find((c) => c.uc_number.replace(/\D/g, "") === parsed.uc_number);
    if (!client) return { target: `UC ${parsed.uc_number}`, error: `A UC ${parsed.uc_number} não é de nenhum cliente da usina.`, note: null };
    const referenceDate = `${parsed.referenceMonth}-01`;
    if (data?.invoices.some((inv) => inv.client_id === client.id && inv.reference_date === referenceDate)) {
      return {
        target: `Fatura de ${client.name}`,
        error: `A fatura de ${monthLabelFromISO(referenceDate)} de ${client.name} já foi lançada.`,
        note: null,
      };
    }
    const hasPending = data?.pending.some((p) => p.client_id === client.id && p.reference_date === referenceDate);
    return {
      target: `Fatura de ${client.name}`,
      error: null,
      note: hasPending
        ? `Já existe uma pendência de ${client.name} para ${monthLabelFromISO(referenceDate)}. Confirmar só anexa o PDF nela.`
        : null,
    };
  }

  /** Lê o PDF anexado e abre a conferência — nada é gravado ainda. */
  async function handleInvoicePdfUpload(file: File) {
    if (!file || uploadingInvoice) return;
    setUploadingInvoice(true);
    setUploadInvoiceResult(null);
    try {
      const text = await extractPdfText(await file.arrayBuffer());
      const parsed = parseInvoiceText(text, file.name);
      if ("error" in parsed) {
        toast.error(parsed.error);
        setUploadInvoiceResult(parsed.error);
        return;
      }
      setImportReview({ parsed, file, ...describeImport(parsed) });
    } catch (err: any) {
      const msg = `Não consegui ler o PDF: ${err?.message ?? "erro desconhecido"}`;
      toast.error(msg);
      setUploadInvoiceResult(msg);
    } finally {
      setUploadingInvoice(false);
    }
  }

  /** "Confirmar lançamento" da conferência: integra com os valores revisados. */
  async function confirmImport(edited: ParsedInvoicePdf) {
    if (!importReview) return;
    if (edited.kind === "demae") await integrateDemaeBill(edited, importReview.file);
    else await integrateEquatorialBill(edited, importReview.file);
    setImportReview(null);
    qc.invalidateQueries({ queryKey: ["faturas-page"] });
  }

  // Mensagens de WhatsApp do mês selecionado na seção de fechamento.
  const waRows = (data.whatsapp ?? []).filter((w) => w.reference_month === waMonth);
  // Uma linha por cliente/mês na fila — é ela que diz quem já recebeu e quem falta.
  const waStatusByClient = new Map(waRows.map((w) => [w.client_id, w.status]));
  const waSent = waRows.filter((w) => w.status === "sent").length;
  const waPending = waRows.filter((w) => w.status === "pending").length;
  const waFailed = waRows.filter((w) => w.status === "failed").length;
  // Despesas do mês enviadas no grupo (fila expense_whatsapp_queue + despesa).
  // Mesmo recorte da prévia de despesas: mês da reference_date e categoria "Fatura Usina".
  const expenseById = new Map((data.expenses ?? []).map((e) => [e.id, e]));
  const waExpenseRows = (data.expenseWaQueue ?? [])
    .map((q) => ({ q, e: expenseById.get(q.expense_id) }))
    .filter((r): r is { q: ExpenseWhatsAppQueue; e: Expense } => !!r.e && r.e.reference_date.slice(0, 7) === waMonth && r.e.category === "Fatura Usina");
  const waExpenseSent = waExpenseRows.filter(({ q }) => q.status === "sent").length;
  const waExpensePending = waExpenseRows.filter(({ q }) => q.status === "pending").length;
  const waExpenseFailed = waExpenseRows.filter(({ q }) => q.status === "failed").length;
  // Selo de sessão do WhatsApp (gravado pelo remetente a cada 15 min).
  const waStatus = data.whatsappStatus ?? null;
  // Modelo da mensagem de fechamento (editável no diálogo "Editar mensagem").
  const waTemplate = data.waTemplate ?? null;
  // Espelho do diálogo "Editar mensagem": exemplo com os dados do Leomar (out/2026).
  const waTemplatePreview = buildWhatsAppMessage({
    clientName: "Leomar",
    referenceMonth: "2026-10",
    clientPays: 853.34,
    dueDate: "2026-11-07",
    pixKey: data.pixKey ?? undefined,
    template: waTemplateDraft,
  });

  /** Monta a prévia do fechamento do mês para o usuário analisar antes de enviar. Nada entra na fila aqui. */
  async function previewWhatsApp() {
    if (!data || !/^\d{4}-\d{2}$/.test(waMonth)) return;
    setWaSending(true);
    try {
      const [y, m] = waMonth.split("-").map(Number);
      const start = `${waMonth}-01`;
      const end = new Date(y, m, 1).toISOString().slice(0, 10);
      const { data: invs, error } = await supabase
        .from("invoices")
        .select("id,client_id,reference_date,consumption_kw,price_kw,public_lighting,interest_fine,value_without_plant,client_pays,notes,attachment_url")
        .gte("reference_date", start)
        .lt("reference_date", end);
      if (error) throw new Error(error.message);
      const queued = new Map<string, WhatsAppQueue>();
      for (const w of data.whatsapp ?? []) {
        if (w.reference_month !== waMonth) continue;
        if (!queued.has(w.client_id)) queued.set(w.client_id, w); // a lista vem por created_at desc: fica a mais recente
      }
      const rows: WhatsAppPreview[] = [];
      const skipped: string[] = [];
      for (const inv of invs ?? []) {
        const c = data.clients.find((x) => x.id === inv.client_id);
        if (!c || !c.active) continue;
        const q = queued.get(c.id);
        // Na fila (pendente): continua bloqueado para não mandar duas vezes.
        // Já enviado ou falhou: entra na prévia como reenvio, desmarcado por
        // padrão — só vai se ele marcar.
        if (q && q.status === "pending") { skipped.push(c.name); continue; }
        // Telefone não é obrigatório: no modo grupo o remetente envia para
        // o grupo e ignora o telefone; a coluna aceita string vazia.
        const phone = (c.phone ?? "").trim();
        rows.push({
          client_id: c.id,
          client_name: c.name,
          phone,
          reference_month: waMonth,
          queueId: q?.id ?? null,
          queueStatus: q?.status === "sent" ? "sent" : q?.status === "failed" ? "failed" : null,
          message_text: buildWhatsAppMessage({
            clientName: c.name,
            referenceMonth: waMonth,
            clientPays: Number(inv.client_pays),
            dueDate: invoiceDueDate(inv.notes) || null,
            pixKey: data.pixKey ?? undefined,
            template: waTemplate ?? undefined,
          }),
          table_data: {
            referenceMonth: waMonth,
            ucNumber: c.uc_number,
            consumptionKw: Number(inv.consumption_kw),
            priceKw: formatPriceKw(Number(inv.price_kw), invoiceExactPrice(inv.notes, Number(inv.price_kw))),
            publicLighting: Number(inv.public_lighting),
            interestFine: Number(inv.interest_fine),
            valueWithoutPlant: Number(inv.value_without_plant),
            clientPays: Number(inv.client_pays),
            discountPct: Number(c.discount_pct),
            color: c.color ?? CLIENT_COLORS[0],
          },
          attachment_path: inv.attachment_url ?? null,
        });
      }
      if (rows.length === 0) {
        toast.info("Nada novo para este mês.");
      }
      if (skipped.length > 0) toast.info(`Já na fila: ${skipped.join(", ")}`);
      setWaPreview(rows);
      // Reenvio começa desmarcado: nada já enviado vai de novo sem ele marcar.
      setWaSelected(new Set(rows.filter((r) => !r.queueId).map((r) => r.client_id)));
    } catch (e) {
      toast.error((e as Error)?.message || "Erro ao preparar mensagens");
    } finally {
      setWaSending(false);
    }
  }

  /** Confirma a prévia e coloca as mensagens na fila de envio (só as marcadas). */
  async function confirmWhatsApp() {
    if (!waPreview || waPreview.length === 0) return;
    const selected = waPreview.filter((p) => waSelected.has(p.client_id));
    if (selected.length === 0) {
      toast.info("Selecione ao menos um cliente para enviar.");
      return;
    }
    setWaConfirming(true);
    try {
      const fresh = selected.filter((p) => !p.queueId);
      const resends = selected.filter((p) => p.queueId);
      if (fresh.length > 0) {
        const { error: insError } = await supabase.from("whatsapp_queue").insert(
          fresh.map((p) => ({
            client_id: p.client_id,
            client_name: p.client_name,
            phone: p.phone,
            reference_month: p.reference_month,
            message_text: p.message_text,
            status: "pending",
            table_data: p.table_data,
            attachment_path: p.attachment_path,
          })),
        );
        if (insError) throw new Error(insError.message);
      }
      // Reenvio: volta a linha existente para pendente com o texto e a tabela
      // atuais (o banco não aceita duas linhas ativas do mesmo cliente/mês).
      for (const p of resends) {
        const { error: updError } = await supabase
          .from("whatsapp_queue")
          .update({
            status: "pending",
            error: null,
            sent_at: null,
            phone: p.phone,
            message_text: p.message_text,
            table_data: p.table_data,
            attachment_path: p.attachment_path,
          })
          .eq("id", p.queueId);
        if (updError) throw new Error(updError.message);
      }
      toast.success(`${selected.length} mensagem(ns) na fila para envio.`);
      setWaPreview(null);
      qc.invalidateQueries({ queryKey: ["faturas-page"] });
    } catch (e) {
      toast.error((e as Error)?.message || "Erro ao confirmar envio");
    } finally {
      setWaConfirming(false);
    }
  }

  /** Legenda curta do boleto no grupo (o irmão paga a despesa). */
  function buildExpenseWhatsAppMessage(e: { description: string }): string {
    if (/internet/i.test(e.description)) return "Internet Usina";
    if (/agua|água/i.test(e.description)) return "Fatura de agua Usina";
    return "Fatura de energia Usina";
  }

  /** Monta a prévia das despesas do mês para o grupo (só "Fatura Usina" com boleto). */
  function previewExpenseWhatsApp() {
    if (!data || !/^\d{4}-\d{2}$/.test(waMonth)) return;
    setExpenseWaSending(true);
    try {
      const already = new Set(
        (data.expenseWaQueue ?? []).filter((q) => q.status === "pending" || q.status === "sent").map((q) => q.expense_id),
      );
      const rows: ExpenseWhatsAppPreview[] = [];
      const skipped: string[] = [];
      const noAttachment: string[] = [];
      for (const e of data.expenses ?? []) {
        if (e.reference_date.slice(0, 7) !== waMonth) continue;
        if (e.category !== "Fatura Usina") continue;
        if (!e.attachment_path) { noAttachment.push(e.description); continue; }
        if (already.has(e.id)) { skipped.push(e.description); continue; }
        rows.push({
          expense_id: e.id,
          description: e.description,
          reference_date: e.reference_date,
          amount: Number(e.amount),
          message_text: buildExpenseWhatsAppMessage(e),
          attachment_path: e.attachment_path,
        });
      }
      if (rows.length === 0) {
        toast.info("Nada novo para este mês.");
      }
      if (noAttachment.length > 0) toast.warning(`Sem boleto anexado: ${noAttachment.join(", ")}`);
      if (skipped.length > 0) toast.info(`Já na fila: ${skipped.join(", ")}`);
      setExpenseWaPreview(rows);
      setExpenseWaSelected(new Set(rows.map((r) => r.expense_id)));
    } finally {
      setExpenseWaSending(false);
    }
  }

  /** Confirma a prévia e coloca os boletos na fila para o grupo (só os marcados). */
  async function confirmExpenseWhatsApp() {
    if (!expenseWaPreview || expenseWaPreview.length === 0) return;
    const selected = expenseWaPreview.filter((p) => expenseWaSelected.has(p.expense_id));
    if (selected.length === 0) {
      toast.info("Selecione ao menos uma despesa para enviar.");
      return;
    }
    setExpenseWaConfirming(true);
    try {
      const { error: insError } = await supabase.from("expense_whatsapp_queue").insert(
        selected.map((p) => ({
          expense_id: p.expense_id,
          message_text: p.message_text,
          attachment_path: p.attachment_path,
          status: "pending",
        })),
      );
      if (insError) {
        if (/duplicate key/i.test(insError.message)) {
          toast.error("Uma dessas despesas já está na fila ou já foi enviada ao grupo.");
          return;
        }
        throw new Error(insError.message);
      }
      toast.success(`${selected.length} boleto(s) na fila para envio no grupo.`);
      setExpenseWaPreview(null);
      qc.invalidateQueries({ queryKey: ["faturas-page"] });
    } catch (e) {
      toast.error((e as Error)?.message || "Erro ao confirmar envio");
    } finally {
      setExpenseWaConfirming(false);
    }
  }

  /** Salva o modelo da mensagem de fechamento (vazio = volta ao padrão). */
  async function saveWaTemplate() {
    setWaTemplateSaving(true);
    try {
      const value = waTemplateDraft.trim() ? waTemplateDraft : null;
      const { error } = await supabase.from("plant_config").upsert({ id: 1, whatsapp_message_template: value });
      if (error) throw new Error(error.message);
      toast.success("Mensagem salva. Vale a partir do próximo fechamento.");
      setWaTemplateOpen(false);
      qc.invalidateQueries({ queryKey: ["faturas-page"] });
    } catch (e) {
      toast.error((e as Error)?.message || "Erro ao salvar a mensagem");
    } finally {
      setWaTemplateSaving(false);
    }
  }

  /** Volta uma mensagem que falhou para a fila. */
  async function retryWhatsApp(id: string) {
    const { error: err } = await supabase
      .from("whatsapp_queue")
      .update({ status: "pending", error: null, sent_at: null })
      .eq("id", id);
    if (err) return toast.error(err.message);
    toast.success("Mensagem voltou para a fila");
    qc.invalidateQueries({ queryKey: ["faturas-page"] });
  }

  /** Monta o fechamento do mês para postar no grupo: um item por cliente ativo com fatura lançada (não precisa de telefone). */
  async function buildGroupPack() {
    if (!data || !/^\d{4}-\d{2}$/.test(waMonth)) return;
    setGroupLoading(true);
    try {
      const [y, m] = waMonth.split("-").map(Number);
      const start = `${waMonth}-01`;
      const end = new Date(y, m, 1).toISOString().slice(0, 10);
      const { data: invs, error } = await supabase
        .from("invoices")
        .select("id,client_id,reference_date,consumption_kw,price_kw,public_lighting,interest_fine,value_without_plant,client_pays,notes,attachment_url")
        .gte("reference_date", start)
        .lt("reference_date", end);
      if (error) throw new Error(error.message);
      const items: GroupPackItem[] = [];
      for (const c of data.clients) {
        if (!c.active) continue;
        const inv = (invs ?? []).find((i) => i.client_id === c.id);
        if (!inv) continue;
        items.push({
          client_id: c.id,
          client_name: c.name,
          caption: buildWhatsAppMessage({
            clientName: c.name,
            referenceMonth: waMonth,
            clientPays: Number(inv.client_pays),
            dueDate: invoiceDueDate(inv.notes) || null,
            pixKey: data.pixKey ?? undefined,
            template: waTemplate ?? undefined,
          }),
          table_data: {
            referenceMonth: waMonth,
            ucNumber: c.uc_number,
            consumptionKw: Number(inv.consumption_kw),
            priceKw: formatPriceKw(Number(inv.price_kw), invoiceExactPrice(inv.notes, Number(inv.price_kw))),
            publicLighting: Number(inv.public_lighting),
            interestFine: Number(inv.interest_fine),
            valueWithoutPlant: Number(inv.value_without_plant),
            clientPays: Number(inv.client_pays),
            discountPct: Number(c.discount_pct),
            color: c.color ?? CLIENT_COLORS[0],
          },
          attachment_path: inv.attachment_url ?? null,
        });
      }
      if (items.length === 0) toast.info("Nenhuma fatura lançada neste mês.");
      const missing = data.clients.filter((c) => c.active && !items.some((i) => i.client_id === c.id)).map((c) => c.name);
      if (items.length > 0 && missing.length > 0) toast.warning(`Ainda sem fatura no mês: ${missing.join(", ")}`);
      setGroupPack(items);
    } catch (e) {
      toast.error((e as Error)?.message || "Erro ao montar o fechamento");
    } finally {
      setGroupLoading(false);
    }
  }

  /** Copia a imagem da tabela (cola direto na conversa do WhatsApp). */
  async function copyGroupTable(it: GroupPackItem) {
    try {
      const png = renderWaTablePng(it.client_name, it.table_data);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      toast.success(`Tabela de ${it.client_name} copiada. Cole no WhatsApp.`);
    } catch (e) {
      toast.error("Não foi possível copiar a imagem. " + ((e as Error)?.message || ""));
    }
  }

  async function copyGroupCaption(it: GroupPackItem) {
    try {
      await navigator.clipboard.writeText(it.caption);
      toast.success("Legenda copiada.");
    } catch (e) {
      toast.error("Não foi possível copiar a legenda. " + ((e as Error)?.message || ""));
    }
  }

  /** Arquivos do cliente: imagem da tabela + PDF da fatura (quando houver). */
  async function groupFiles(it: GroupPackItem): Promise<File[]> {
    const png = await renderWaTablePng(it.client_name, it.table_data);
    const files = [new File([png], packFileName(it.client_name, waMonth, "tabela"), { type: "image/png" })];
    if (it.attachment_path) {
      const pdf = await fetchInvoicePdf(it.attachment_path);
      files.push(new File([pdf], packFileName(it.client_name, waMonth, "fatura"), { type: "application/pdf" }));
    }
    return files;
  }

  /** Celular: abre o compartilhar do sistema (escolhe WhatsApp → grupo) com tabela + PDF + legenda. */
  async function shareGroupItem(it: GroupPackItem) {
    setGroupBusy(it.client_id);
    try {
      const files = await groupFiles(it);
      if (navigator.canShare?.({ files })) {
        await navigator.share({ files, text: it.caption });
      } else {
        files.forEach((f) => saveBlob(f, f.name));
        await navigator.clipboard.writeText(it.caption).catch(() => undefined);
        toast.info("Este navegador não compartilha arquivos: baixei a tabela e o PDF e copiei a legenda.");
      }
    } catch (e) {
      if ((e as Error)?.name !== "AbortError") toast.error((e as Error)?.message || "Erro ao compartilhar");
    } finally {
      setGroupBusy(null);
    }
  }

  async function downloadGroupItem(it: GroupPackItem) {
    setGroupBusy(it.client_id);
    try {
      const files = await groupFiles(it);
      files.forEach((f) => saveBlob(f, f.name));
    } catch (e) {
      toast.error((e as Error)?.message || "Erro ao baixar");
    } finally {
      setGroupBusy(null);
    }
  }

  /** Baixa tabela + PDF de todos os clientes do mês, com nomes padronizados. */
  async function downloadGroupAll() {
    if (!groupPack) return;
    setGroupBusy("all");
    try {
      for (const it of groupPack) {
        const files = await groupFiles(it);
        for (const f of files) {
          saveBlob(f, f.name);
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      toast.success("Arquivos baixados.");
    } catch (e) {
      toast.error((e as Error)?.message || "Erro ao baixar");
    } finally {
      setGroupBusy(null);
    }
  }

  async function toggleActive(c: Client) {
    const { error: err } = await supabase.from("clients").update({ active: !c.active }).eq("id", c.id);
    if (err) return toast.error(err.message);
    toast.success(c.active ? "Cliente desativado" : "Cliente reativado");
    qc.invalidateQueries({ queryKey: ["faturas-page"] });
    qc.invalidateQueries({ queryKey: ["relatorio-page"] });
  }

  async function deleteClientForever(c: Client) {
    const typed = window.prompt(
      `EXCLUSÃO DEFINITIVA de "${c.name}".\n\nIsso apaga o cliente e TODOS os dados lançados (faturas, rateio e vínculos de acesso). Essa ação não pode ser desfeita.\n\nDigite EXCLUIR para confirmar:`,
    );
    if (typed?.trim().toUpperCase() !== "EXCLUIR") return;
    const inv = await supabase.from("invoices").delete().eq("client_id", c.id);
    if (inv.error) return toast.error(inv.error.message);
    const alloc = await supabase.from("client_allocations").delete().eq("client_id", c.id);
    if (alloc.error) return toast.error(alloc.error.message);
    await supabase.from("user_clients").delete().eq("client_id", c.id);
    const cli = await supabase.from("clients").delete().eq("id", c.id);
    if (cli.error) return toast.error(cli.error.message);
    toast.success(`Cliente ${c.name} excluído definitivamente`);
    qc.invalidateQueries({ queryKey: ["faturas-page"] });
    qc.invalidateQueries({ queryKey: ["relatorio-page"] });
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <div className="grid gap-3 sm:flex sm:items-center sm:justify-between">
        <div>
          <h1 className="truncate text-3xl font-bold tracking-tight text-foreground">Faturas</h1>
          <p className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground light:text-emerald-600">
            {active.length} ativos · {inactive.length} inativos
          </p>
        </div>
        <div className="flex flex-wrap gap-2 [&>*]:flex-1 sm:[&>*]:flex-none">
          <Button
            variant="outline"
            onClick={() => setShowInactive((v) => !v)}
            className="glass-card border-border bg-accent text-muted-foreground hover:text-foreground rounded-lg"
          >
            {showInactive ? "Ver ativos" : "Ver inativos"}
          </Button>
          {bulkTargets.length > 0 && (
            <Button
              onClick={() => setBulkOpen(true)}
              disabled={bulkRunning}
              className="gap-2 bg-emerald-600 hover:bg-emerald-600/90 text-white rounded-lg px-4 py-2 font-bold shadow-lg shadow-emerald-600/20 transition-all active:scale-95"
            >
              <Zap className="h-4 w-4" /> Lançar todas ({bulkTargets.length})
            </Button>
          )}
          <Button
            onClick={() => setNewClientOpen(true)}
            className="gap-2 bg-primary hover:bg-primary/90 text-primary-foreground rounded-lg px-4 py-2 font-bold shadow-lg shadow-primary/20 transition-all active:scale-95"
          >
            <Plus className="h-4 w-4" /> Novo Cliente
          </Button>
        </div>
      </div>

      {/* Mensagens WhatsApp — fechamento mensal */}
      <Card className="glass-card border-border p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <img src="/whatsapp-logo.svg" alt="WhatsApp" className="h-7 w-7 shrink-0" />
            <div className="flex flex-col items-start gap-0.5">
              <h2 className="text-lg font-bold leading-tight text-foreground">Mensagens WhatsApp</h2>
              {waStatus ? (
                <span
                  title={`Verificado em ${new Date(waStatus.checked_at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`}
                  className={`flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-bold ${
                    waStatus.linked ? "bg-emerald-500/15 text-emerald-600" : "bg-red-500/15 text-red-600"
                  }`}
                >
                  <span className={`h-2 w-2 rounded-full ${waStatus.linked ? "bg-emerald-500 animate-pulse" : "bg-red-500"}`} />
                  {waStatus.linked ? "Conectado" : "Desconectado"}
                </span>
              ) : null}
            </div>
          </div>
          <div className="flex flex-1 justify-center">
            <MonthYearSelect value={waMonth} onChange={setWaMonth} monthClassName="w-36" yearClassName="w-24" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={previewWhatsApp}
              disabled={waSending}
              className="gap-2 bg-primary hover:bg-primary/90 text-primary-foreground rounded-lg px-4 py-2 font-bold shadow-lg shadow-primary/20 transition-all active:scale-95"
            >
              {waSending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              Enviar Faturas
            </Button>
            <Button
              onClick={previewExpenseWhatsApp}
              disabled={expenseWaSending}
              className="gap-2 bg-primary hover:bg-primary/90 text-primary-foreground rounded-lg px-4 py-2 font-bold shadow-lg shadow-primary/20 transition-all active:scale-95"
            >
              {expenseWaSending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              Enviar Despesas
            </Button>
            <Button
              onClick={buildGroupPack}
              disabled={groupLoading}
              className="gap-2 bg-emerald-600 hover:bg-emerald-600/90 text-white rounded-lg px-4 py-2 font-bold shadow-lg shadow-emerald-600/20 transition-all active:scale-95"
            >
              {groupLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Users className="h-4 w-4" />}
              Fechamento p/ grupo
            </Button>
            <Button variant="outline" onClick={() => { setWaTemplateDraft(waTemplate ?? DEFAULT_WHATSAPP_TEMPLATE); setWaTemplateOpen(true); }} className="gap-2">
              <Pencil className="h-4 w-4" />
              Editar mensagem
            </Button>
            <Button variant="outline" onClick={() => setWaHistoryOpen(true)} className="gap-2">
              <History className="h-4 w-4" />
              Histórico de envios{waRows.length + waExpenseRows.length > 0 ? ` (${waRows.length + waExpenseRows.length})` : ""}
            </Button>
          </div>
        </div>
        {groupPack !== null && groupPack.length > 0 ? (
          <div className="space-y-3 rounded-lg border border-emerald-600/40 bg-emerald-600/5 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-foreground">Fechamento para o grupo — {monthLabelFromISO(`${waMonth}-01`)} ({groupPack.length} clientes)</h3>
                <p className="text-xs text-muted-foreground">No celular, "Compartilhar" manda tabela + fatura + legenda direto para o WhatsApp.</p>
              </div>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setGroupPack(null)}>
                  Fechar
                </Button>
                <Button size="sm" onClick={downloadGroupAll} disabled={groupBusy !== null} className="gap-2 bg-emerald-600 hover:bg-emerald-600/90 text-white">
                  {groupBusy === "all" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                  Baixar tudo
                </Button>
              </div>
            </div>
            {groupPack.map((it) => (
              <div key={it.client_id} className="space-y-2 rounded-lg border border-border bg-background p-3">
                <WaTablePreview clientName={it.client_name} tableData={it.table_data} />
                <p className="whitespace-pre-line text-xs text-muted-foreground">{renderWaText(it.caption)}</p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" onClick={() => shareGroupItem(it)} disabled={groupBusy !== null} className="gap-1 bg-emerald-600 hover:bg-emerald-600/90 text-white">
                    {groupBusy === it.client_id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Share2 className="h-3.5 w-3.5" />}
                    Compartilhar
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => copyGroupTable(it)} className="gap-1">
                    <Copy className="h-3.5 w-3.5" /> Copiar tabela
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => copyGroupCaption(it)} className="gap-1">
                    <Copy className="h-3.5 w-3.5" /> Copiar legenda
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => downloadGroupItem(it)} disabled={groupBusy !== null} className="gap-1">
                    <Download className="h-3.5 w-3.5" /> Baixar tabela + PDF
                  </Button>
                  {it.attachment_path ? (
                    <Button variant="outline" size="sm" onClick={() => openWaPdf(`Fatura — ${it.client_name}`, it.attachment_path!)} className="gap-1">
                      <Paperclip className="h-3.5 w-3.5" /> Ver fatura
                    </Button>
                  ) : (
                    <span className="self-center text-xs text-amber-600">Sem PDF da fatura neste lançamento</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : null}
        {waPreview !== null && waPreview.length > 0 ? (
          <div className="space-y-3 rounded-lg border border-primary/40 bg-primary/5 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-foreground">Prévia do que será enviado — confira antes de confirmar</h3>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setWaPreview(null)}>
                  Cancelar
                </Button>
                <Button size="sm" onClick={confirmWhatsApp} disabled={waConfirming} className="gap-2">
                  {waConfirming ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                  Confirmar envio ({waPreview.filter((p) => waSelected.has(p.client_id)).length})
                </Button>
              </div>
            </div>
            {waPreview.map((p) => (
              <div key={p.client_id} className="space-y-2 rounded-lg border border-border bg-background p-3">
                <label className="flex cursor-pointer items-center gap-2 text-sm font-bold text-foreground">
                  <Checkbox
                    checked={waSelected.has(p.client_id)}
                    onCheckedChange={(v) => {
                      setWaSelected((prev) => {
                        const next = new Set(prev);
                        if (v) next.add(p.client_id);
                        else next.delete(p.client_id);
                        return next;
                      });
                    }}
                  />
                  {p.queueStatus ? `Reenviar — ${p.client_name}` : `Enviar — ${p.client_name}`}
                  {p.queueStatus ? (
                    <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-bold text-amber-600">
                      {p.queueStatus === "sent" ? "Já enviado" : "Falhou"}
                    </span>
                  ) : null}
                </label>
                <WaTablePreview clientName={p.client_name} tableData={p.table_data} />
                <p className="whitespace-pre-line text-xs text-muted-foreground">{p.message_text}</p>
                {p.attachment_path ? (
                  <Button variant="outline" size="sm" onClick={() => openWaPdf(`Fatura — ${p.client_name}`, p.attachment_path!)} className="gap-1">
                    <Paperclip className="h-3.5 w-3.5" />
                    Ver fatura (PDF)
                  </Button>
                ) : (
                  <p className="text-xs text-muted-foreground">Sem PDF da fatura neste lançamento</p>
                )}
              </div>
            ))}
          </div>
        ) : null}
        {expenseWaPreview !== null && expenseWaPreview.length > 0 ? (
          <div className="space-y-3 rounded-lg border border-primary/40 bg-primary/5 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-foreground">Prévia das despesas — confira antes de confirmar</h3>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setExpenseWaPreview(null)}>
                  Cancelar
                </Button>
                <Button size="sm" onClick={confirmExpenseWhatsApp} disabled={expenseWaConfirming} className="gap-2">
                  {expenseWaConfirming ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                  Confirmar envio ({expenseWaPreview.filter((p) => expenseWaSelected.has(p.expense_id)).length})
                </Button>
              </div>
            </div>
            {expenseWaPreview.map((p) => (
              <div key={p.expense_id} className="space-y-2 rounded-lg border border-border bg-background p-3">
                <label className="flex cursor-pointer items-center gap-2 text-sm font-bold text-foreground">
                  <Checkbox
                    checked={expenseWaSelected.has(p.expense_id)}
                    onCheckedChange={(v) => {
                      setExpenseWaSelected((prev) => {
                        const next = new Set(prev);
                        if (v) next.add(p.expense_id);
                        else next.delete(p.expense_id);
                        return next;
                      });
                    }}
                  />
                  Enviar — {p.description}
                </label>
                <div className="text-sm text-muted-foreground">
                  {monthLabelFromISO(p.reference_date)} · {brl(p.amount)}
                </div>
                <p className="whitespace-pre-line text-xs text-muted-foreground">{p.message_text}</p>
                <Button variant="outline" size="sm" onClick={() => openWaPdf(`Boleto — ${p.description}`, p.attachment_path)} className="gap-1">
                  <Paperclip className="h-3.5 w-3.5" />
                  Ver boleto (PDF)
                </Button>
              </div>
            ))}
          </div>
        ) : null}
      </Card>

      {/* Histórico de envios do mês — abre por botão para a tela não encher. Toque em um cliente para conferir o que foi enviado. */}
      <Dialog open={waHistoryOpen} onOpenChange={(o) => { setWaHistoryOpen(o); if (!o) { setWaExpanded(null); setWaExpenseExpanded(null); } }}>
        <DialogContent aria-describedby={undefined} className="glass-card border-border text-foreground max-h-[90vh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Histórico de envios — {monthLabelFromISO(`${waMonth}-01`)}</DialogTitle>
          </DialogHeader>
          <p className="text-sm font-bold text-foreground">Faturas</p>
          <p className="text-xs text-muted-foreground">
            {waSent} enviada(s) · {waPending} na fila · {waFailed} falhou(aram). Toque em um cliente para conferir a tabela, a mensagem e o anexo.
          </p>
          {waRows.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhuma mensagem neste mês.</p>
          ) : (
            <ul className="space-y-2">
              {waRows.map((w) => (
                <li key={w.id} className="rounded-lg border border-border bg-accent/40">
                  <button
                    onClick={() => setWaExpanded((v) => (v === w.id ? null : w.id))}
                    className="flex w-full flex-wrap items-center justify-between gap-2 p-3 text-left"
                  >
                    <span className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-bold text-foreground">{w.client_name}</span>
                      <span className="text-muted-foreground">{w.phone}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                          w.status === "sent"
                            ? "bg-emerald-500/15 text-emerald-600"
                            : w.status === "failed"
                              ? "bg-red-500/15 text-red-600"
                              : "bg-amber-500/15 text-amber-600"
                        }`}
                      >
                        {w.status === "sent" ? "Enviada" : w.status === "failed" ? "Falhou" : "Na fila"}
                      </span>
                      {w.sent_at ? (
                        <span className="text-xs text-muted-foreground">
                          {new Date(w.sent_at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                        </span>
                      ) : null}
                    </span>
                    <ChevronDown className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${waExpanded === w.id ? "rotate-180" : ""}`} />
                  </button>
                  {waExpanded === w.id ? (
                    <div className="space-y-2 border-t border-border p-3">
                      {w.table_data ? <WaTablePreview clientName={w.client_name} tableData={w.table_data} /> : null}
                      <p className="whitespace-pre-line break-words text-xs text-muted-foreground">{w.message_text}</p>
                      {w.attachment_path ? (
                        <Button variant="outline" size="sm" onClick={() => { if (w.attachment_path) void openWaPdf(`Fatura — ${w.client_name}`, w.attachment_path); }} className="gap-1">
                          <Paperclip className="h-3.5 w-3.5" />
                          Ver fatura (PDF)
                        </Button>
                      ) : (
                        <p className="text-xs text-muted-foreground">Sem PDF da fatura neste lançamento</p>
                      )}
                      {w.error ? <p className="text-xs text-red-500">{w.error}</p> : null}
                      {w.status === "failed" ? (
                        <Button variant="outline" size="sm" onClick={() => retryWhatsApp(w.id)} className="gap-1">
                          <RefreshCw className="h-3.5 w-3.5" /> Reenviar
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <p className="mt-4 text-sm font-bold text-foreground">Despesas</p>
          <p className="text-xs text-muted-foreground">
            {waExpenseSent} enviada(s) · {waExpensePending} na fila · {waExpenseFailed} falhou(aram). Toque em uma despesa para conferir a mensagem e o boleto.
          </p>
          {waExpenseRows.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhuma despesa enviada neste mês.</p>
          ) : (
            <ul className="space-y-2">
              {waExpenseRows.map(({ q, e }) => (
                <li key={q.id} className="rounded-lg border border-border bg-accent/40">
                  <button
                    onClick={() => setWaExpenseExpanded((v) => (v === q.id ? null : q.id))}
                    className="flex w-full flex-wrap items-center justify-between gap-2 p-3 text-left"
                  >
                    <span className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-bold text-foreground">{buildExpenseWhatsAppMessage(e)}</span>
                      <span className="text-muted-foreground">{brl(Number(e.amount))}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                          q.status === "sent"
                            ? "bg-emerald-500/15 text-emerald-600"
                            : q.status === "failed"
                              ? "bg-red-500/15 text-red-600"
                              : "bg-amber-500/15 text-amber-600"
                        }`}
                      >
                        {q.status === "sent" ? "Enviada" : q.status === "failed" ? "Falhou" : "Na fila"}
                      </span>
                      {q.sent_at ? (
                        <span className="text-xs text-muted-foreground">
                          {new Date(q.sent_at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                        </span>
                      ) : null}
                    </span>
                    <ChevronDown className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${waExpenseExpanded === q.id ? "rotate-180" : ""}`} />
                  </button>
                  {waExpenseExpanded === q.id ? (
                    <div className="space-y-2 border-t border-border p-3">
                      <p className="whitespace-pre-line break-words text-xs text-muted-foreground">{q.message_text}</p>
                      {e.attachment_path ? (
                        <Button variant="outline" size="sm" onClick={() => { if (e.attachment_path) void openWaPdf(`Boleto — ${buildExpenseWhatsAppMessage(e)}`, e.attachment_path); }} className="gap-1">
                          <Paperclip className="h-3.5 w-3.5" />
                          Ver boleto (PDF)
                        </Button>
                      ) : (
                        <p className="text-xs text-muted-foreground">Sem boleto anexado nesta despesa</p>
                      )}
                      {q.error ? <p className="text-xs text-red-500">{q.error}</p> : null}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>

      {/* Visualizador do PDF da fatura — dentro do app, sem abrir nova aba. */}
      <Dialog open={waPdf !== null} onOpenChange={(o) => { if (!o) closeWaPdf(); }}>
        <DialogContent aria-describedby={undefined} className="glass-card border-border text-foreground max-h-[90vh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{waPdf?.title ?? "Fatura"}</DialogTitle>
          </DialogHeader>
          {waPdf?.loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin" /> Carregando fatura...
            </div>
          ) : waPdf?.error ? (
            <p className="text-sm text-red-500">{waPdf.error}</p>
          ) : waPdf?.url ? (
            <div className="space-y-3">
              <PdfViewer url={waPdf.url} />
              <a href={waPdf.url} download={waPdf.fileName} className="inline-flex items-center gap-1 text-sm font-bold text-primary hover:underline">
                <Paperclip className="h-3.5 w-3.5" /> Baixar PDF
              </a>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Editar a mensagem de fechamento — o modelo fica em plant_config e vale para a prévia e para o envio automático. */}
      <Dialog open={waTemplateOpen} onOpenChange={setWaTemplateOpen}>
        <DialogContent aria-describedby={undefined} className="glass-card border-border text-foreground max-h-[90vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Mensagem de fechamento</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <Textarea
              value={waTemplateDraft}
              onChange={(e) => setWaTemplateDraft(e.target.value)}
              rows={7}
              className="mt-1 font-mono text-sm"
            />
            <div>
              <Label>Como o cliente vai ver</Label>
              <div className="mt-1 whitespace-pre-wrap rounded-lg bg-[#d9fdd3] p-3 text-sm text-gray-900">
                {renderWaText(waTemplatePreview)}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">Exemplo com os dados do Leomar (outubro/2026).</p>
            </div>
            <div className="rounded-lg bg-accent p-3 text-xs text-muted-foreground space-y-1">
              <p className="font-bold text-foreground">O que vai no lugar de cada código:</p>
              <p><code className="font-bold text-foreground">{"{nome}"}</code> — nome do cliente</p>
              <p><code className="font-bold text-foreground">{"{mes}"}</code> — mês de referência (ex.: novembro)</p>
              <p><code className="font-bold text-foreground">{"{valor}"}</code> — valor a pagar (ex.: R$ 553,03)</p>
              <p><code className="font-bold text-foreground">{"{vencimento}"}</code> — já vem com &quot; com vencimento dia 17/11/2026&quot; (some se não houver vencimento)</p>
              <p><code className="font-bold text-foreground">{"{chave_pix}"}</code> — chave Pix (a linha inteira some se não houver chave cadastrada)</p>
            </div>
          </div>
          <DialogFooter className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={() => setWaTemplateDraft(DEFAULT_WHATSAPP_TEMPLATE)}
              disabled={waTemplateSaving}
            >
              Restaurar padrão
            </Button>
            <Button variant="outline" onClick={() => setWaTemplateOpen(false)} disabled={waTemplateSaving}>
              Cancelar
            </Button>
            <Button onClick={saveWaTemplate} disabled={waTemplateSaving}>
              {waTemplateSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : "Salvar"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {shown.length === 0 && (
        <Card className="glass-card border-border p-10 text-center text-muted-foreground">
          {showInactive ? "Nenhum cliente inativo." : "Nenhum cliente cadastrado. Clique em Novo Cliente."}
        </Card>
      )}

      {/* Anexar fatura em PDF — quando a fatura não chegou por e-mail. */}
      <Card className="glass-card border-border p-5 space-y-3">
        <h2 className="text-base font-bold text-foreground">Anexar fatura para lançamento</h2>
        <div>
          <Button variant="outline" type="button" className="gap-2 relative" disabled={uploadingInvoice} asChild>
            <label className="cursor-pointer">
              <Paperclip className="h-4 w-4" />
              {uploadingInvoice ? "Lendo PDF…" : "Selecionar PDF"}
              <input
                type="file"
                accept="application/pdf"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleInvoicePdfUpload(f);
                  e.target.value = "";
                }}
              />
            </label>
          </Button>
        </div>
        {uploadInvoiceResult && <p className="text-sm text-muted-foreground">{uploadInvoiceResult}</p>}
        {importReview && (
          <ImportReviewDialog
            parsed={importReview.parsed}
            fileName={importReview.file.name}
            target={importReview.target}
            error={importReview.error}
            note={importReview.note}
            onCancel={() => {
              setImportReview(null);
              setUploadInvoiceResult("Importação cancelada — nada foi lançado.");
            }}
            onConfirm={confirmImport}
          />
        )}
      </Card>

      <div className="grid grid-cols-1 gap-4 xs:grid-cols-2 lg:grid-cols-3 [&>*]:glass-card-interactive">
        {shown.map((c) => {
          const pend = pendingByClient.get(c.id);
          const pendComplete = pend ? isPendingComplete(pend) : false;
          return (
            <Card key={c.id} className="glass-card relative overflow-hidden p-5" style={{ borderLeft: `4px solid ${c.color}` }}>
            <div className="mb-3 flex w-full items-start justify-between text-left">
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => handleLaunchClick(c)}
                  className={`flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full text-sm font-bold text-white shadow-sm ${
                    pend ? `animate-pulse ring-2 ${pendComplete ? "ring-emerald-400" : "ring-red-500"}` : ""
                  }`}
                  style={{ backgroundColor: c.color }}
                  title={
                    pend
                      ? pendComplete
                        ? `Fatura de ${monthLabelFromISO(pend.reference_date)} pronta para importar — clique em Lançar`
                        : `Fatura de ${monthLabelFromISO(pend.reference_date)} aguardando dados (falta o preço do kW) — clique para escolher`
                      : undefined
                  }
                  aria-label={pend ? `Fatura de ${c.name} aguardando importação` : c.name}
                >
                  {initial(c.name)}
                </button>
                <div className="min-w-0">
                  <div className="truncate font-bold text-sm text-foreground">{c.name}</div>
                  <div className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                    UC {c.uc_number}
                  </div>
                </div>
              </div>
              <div className="flex gap-1">
                <button
                  onClick={() => setEditClient(c)}
                  className="p-1.5 text-muted-foreground hover:text-foreground transition-colors"
                  aria-label={`Editar ${c.name}`}
                >
                  <Settings className="h-4 w-4" />
                </button>
                <button
                  onClick={() => toggleActive(c)}
                  className="p-1.5 text-slate-400 hover:text-slate-700 transition-colors"
                  title={c.active ? "Desativar" : "Ativar"}
                  aria-label={c.active ? `Desativar ${c.name}` : `Ativar ${c.name}`}
                >
                  {c.active ? <PowerOff className="h-4 w-4" /> : <Power className="h-4 w-4" />}
                </button>
              </div>
            </div>
            <div className="mb-4 flex flex-wrap gap-x-3 gap-y-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
              <span className="flex items-center gap-1">
                <Zap className="h-3 w-3" /> 1 UC
              </span>
              <span className="flex items-center gap-1">
                <FileText className="h-3 w-3" />
                {invCount(c.id)} {invCount(c.id) === 1 ? "fatura" : "faturas"}
              </span>
              {data.invoices.some((i) => i.client_id === c.id && i.attachment_url) && (
                <span className="flex items-center gap-1 text-muted-foreground">
                  <Paperclip className="h-3 w-3" /> Anexos
                </span>
              )}
              {c.active &&
                (launchedInMonth.has(c.id) ? (
                  <span className="flex items-center gap-1 text-emerald-600">
                    <Check className="h-3 w-3" /> {monthShort} lançada
                  </span>
                ) : (
                  <span className="flex items-center gap-1 text-amber-600">
                    <Clock className="h-3 w-3" /> {monthShort} falta
                  </span>
                ))}
              {waStatusByClient.get(c.id) === "sent" ? (
                <span className="flex items-center gap-1 text-emerald-600">
                  <Check className="h-3 w-3" /> WhatsApp enviado
                </span>
              ) : waStatusByClient.get(c.id) === "pending" ? (
                <span className="flex items-center gap-1 text-amber-600">
                  <MessageCircle className="h-3 w-3" /> Na fila
                </span>
              ) : waStatusByClient.get(c.id) === "failed" ? (
                <span className="flex items-center gap-1 text-red-600">
                  <MessageCircle className="h-3 w-3" /> Falhou
                </span>
              ) : null}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Button
                size="sm"
                className="w-full gap-2 transition-all hover:opacity-90 text-white font-bold rounded-lg px-3 py-1.5 border-0 text-[11px] uppercase tracking-wider"
                style={getClientButtonStyles(c.color)}
                onClick={() => handleLaunchClick(c)}
                disabled={!c.active}
              >
                <Plus className="h-3 w-3 text-white" />
                <span>Lançar</span>
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="w-full gap-2 border border-border bg-accent text-muted-foreground hover:bg-accent/80 rounded-lg px-3 py-1.5 font-bold text-[11px] uppercase tracking-wider transition-all"
                onClick={() => setHistoryFor(c)}
              >
                <Eye className="h-3 w-3 text-muted-foreground" /> Histórico
              </Button>
            </div>
            {!c.active && (
              <Button
                variant="outline"
                className="mt-2 w-full gap-2 border border-red-500/20 bg-red-500/10 text-red-400 hover:bg-red-500/20 rounded-lg px-4 py-2 transition-all"
                onClick={() => deleteClientForever(c)}
              >
                <ShieldAlert className="h-4 w-4" /> Excluir definitivo
              </Button>
            )}
            </Card>
          );
        })}
      </div>

      {(newClientOpen || editClient) && (
        <ClientDialog
          client={editClient}
          open
          onClose={() => {
            setNewClientOpen(false);
            setEditClient(null);
          }}
        />
      )}
      {invoiceFor && (
        <InvoiceDialog
          client={invoiceFor}
          pending={pendingByClient.get(invoiceFor.id) ?? null}
          onClose={() => setInvoiceFor(null)}
        />
      )}
      {historyFor && (
        <HistoryDialog
          client={historyFor}
          pending={pendingByClient.get(historyFor.id) ?? null}
          onClose={() => setHistoryFor(null)}
        />
      )}
      {pendingChoice && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setPendingChoice(null);
          }}
        >
          <DialogContent aria-describedby={undefined}>
            <DialogHeader>
              <DialogTitle>Falta informação na fatura</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">
              A fatura de {monthLabelFromISO(pendingChoice.pending.reference_date)} de{" "}
              {pendingChoice.client.name} chegou sem{" "}
              {missingPendingInfo(pendingChoice.pending).join(", ")}.
            </p>
            <p className="text-sm text-muted-foreground">
              Se aguardar, o ícone continua pulsando em vermelho até os dados chegarem — quando a
              fatura ficar completa, ele fica verde. Se preencher manualmente, o lançamento abre
              agora para você digitar o que falta.
            </p>
            <DialogFooter>
              <Button variant="outline" onClick={() => setPendingChoice(null)}>
                Aguardar dados
              </Button>
              <Button
                onClick={() => {
                  setInvoiceFor(pendingChoice.client);
                  setPendingChoice(null);
                }}
              >
                Preencher manualmente
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {bulkOpen && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !bulkRunning) setBulkOpen(false);
          }}
        >
          <DialogContent aria-describedby={undefined}>
            <DialogHeader>
              <DialogTitle>Lançar todas as faturas completas</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground">
              {bulkTargets.length} fatura{bulkTargets.length === 1 ? "" : "s"} pronta{bulkTargets.length === 1 ? "" : "s"} para lançar de uma vez.
              {incompletePendings.length > 0
                ? ` ${incompletePendings.length} incompleta${incompletePendings.length === 1 ? "" : "s"} fica${incompletePendings.length === 1 ? "" : "m"} aguardando dados.`
                : ""}
            </p>
            <div className="max-h-64 space-y-1 overflow-y-auto">
              {bulkTargets.map((p) => {
                const client = clientById.get(p.client_id);
                if (!client) return null;
                const { cPaga } = launchValuesFromPending(client, p);
                return (
                  <div key={p.id} className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-sm">
                    <span className="font-medium text-foreground">
                      {client.name} · {monthLabelFromISO(p.reference_date)}
                    </span>
                    <span className="num font-semibold text-foreground">{brl(cPaga)}</span>
                  </div>
                );
              })}
            </div>
            <div className="space-y-2">
              <Label>Status das faturas lançadas</Label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setBulkStatus("pendente")}
                  className={`h-9 px-4 rounded-lg text-[11px] font-bold uppercase tracking-wider border transition-all ${
                    bulkStatus === "pendente"
                      ? "bg-amber-500 text-white border-amber-500"
                      : "bg-background border-border text-muted-foreground hover:border-amber-500"
                  }`}
                >
                  Pendente
                </button>
                <button
                  type="button"
                  onClick={() => setBulkStatus("pago")}
                  className={`h-9 px-4 rounded-lg text-[11px] font-bold uppercase tracking-wider border transition-all ${
                    bulkStatus === "pago"
                      ? "bg-emerald-600 text-white border-emerald-600"
                      : "bg-background border-border text-muted-foreground hover:border-emerald-500"
                  }`}
                >
                  Pago
                </button>
              </div>
              <p className="text-xs text-muted-foreground">Pendente = o cliente ainda não pagou. Mude para Pago se já recebeu.</p>
            </div>
            {bulkProgress && (
              <p className="text-sm font-medium text-foreground">
                Lançando {bulkProgress.done} de {bulkProgress.total}…
              </p>
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => setBulkOpen(false)} disabled={bulkRunning}>
                Cancelar
              </Button>
              <Button onClick={runBulkLaunch} disabled={bulkRunning}>
                {bulkRunning
                  ? `Lançando… ${bulkProgress?.done ?? 0}/${bulkProgress?.total ?? 0}`
                  : `Lançar ${bulkTargets.length} fatura${bulkTargets.length === 1 ? "" : "s"}`}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function ClientDialog({ client, open, onClose }: { client: Client | null; open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({
    name: client?.name ?? "",
    phone: client?.phone ?? "",
    email: client?.email ?? "",
    color: client?.color ?? CLIENT_COLORS[0],
    uc_number: client?.uc_number ?? "",
    notes: client?.notes ?? "",
    discount_pct: client?.discount_pct ?? 30,
    public_lighting_value: client?.public_lighting_value ?? 0,
  });
  const [saving, setSaving] = useState(false);

  async function submit() {
    if (!f.name.trim() || !f.uc_number.trim()) {
      toast.error("Nome e Número da UC são obrigatórios");
      return;
    }
    setSaving(true);
    const payload = {
      name: f.name.trim(),
      phone: f.phone || null,
      email: f.email || null,
      color: f.color,
      uc_number: f.uc_number.trim(),
      notes: f.notes || null,
      discount_pct: Number(f.discount_pct),
      public_lighting_value: Number(f.public_lighting_value),
    };
    const res = client
      ? await supabase.from("clients").update(payload).eq("id", client.id)
      : await supabase.from("clients").insert(payload);
    setSaving(false);
    if (res.error) return toast.error(res.error.message);
    toast.success(client ? "Cliente atualizado" : "Cliente criado");
    qc.invalidateQueries({ queryKey: ["faturas-page"] });
    qc.invalidateQueries({ queryKey: ["relatorio-page"] });
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent aria-describedby={undefined} className="glass-card border-border text-foreground max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-foreground dark:text-glow">
            {client ? "Editar Cliente" : "Novo Cliente"}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <Label className="text-muted-foreground">Nome Completo *</Label>
            <Input
              value={f.name}
              onChange={(e) => setF({ ...f, name: e.target.value })}
              placeholder="Ex: Pantera's Bar"
              className="bg-input border-border text-foreground"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label className="text-muted-foreground">Telefone</Label>
              <Input
                value={f.phone}
                onChange={(e) => setF({ ...f, phone: e.target.value })}
                placeholder="(00) 00000-0000"
                className="bg-input border-border text-foreground"
              />
            </div>
            <div>
              <Label className="text-muted-foreground">E-mail</Label>
              <Input
                value={f.email}
                onChange={(e) => setF({ ...f, email: e.target.value })}
                placeholder="email@exemplo.com"
                className="bg-input border-border text-foreground"
              />
            </div>
          </div>
          <div>
            <Label className="text-muted-foreground">Cor do Cliente</Label>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {CLIENT_COLORS.map((col) => (
                <button
                  key={col}
                  type="button"
                  onClick={() => setF({ ...f, color: col })}
                  className={`h-8 w-8 rounded-full ring-offset-2 transition-all ${
                    f.color === col ? "ring-2 ring-foreground scale-110" : "hover:scale-105"
                  }`}
                  style={{ backgroundColor: col }}
                />
              ))}
            </div>
          </div>
          <div>
            <Label className="text-muted-foreground">Número da UC *</Label>
            <Input
              value={f.uc_number}
              onChange={(e) => setF({ ...f, uc_number: e.target.value })}
              placeholder="Ex: 303007001223"
              className="bg-input border-border text-foreground"
            />
          </div>
          <div>
            <Label className="text-muted-foreground">Observações</Label>
            <Textarea
              value={f.notes}
              onChange={(e) => setF({ ...f, notes: e.target.value })}
              placeholder="Opcional"
              className="bg-input border-border text-foreground"
            />
          </div>
          <div>
            <Label className="text-muted-foreground">Desconto (%) *</Label>
            <Input
              type="number"
              value={f.discount_pct}
              onChange={(e) => setF({ ...f, discount_pct: Number(e.target.value) })}
              placeholder="Ex: 30"
              className="bg-input border-border text-foreground"
            />
          </div>
          <div>
            <Label className="text-muted-foreground">Iluminação Pública (Valor Fixo) *</Label>
            <Input
              type="number"
              step="0.01"
              value={f.public_lighting_value}
              onChange={(e) => setF({ ...f, public_lighting_value: Number(e.target.value) })}
              placeholder="Ex: 26.36"
              className="bg-input border-border text-foreground"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancelar</Button>
          <Button onClick={submit} disabled={saving} className="bg-primary text-primary-foreground">
            {saving ? "Salvando..." : client ? "Salvar" : "Criar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Abre um PDF do bucket privado das faturas (via /api/public/download) num visualizador. */
function FaturaPdfDialog({ path, title, onClose }: { path: string; title: string; onClose: () => void }) {
  const [state, setState] = useState<{ url: string | null; error: string | null }>({ url: null, error: null });
  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;
    (async () => {
      try {
        const blob = await fetchInvoicePdf(path);
        url = URL.createObjectURL(blob);
        if (!cancelled) setState({ url, error: null });
      } catch (e) {
        if (!cancelled) setState({ url: null, error: "Não foi possível carregar o PDF. " + ((e as Error)?.message || "") });
      }
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [path]);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent aria-describedby={undefined} className="glass-card border-border text-foreground max-h-[90vh] max-w-4xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {state.error ? (
          <p className="text-sm text-red-500">{state.error}</p>
        ) : state.url ? (
          <div className="space-y-3">
            <PdfViewer url={state.url} />
            <a href={state.url} download={path.split("/").pop() || "fatura.pdf"} className="inline-flex items-center gap-1 text-sm font-bold text-primary hover:underline">
              <Paperclip className="h-3.5 w-3.5" /> Baixar PDF
            </a>
          </div>
        ) : (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Loader2 className="h-5 w-5 animate-spin" /> Carregando fatura...
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function InvoiceDialog({
  client,
  invoice,
  pending,
  onClose,
}: {
  client: Client;
  invoice?: Invoice;
  pending?: PendingImport | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const currentMonth = new Date().toISOString().slice(0, 7);
  const [f, setF] = useState({
    reference_month: invoice?.reference_date?.slice(0, 7) ?? currentMonth,
    consumption_kw: invoice ? String(invoice.consumption_kw) : "",
    price_kw: invoice ? invoiceExactPrice(invoice.notes, invoice.price_kw) : "",
    public_lighting: String(client.public_lighting_value || 0),
    interest_fine: invoice ? String(invoice.interest_fine) : "0",
    value_without_plant: invoice ? String(invoice.value_without_plant) : "0",
    client_pays: invoice ? String(invoice.client_pays) : "",
    distributor_invoice: invoice ? String(invoice.distributor_invoice) : "0",
    notes: stripPaymentTag(invoice?.notes),
    attachment_url: invoice?.attachment_url ?? "",
    attachment_name: invoice?.attachment_url ? (invoice.attachment_url.split("/").pop() ?? "") : "",
    payment_status: invoicePaymentStatus(invoice?.notes) as "pago" | "pendente",
    due_date: invoiceDueDate(invoice?.notes),
  });

  useEffect(() => {
    if (invoice) {
      setF({
        reference_month: invoice.reference_date.slice(0, 7),
        consumption_kw: String(invoice.consumption_kw),
        price_kw: invoiceExactPrice(invoice.notes, invoice.price_kw),
        public_lighting: String(client.public_lighting_value || 0),
        interest_fine: String(invoice.interest_fine),
        value_without_plant: String(invoice.value_without_plant),
        client_pays: String(invoice.client_pays),
        distributor_invoice: String(invoice.distributor_invoice),
        notes: stripPaymentTag(invoice.notes),
        attachment_url: invoice.attachment_url ?? "",
        attachment_name: invoice.attachment_url ? (invoice.attachment_url.split("/").pop() ?? "") : "",
        payment_status: invoicePaymentStatus(invoice.notes),
        due_date: invoiceDueDate(invoice.notes),
      });
    }
  }, [invoice, client.public_lighting_value]);

  // Lançamento novo com fatura aguardando importação: pré-preenche com os dados extraídos do PDF.
  useEffect(() => {
    if (invoice || !pending) return;
    const { value_without_plant, client_pays } = calculateValues(
      String(pending.consumption_kw),
      pending.price_kw_exact || String(pending.price_kw),
      String(pending.public_lighting),
      String(pending.interest_fine),
      pending.reference_date.slice(0, 7),
    );
    setF({
      reference_month: pending.reference_date.slice(0, 7),
      consumption_kw: String(pending.consumption_kw),
      price_kw: pending.price_kw_exact || String(pending.price_kw),
      public_lighting: String(pending.public_lighting),
      interest_fine: String(pending.interest_fine),
      value_without_plant,
      client_pays,
      distributor_invoice: String(pending.distributor_invoice),
      notes: "",
      attachment_url: pending.attachment_url ?? "",
      attachment_name: pending.attachment_url ? (pending.attachment_url.split("/").pop() ?? "") : "",
      payment_status: "pago",
      due_date: pending.due_date ?? "",
    });
  }, [pending, invoice]);

  const parseNum = (value: string | number) => {
    if (typeof value === "number") return Number.isFinite(value) ? value : 0;

    const normalized = String(value).trim().replace(/\s/g, "");
    if (!normalized) return 0;

    // Entradas pt-BR usam vírgula decimal; valores vindos do banco usam ponto decimal.
    const decimalValue = normalized.includes(",")
      ? normalized.replace(/\./g, "").replace(",", ".")
      : normalized;
    const parsed = Number(decimalValue);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const fmtBR = (n: number) =>
    n.toLocaleString("pt-BR", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 10,
      useGrouping: false,
    });

  const usesPostOctober2026Formula = (referenceMonth: string) =>
    referenceMonth >= "2026-10";

  const computeRaw = (
    consumption: string,
    price: string,
    lighting: string,
    fine: string,
    referenceMonth: string,
  ) => {
    const c = parseNum(consumption);
    const p = parseNum(price);
    const l = parseNum(lighting);
    const j = parseNum(fine);
    const discount = (client.discount_pct ?? 30) / 100;
    const baseWithoutFine = c * p + l;

    if (usesPostOctober2026Formula(referenceMonth)) {
      return {
        sUsina: baseWithoutFine,
        cPaga: baseWithoutFine * (1 - discount) + j,
      };
    }

    const sUsina = baseWithoutFine + j;
    return { sUsina, cPaga: sUsina * (1 - discount) };
  };

  const calculateValues = (
    consumption: string,
    price: string,
    lighting: string,
    fine: string,
    referenceMonth: string,
  ) => {
    const { sUsina, cPaga } = computeRaw(
      consumption,
      price,
      lighting,
      fine,
      referenceMonth,
    );
    return {
      value_without_plant: fmtBR(sUsina),
      client_pays: fmtBR(cPaga),
    };
  };

  const handleCalcChange = (field: string, val: string) => {
    setF((prev) => {
      const next = { ...prev, [field]: val };
      const { value_without_plant, client_pays } = calculateValues(
        next.consumption_kw,
        next.price_kw,
        next.public_lighting,
        next.interest_fine,
        next.reference_month,
      );
      return { ...next, value_without_plant, client_pays };
    });
  };
  const handleReferenceMonthChange = (referenceMonth: string) => {
    setF((prev) => {
      const next = { ...prev, reference_month: referenceMonth };
      const { value_without_plant, client_pays } = calculateValues(
        next.consumption_kw,
        next.price_kw,
        next.public_lighting,
        next.interest_fine,
        referenceMonth,
      );
      return { ...next, value_without_plant, client_pays };
    });
  };

  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [viewPath, setViewPath] = useState<string | null>(null);

  /** Apaga a pendência que veio do e-mail/PDF sem lançar nada (o ícone para de pulsar). */
  async function discardPending() {
    if (!pending) return;
    if (!window.confirm(`Descartar a pendência de ${monthLabelFromISO(pending.reference_date)} de ${client.name}? Nada será lançado.`)) return;
    setDiscarding(true);
    const { error } = await supabase.from("pending_invoice_imports").delete().eq("id", pending.id);
    setDiscarding(false);
    if (error) return toast.error(`Não consegui descartar: ${error.message}`);
    toast.success("Pendência descartada");
    qc.invalidateQueries({ queryKey: ["faturas-page"] });
    onClose();
  }

  async function submit() {
    if (!f.reference_month) {
      toast.error("Selecione o mês de referência");
      return;
    }
    if (!f.consumption_kw || !f.price_kw || !f.client_pays) {
      toast.error("Preencha os campos obrigatórios");
      return;
    }
    setSaving(true);
    const { sUsina, cPaga } = computeRaw(
      f.consumption_kw,
      f.price_kw,
      f.public_lighting,
      f.interest_fine,
      f.reference_month,
    );
    const payload = {
      client_id: client.id,
      uc_number: client.uc_number,
      reference_date: `${f.reference_month}-01`,
      consumption_kw: parseNum(f.consumption_kw),
      price_kw: parseNum(f.price_kw),
      public_lighting: parseNum(f.public_lighting || "0"),
      interest_fine: parseNum(f.interest_fine || "0"),
      value_without_plant: sUsina,
      client_pays: cPaga,
      distributor_invoice: parseNum(f.distributor_invoice || "0"),
      notes: withPaymentTag(f.notes, f.payment_status, f.due_date, f.price_kw),
      attachment_url: f.attachment_url || null,
    };
    // Atualização otimista: a lista mostra o novo status na hora, sem esperar o banco.
    if (invoice) {
      qc.setQueryData(["faturas-page"], (old: any) =>
        old
          ? {
              ...old,
              invoices: old.invoices.map((row: any) =>
                row.id === invoice.id
                  ? { ...row, reference_date: payload.reference_date, attachment_url: payload.attachment_url, notes: payload.notes }
                  : row,
              ),
            }
          : old,
      );
    }
    const { error } = invoice
      ? await supabase.from("invoices").update(payload).eq("id", invoice.id)
      : await supabase.from("invoices").insert(payload);
    setSaving(false);
    if (error) {
      // Desfaz a atualização otimista recarregando os dados verdadeiros.
      qc.invalidateQueries({ queryKey: ["faturas-page"] });
      return toast.error(error.message);
    }
    if (!invoice && pending) {
      const { error: pendingError } = await supabase
        .from("pending_invoice_imports")
        .update({ status: "imported" })
        .eq("id", pending.id);
      if (pendingError) toast.error("Fatura lançada, mas não consegui marcar a pendência como importada");
    }
    toast.success(invoice ? "Fatura atualizada" : "Fatura lançada");
    qc.invalidateQueries({ queryKey: ["faturas-page"] });
    qc.invalidateQueries({ queryKey: ["relatorio-page"] });
    onClose();
  }

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const ext = file.name.split(".").pop();
      const filePath = `${client.id}/${Date.now()}.${ext}`;
      const { error: uploadError } = await supabase.storage
        .from("faturas_v3_privado_v2")
        .upload(filePath, file);
      if (uploadError) throw uploadError;
      setF((prev) => ({ ...prev, attachment_url: filePath, attachment_name: file.name }));
      toast.success("Arquivo anexado!");
    } catch (err: any) {
      toast.error("Erro ao subir arquivo: " + err.message);
    } finally {
      setUploading(false);
    }
  }

  return (
    <>
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent aria-describedby={undefined} className="glass-card border-border text-foreground max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{invoice ? "Editar Fatura" : "Lançar Fatura"} — {client.name}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <Label>Mês de referência *</Label>
            <div className="mt-1">
              <MonthYearSelect value={f.reference_month} onChange={handleReferenceMonthChange} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Consumo (kW) *</Label>
              <Input
                value={f.consumption_kw}
                onChange={(e) => handleCalcChange("consumption_kw", e.target.value)}
                className="mt-1"
              />
            </div>
            <div>
              <Label>Preço kW *</Label>
              <Input
                value={f.price_kw}
                onChange={(e) => handleCalcChange("price_kw", e.target.value)}
                className="mt-1"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Iluminação pública</Label>
              <Input
                value={Number(f.public_lighting || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                readOnly
                disabled
                title="Definido nas configurações do cliente"
                className="mt-1 bg-accent text-muted-foreground"
              />
            </div>
            <div>
              <Label>Juros/Multa</Label>
              <Input
                value={f.interest_fine}
                onChange={(e) => handleCalcChange("interest_fine", e.target.value)}
                className="mt-1"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Valor S/ Usina</Label>
              <Input value={f.value_without_plant} readOnly disabled className="mt-1 bg-accent text-muted-foreground" />
            </div>
            <div>
              <Label>Cliente paga ({client.discount_pct ?? 30}% desc.)</Label>
              <Input value={f.client_pays} readOnly disabled className="mt-1 bg-accent text-muted-foreground" />
            </div>
          </div>
          <div>
            <Label>Fat. Concessionária</Label>
            <Input
              value={f.distributor_invoice}
              onChange={(e) => setF((prev) => ({ ...prev, distributor_invoice: e.target.value }))}
              className="mt-1"
            />
          </div>

          <div className="rounded-xl border border-border bg-accent/40 p-4 space-y-3">
            <Label className="text-foreground font-semibold">Status de pagamento</Label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setF((prev) => ({ ...prev, payment_status: "pago" }))}
                className={`h-9 px-4 rounded-lg text-[11px] font-bold uppercase tracking-wider border transition-all ${
                  f.payment_status === "pago"
                    ? "bg-emerald-600 text-white border-emerald-600"
                    : "bg-background border-border text-muted-foreground hover:border-emerald-500"
                }`}
              >
                Pago
              </button>
              <button
                type="button"
                onClick={() => setF((prev) => ({ ...prev, payment_status: "pendente" }))}
                className={`h-9 px-4 rounded-lg text-[11px] font-bold uppercase tracking-wider border transition-all ${
                  f.payment_status === "pendente"
                    ? "bg-amber-500 text-white border-amber-500"
                    : "bg-background border-border text-muted-foreground hover:border-amber-500"
                }`}
              >
                Pendente
              </button>
            </div>
            <div>
              <Label>Venc. Fatura</Label>
              <Input
                type="date"
                value={f.due_date}
                onChange={(e) => setF((prev) => ({ ...prev, due_date: e.target.value }))}
                className="mt-1"
              />
            </div>
          </div>

          <div>
            <Label>Observações</Label>
            <Textarea
              value={f.notes}
              onChange={(e) => setF((prev) => ({ ...prev, notes: e.target.value }))}
              placeholder="Opcional"
              className="mt-1"
            />
          </div>

          <div>
            <Label>Anexar Fatura / Comprovante</Label>
            <div className="mt-2 flex items-center gap-3">
              <Button variant="outline" type="button" className="gap-2 relative" disabled={uploading} asChild>
                <label className="cursor-pointer">
                  <Paperclip className="h-4 w-4" />
                  {uploading ? "Enviando..." : f.attachment_url ? "Trocar arquivo" : "Selecionar arquivo"}
                  <input type="file" className="hidden" onChange={handleFileUpload} />
                </label>
              </Button>
              {f.attachment_url && (
                <button
                  type="button"
                  onClick={() => setF((prev) => ({ ...prev, attachment_url: "", attachment_name: "" }))}
                  className="text-xs text-red-500 hover:underline"
                >
                  Remover
                </button>
              )}
            </div>
            {f.attachment_url && (
              <p className="mt-2 text-xs text-muted-foreground">
                ✓ Anexado: {f.attachment_name || f.attachment_url.split("/").pop()}{" "}
                <button type="button" onClick={() => setViewPath(f.attachment_url)} className="ml-1 font-semibold text-primary hover:underline">
                  Ver fatura
                </button>
              </p>
            )}
          </div>
        </div>
        <DialogFooter className="mt-6 gap-2 sm:justify-between">
          {!invoice && pending ? (
            <Button
              variant="ghost"
              onClick={() => void discardPending()}
              disabled={saving || discarding}
              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              {discarding ? "Descartando..." : "Descartar pendência"}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button variant="outline" onClick={onClose}>Cancelar</Button>
            <Button onClick={submit} disabled={saving} className="bg-primary text-primary-foreground">
              {saving ? "Salvando..." : invoice ? "Salvar alterações" : "Lançar fatura"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    {viewPath && (
      <FaturaPdfDialog path={viewPath} title={`${client.name} — fatura anexada`} onClose={() => setViewPath(null)} />
    )}
    </>
  );
}

function HistoryDialog({
  client,
  pending,
  onClose,
}: {
  client: Client;
  pending?: PendingImport | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  // Visualizador do PDF anexado à fatura lançada (bucket privado, via /api/public/download).
  const [pdf, setPdf] = useState<{ title: string; fileName: string; url: string | null; error: string | null; loading: boolean } | null>(null);
  async function openPdf(inv: Invoice) {
    const path = inv.attachment_url;
    if (!path) return;
    const title = `${client.name} — ${monthLabelFromISO(inv.reference_date)}`;
    const fileName = path.split("/").pop() || "fatura.pdf";
    setPdf({ title, fileName, url: null, error: null, loading: true });
    try {
      const blob = await fetchInvoicePdf(path);
      const url = URL.createObjectURL(blob);
      setPdf((v) => (v ? { ...v, url, loading: false } : v));
    } catch (e) {
      setPdf((v) => (v ? { ...v, error: "Não foi possível carregar o PDF. " + ((e as Error)?.message || ""), loading: false } : v));
    }
  }
  function closePdf() {
    if (pdf?.url) URL.revokeObjectURL(pdf.url);
    setPdf(null);
  }
  const { data: invoices = [], isLoading } = useQuery({
    queryKey: ["client-invoices", client.id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("invoices")
        .select("*")
        .eq("client_id", client.id)
        .order("reference_date", { ascending: false });
      if (error) throw error;
      return (data ?? []) as Invoice[];
    },
  });
  const [launching, setLaunching] = useState(false);
  const [editing, setEditing] = useState<Invoice | null>(null);

  const totalClient = invoices.reduce((s, i) => s + Number(i.client_pays), 0);
  const totalDistributor = invoices.reduce((s, i) => s + Number(i.distributor_invoice), 0);
  const netProfit = totalClient - totalDistributor;

  async function deleteInvoice(inv: Invoice) {
    if (!window.confirm(`Excluir fatura de ${monthLabelFromISO(inv.reference_date)}?`)) return;
    const { error } = await supabase.from("invoices").delete().eq("id", inv.id);
    if (error) return toast.error(error.message);
    toast.success("Fatura excluída");
    qc.invalidateQueries({ queryKey: ["client-invoices", client.id] });
    qc.invalidateQueries({ queryKey: ["faturas-page"] });
    qc.invalidateQueries({ queryKey: ["relatorio-page"] });
  }

  return (
    <>
      <Dialog open={!launching && !editing} onOpenChange={(o) => !o && onClose()}>
        <DialogContent aria-describedby={undefined} className="max-w-4xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Histórico — {client.name}</DialogTitle>
          </DialogHeader>
          <div className="grid grid-cols-3 gap-3 mb-4">
            <Card className="p-4 border-none shadow-sm bg-accent">
              <div className="text-xs font-medium text-muted-foreground">Cliente pagou</div>
              <div className="mt-1 text-xl font-bold text-emerald-500">{brl(totalClient)}</div>
            </Card>
            <Card className="p-4 border-none shadow-sm bg-accent">
              <div className="text-xs font-medium text-muted-foreground">Fat. Concessionária</div>
              <div className="mt-1 text-xl font-bold text-negative">{brl(totalDistributor)}</div>
            </Card>
            <Card className="p-4 border-none shadow-sm bg-accent">
              <div className="text-xs font-medium text-muted-foreground">Lucro Bruto</div>
              <div className="mt-1 text-xl font-bold text-emerald-500">{brl(netProfit)}</div>
            </Card>
          </div>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-positive">
              <TrendingUp className="h-4 w-4" /> Histórico de Faturas
            </div>
            <Button
              className="gap-2 text-white"
              style={{ backgroundColor: client.color }}
              onClick={() => setLaunching(true)}
              disabled={!client.active}
            >
              <Plus className="h-4 w-4" /> Lançar Fatura
            </Button>
          </div>
          <div className="max-h-[50vh] overflow-auto">
            {isLoading ? (
              <p className="py-8 text-center text-sm text-muted-foreground">Carregando...</p>
            ) : invoices.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">Nenhuma fatura lançada.</p>
            ) : (
              <table className="w-full text-[12px] table-fixed">
                <thead className="sticky top-0 bg-accent">
                  <tr className="text-[9px] uppercase tracking-wider text-muted-foreground">
                    <th className="px-1.5 py-1.5 text-left font-semibold w-[15%]">Mês</th>
                    <th className="px-1.5 py-1.5 text-right font-semibold w-[10%]">Consumo</th>
                    <th className="px-1.5 py-1.5 text-right font-semibold w-[12%]">S/ Usina</th>
                    <th className="px-1.5 py-1.5 text-right font-semibold w-[13%]">Cliente</th>
                    <th className="px-1.5 py-1.5 text-right font-semibold text-[#D64545] w-[13%]">Concession.</th>
                    <th className="px-1.5 py-1.5 text-right font-semibold text-emerald-500 w-[12%]">Lucro</th>
                    <th className="px-1.5 py-1.5 text-center font-semibold w-[6%]">Anexo</th>
                    <th className="px-1.5 py-1.5 text-center font-semibold w-[11%]">Status</th>
                    <th className="w-[8%]"></th>
                  </tr>
                </thead>
                <tbody>
                  {invoices.map((inv) => {
                    const lucro = Number(inv.client_pays) - Number(inv.distributor_invoice);
                    return (
                      <tr key={inv.id} className="border-t border-border hover:bg-accent even:bg-accent/30">
                        <td className="py-2 px-1.5 truncate font-medium">{monthLabelFromISO(inv.reference_date)}</td>
                        <td className="py-2 px-1.5 text-right text-muted-foreground tabular-nums">
                          {Number(inv.consumption_kw).toLocaleString("pt-BR")}
                        </td>
                        <td className="py-2 px-1.5 text-right tabular-nums">{brl(Number(inv.value_without_plant))}</td>
                        <td className="py-2 px-1.5 text-right text-emerald-500 tabular-nums">{brl(Number(inv.client_pays))}</td>
                        <td className="py-2 px-1.5 text-right text-negative tabular-nums">{brl(Number(inv.distributor_invoice))}</td>
                        <td className="py-2 px-1.5 text-right font-semibold text-emerald-500 tabular-nums">{brl(lucro)}</td>
                        <td className="py-2 px-1 text-center">
                          {inv.attachment_url ? (
                            <button
                              type="button"
                              onClick={() => void openPdf(inv)}
                              className="p-1 text-primary hover:text-primary/80"
                              title="Ver fatura"
                              aria-label={`Ver fatura de ${monthLabelFromISO(inv.reference_date)}`}
                            >
                              <Paperclip className="h-3.5 w-3.5 mx-auto" />
                            </button>
                          ) : "—"}
                        </td>
                        <td className="py-2 px-1 text-center">
                          {invoicePaymentStatus(inv.notes) === "pago" ? (
                            <span className="inline-flex rounded-full bg-emerald-100 px-1.5 py-0.5 text-[9px] font-bold uppercase text-emerald-800">Pago</span>
                          ) : (
                            <span className="inline-flex rounded-full bg-amber-100 px-1.5 py-0.5 text-[9px] font-bold uppercase text-amber-800">Pend.</span>
                          )}
                        </td>
                        <td className="py-2 text-right">
                          <div className="flex justify-end gap-1">
                            <button
                              onClick={() => setEditing(inv)}
                              className="p-1.5 text-muted-foreground hover:text-foreground"
                              title="Editar"
                            >
                              <Pencil className="h-4 w-4" />
                            </button>
                            <button
                              onClick={() => deleteInvoice(inv)}
                              className="p-1.5 text-muted-foreground hover:text-red-500"
                              title="Excluir"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </DialogContent>
      </Dialog>
      {launching && (
        <InvoiceDialog
          client={client}
          pending={pending ?? null}
          onClose={() => { setLaunching(false); qc.invalidateQueries({ queryKey: ["client-invoices", client.id] }); }}
        />
      )}
      {editing && (
        <InvoiceDialog
          client={client}
          invoice={editing}
          onClose={() => {
            setEditing(null);
            qc.invalidateQueries({ queryKey: ["client-invoices", client.id] });
          }}
        />
      )}
      <Dialog open={!!pdf} onOpenChange={(o) => !o && closePdf()}>
        <DialogContent aria-describedby={undefined} className="glass-card border-border text-foreground max-h-[90vh] max-w-4xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{pdf?.title ?? "Fatura"}</DialogTitle>
          </DialogHeader>
          {pdf?.loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin" /> Carregando fatura...
            </div>
          ) : pdf?.error ? (
            <p className="text-sm text-red-500">{pdf.error}</p>
          ) : pdf?.url ? (
            <div className="space-y-3">
              <PdfViewer url={pdf.url} />
              <a href={pdf.url} download={pdf.fileName} className="inline-flex items-center gap-1 text-sm font-bold text-primary hover:underline">
                <Paperclip className="h-3.5 w-3.5" /> Baixar PDF
              </a>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
