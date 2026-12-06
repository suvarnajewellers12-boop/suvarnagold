import { useState } from "react";
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";
import * as XLSX from "xlsx";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

const methods = [
  ["CASH", "Cash"],
  ["UPI", "UPI"],
  ["DEBIT_CARD", "Debit card"],
  ["CREDIT_CARD", "Credit card"],
] as const;

type Payment = {
  paidAt: string;
  amountPaid: number;
  splits: { method: typeof methods[number][0]; amount: number }[];
  customerScheme: {
    customer: { id: string; name: string; phone: string };
    scheme: { name: string };
  };
};

type PaymentReport = { payments: Payment[]; from: string | null; to: string | null };

const paymentDate = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  dateStyle: "medium",
  timeStyle: "short",
});

function prepareReport(payments: Payment[]) {
  const labels = [...methods.map(([, label]) => label), "Unclassified", "Grand total"];
  const totals = labels.map(() => ({ paise: 0, customers: new Set<string>() }));

  const rows = payments.map(({ paidAt, amountPaid, splits, customerScheme }) => {
    const { customer, scheme } = customerScheme;
    const methodPaise = methods.map(([method]) =>
      splits.reduce((sum, split) => sum + (split.method === method ? Math.round(split.amount * 100) : 0), 0)
    );
    const totalPaise = Math.round(amountPaid * 100);
    const unclassified = totalPaise - methodPaise.reduce((sum, amount) => sum + amount, 0);
    const amounts = [...methodPaise, unclassified, totalPaise];

    amounts.forEach((amount, index) => {
      totals[index].paise += amount;
      if (amount > 0) totals[index].customers.add(customer.id);
    });

    return [paymentDate.format(new Date(paidAt)), customer.name, customer.phone, scheme.name,
      ...amounts.map((amount) => amount / 100)];
  });

  const summary = totals.map(({ paise, customers }, index) => [labels[index], paise / 100, customers.size]);
  return {
    columns: ["Paid at (IST)", "Customer", "Phone number", "Scheme", ...labels.slice(0, -1), "Total (INR)"],
    rows,
    summaryColumns: ["Payment method", "Received (INR)", "Unique customers"],
    summary,
  };
}

export function SchemePaymentExports({ admin, token }: { admin: boolean; token: string }) {
  const [range, setRange] = useState("day");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState<"pdf" | "excel" | null>(null);
  const [error, setError] = useState("");
  const selectedRange = admin ? "day" : range;

  async function download(format: "pdf" | "excel") {
    setError("");
    setBusy(format);
    try {
      const query = new URLSearchParams({ range: selectedRange });
      if (selectedRange === "custom") {
        query.set("from", from);
        query.set("to", to);
      }
      const apiBase = import.meta.env.VITE_API_BASE_URL || "https://suvarnagold-16e5.vercel.app";
      const response = await fetch(`${apiBase.replace(/\/$/, "")}/api/schemes/payment-report?${query}`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to load scheme payments.");

      const report: PaymentReport = data;
      const { columns, rows, summaryColumns, summary } = prepareReport(report.payments);
      const period = report.from === null ? "Overall" : report.from === report.to
        ? report.from : `${report.from} to ${report.to}`;
      const title = "Offline Scheme Payment Report";
      const fileName = `offline-scheme-payments-${period.replace(/ /g, "-")}`;

      if (format === "excel") {
        const sheet = XLSX.utils.aoa_to_sheet([
          [title], [`${period} (IST)`], [], columns,
          ...(rows.length ? rows : [["No offline scheme payments in this period."]]),
          [], summaryColumns, ...summary,
        ]);
        sheet["!cols"] = [22, 24, 18, 26, 12, 12, 12, 12, 15, 15].map((wch) => ({ wch }));
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, sheet, "Offline payments");
        XLSX.writeFile(workbook, `${fileName}.xlsx`);
      } else {
        const pdf = new jsPDF({ orientation: "landscape" });
        pdf.text(title, 14, 18);
        pdf.setFontSize(10);
        pdf.text(`${period} (IST) | Amounts in INR`, 14, 25);
        const headStyles = { fillColor: [154, 113, 28] as [number, number, number] };
        const money = (amount: number) => amount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        autoTable(pdf, {
          startY: 31,
          head: [columns],
          body: rows.length
            ? rows.map((row) => row.map((value) => typeof value === "number" ? money(value) : value))
            : [[{ content: "No offline scheme payments in this period.", colSpan: columns.length }]],
          headStyles,
          styles: { fontSize: 8 },
        });
        autoTable(pdf, {
          head: [summaryColumns],
          body: summary.map(([label, amount, count]) => [label, money(Number(amount)), count]),
          headStyles,
        });
        pdf.save(`${fileName}.pdf`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to export scheme payments.");
    } finally {
      setBusy(null);
    }
  }

  const invalidCustomRange = selectedRange === "custom" && (!from || !to || from > to);

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" className="rounded-full border-gold/20 text-gold">
          Export Scheme Payments
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Export Offline Scheme Payments</DialogTitle>
        </DialogHeader>
        {admin ? <p className="text-sm text-muted-foreground">Today (IST)</p> : (
          <label className="grid gap-2 text-sm font-medium">
            Date range
            <select className="h-10 rounded-md border bg-background px-3" value={range} onChange={(event) => setRange(event.target.value)}>
              <option value="day">Today</option>
              <option value="week">Last 7 days</option>
              <option value="month">This month</option>
              <option value="year">This year</option>
              <option value="overall">Overall</option>
              <option value="custom">Custom range</option>
            </select>
          </label>
        )}
        {selectedRange === "custom" && (
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-2 text-sm">From
              <Input type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
            </label>
            <label className="grid gap-2 text-sm">To
              <Input type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} />
            </label>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={!!busy || invalidCustomRange} onClick={() => void download("pdf")}>
            {busy === "pdf" ? "Exporting PDF…" : "Export PDF"}
          </Button>
          <Button variant="gold" disabled={!!busy || invalidCustomRange} onClick={() => void download("excel")}>
            {busy === "excel" ? "Exporting Excel…" : "Export Excel"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
