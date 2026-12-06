import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyToken } from "@/lib/auth";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Cache-Control": "private, no-store",
};

const indiaOffset = (5 * 60 + 30) * 60 * 1000;
const dayMs = 24 * 60 * 60 * 1000;

function parseDate(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
    ? date.getTime()
    : null;
}

function json(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers });
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers });
}

export async function GET(request: Request) {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) return json({ error: "Unauthorized." }, 401);

  let role: string | undefined;
  try {
    role = (verifyToken(authorization.slice(7)) as { role?: string }).role;
  } catch {
    return json({ error: "Invalid or expired session." }, 401);
  }
  if (role !== "ADMIN" && role !== "SUPER_ADMIN") return json({ error: "Forbidden." }, 403);

  const filters = new URL(request.url).searchParams;
  const range = filters.get("range") ?? "day";
  if (role === "ADMIN" && range !== "day") {
    return json({ error: "Admins can export today's payments only." }, 403);
  }

  const nowInIndia = new Date(Date.now() + indiaOffset);
  const year = nowInIndia.getUTCFullYear();
  const month = nowInIndia.getUTCMonth();
  const today = Date.UTC(year, month, nowInIndia.getUTCDate());
  let start = today;
  let end = today + dayMs;

  switch (range) {
    case "day":
    case "overall":
      break;
    case "week":
      start = today - 6 * dayMs;
      break;
    case "month":
      start = Date.UTC(year, month, 1);
      end = Date.UTC(year, month + 1, 1);
      break;
    case "year":
      start = Date.UTC(year, 0, 1);
      end = Date.UTC(year + 1, 0, 1);
      break;
    case "custom": {
      const from = parseDate(filters.get("from"));
      const to = parseDate(filters.get("to"));
      if (from === null || to === null || from > to) {
        return json({ error: "Select a valid start and end date." }, 400);
      }
      start = from;
      end = to + dayMs;
      break;
    }
    default:
      return json({ error: "Invalid report range." }, 400);
  }

  try {
    const payments = await prisma.paymentHistory.findMany({
      where: {
        paymentMode: "OFFLINE",
        paidAt: range === "overall" ? undefined : {
          gte: new Date(start - indiaOffset),
          lt: new Date(end - indiaOffset),
        },
      },
      orderBy: [{ paidAt: "desc" }, { id: "asc" }],
      select: {
        paidAt: true,
        amountPaid: true,
        splits: { select: { method: true, amount: true } },
        customerScheme: {
          select: {
            customer: { select: { id: true, name: true, phone: true } },
            scheme: { select: { name: true } },
          },
        },
      },
    });
    return json({
      payments,
      from: range === "overall" ? null : new Date(start).toISOString().slice(0, 10),
      to: range === "overall" ? null : new Date(end - dayMs).toISOString().slice(0, 10),
    });
  } catch (error) {
    console.error("Scheme payment report failed", error);
    return json({ error: "Unable to load scheme payments." }, 500);
  }
}
