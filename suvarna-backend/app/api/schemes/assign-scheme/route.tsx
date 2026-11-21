export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyToken } from "@/lib/auth";

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

// Supported customer-selected monthly installments.
const AMOUNT_OPTIONS = [
  500, 1000, 2000, 5000, 7000, 10000, 15000, 20000,
  25000, 30000, 40000, 50000, 75000, 100000, 125000,
  150000, 175000, 200000,
] as const;

type RateType = "CASH" | "GOLD_22K" | "GOLD_18K" | "SILVER";

function getIndianYearMonth(date: Date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(date);
  return {
    year: Number(parts.find((p) => p.type === "year")?.value),
    month: Number(parts.find((p) => p.type === "month")?.value),
  };
}

// Every installment is due on the LAST calendar day of its month,
// 23:59:59 India time. Handles February/leap years and year changes.
function getMonthEndInIndia(startYear: number, startMonth: number, offset: number) {
  const normalized = new Date(Date.UTC(startYear, startMonth - 1 + offset, 1));
  const year = normalized.getUTCFullYear();
  const month = normalized.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const yyyy = String(year);
  const mm = String(month).padStart(2, "0");
  const dd = String(lastDay).padStart(2, "0");
  return new Date(`${yyyy}-${mm}-${dd}T23:59:59+05:30`);
}

// ================= ASSIGN SCHEME API =================
export async function POST(req: Request) {
  try {
    // Same ADMIN / SUPER_ADMIN authorization used on the customer APIs.
    const authorization = req.headers.get("authorization");
    const token = authorization?.startsWith("Bearer ")
      ? authorization.slice(7)
      : null;

    if (!token) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: corsHeaders() }
      );
    }

    let decoded: { role?: string };
    try {
      decoded = verifyToken(token) as { role?: string };
    } catch {
      return NextResponse.json(
        { error: "Invalid or expired token" },
        { status: 401, headers: corsHeaders() }
      );
    }

    if (
      decoded.role !== "ADMIN" &&
      decoded.role !== "SUPER_ADMIN"
    ) {
      return NextResponse.json(
        { error: "Forbidden" },
        { status: 403, headers: corsHeaders() }
      );
    }

    const body = await req.json();
    const { customerId, schemeId, customerSchemeId, action, installmentAmount: requestedAmount } = body ?? {};

    // Never silently use the master Scheme.monthlyAmount. The customer's
    // selected amount is fixed for their entire enrollment.
    const installmentAmount = Number(requestedAmount);
    if (
      requestedAmount == null ||
      !Number.isFinite(installmentAmount) ||
      !AMOUNT_OPTIONS.some((amount) => amount === installmentAmount)
    ) {
      return NextResponse.json(
        {
          error: "Select a valid monthly installment amount.",
          allowedAmounts: AMOUNT_OPTIONS,
        },
        { status: 400, headers: corsHeaders() }
      );
    }

    // One-time repair for legacy zero-payment enrollments created before
    // installmentAmount and SchemeInstallment schedules were implemented.
    // Never modifies historical payment / grams / paid installments.
    if (action === "INITIALIZE_EXISTING") {
      if (!customerSchemeId) {
        return NextResponse.json(
          { error: "customerSchemeId is required" },
          { status: 400, headers: corsHeaders() }
        );
      }

      const existing = await prisma.customerScheme.findUnique({
        where: { id: String(customerSchemeId) },
        include: {
          scheme: true,
          coupon: true,
          installments: { select: { id: true } },
          payments: { select: { id: true }, take: 1 },
        },
      });

      if (!existing) {
        return NextResponse.json(
          { error: "Enrollment not found" },
          { status: 404, headers: corsHeaders() }
        );
      }

      const couponHasBalance = !!existing.coupon && (
        Number(existing.coupon.totalCashValue) > 0 ||
        Number(existing.coupon.totalWeightGrams) > 0
      );
      const safeToInitialize =
        !existing.isCompleted &&
        existing.installmentsPaid === 0 &&
        Number(existing.totalPaid) === 0 &&
        Number(existing.accumulatedGrams) === 0 &&
        Number(existing.remainingAmount) === 0 &&
        Number(existing.installmentAmount) === 0 &&
        existing.installments.length === 0 &&
        existing.payments.length === 0 &&
        !couponHasBalance;

      if (!safeToInitialize) {
        return NextResponse.json(
          {
            error: "This enrollment already has installment, balance, or payment data. Nothing was changed. Review it manually before continuing.",
          },
          { status: 409, headers: corsHeaders() }
        );
      }

      const duration = Number(existing.scheme.durationMonths);
      if (!Number.isInteger(duration) || duration <= 0) {
        return NextResponse.json(
          { error: "Invalid scheme duration" },
          { status: 400, headers: corsHeaders() }
        );
      }

      const rawRateType = String(existing.scheme.rateType ?? "CASH").toUpperCase();
      const rateType: RateType =
        rawRateType === "CASH" && existing.scheme.isWeightBased
          ? "GOLD_22K"
          : (rawRateType as RateType);

      if (!["CASH", "GOLD_22K", "GOLD_18K", "SILVER"].includes(rateType)) {
        return NextResponse.json(
          { error: "Unsupported scheme rate type" },
          { status: 400, headers: corsHeaders() }
        );
      }

      const { year, month } = getIndianYearMonth(new Date());
      try {
        const enrollment = await prisma.$transaction(async (tx) => {
          // Only initialize an untouched zero-payment enrollment.
          const locked = await tx.customerScheme.updateMany({
            where: {
              id: existing.id,
              isCompleted: false,
              installmentsPaid: 0,
              installmentAmount: 0,
              totalPaid: 0,
              remainingAmount: 0,
              accumulatedGrams: 0,
              installments: { none: {} },
              payments: { none: {} },
            },
            data: {
              installmentAmount,
              installmentsLeft: duration,
              remainingAmount: installmentAmount * duration,
              // The first installment becomes payable this month.
              startDate: new Date(),
            },
          });

          if (locked.count !== 1) {
            throw new Error("Enrollment was changed by another operation. Refresh before continuing.");
          }

          await tx.schemeInstallment.createMany({
            data: Array.from({ length: duration }, (_, index) => ({
              customerSchemeId: existing.id,
              installmentNumber: index + 1,
              dueDate: getMonthEndInIndia(year, month, index),
              amount: installmentAmount,
              status: "UPCOMING" as const,
              rateType,
            })),
          });

          return tx.customerScheme.findUniqueOrThrow({
            where: { id: existing.id },
            include: {
              scheme: true,
              coupon: true,
              installments: { orderBy: { installmentNumber: "asc" } },
            },
          });
        });

        return NextResponse.json(
          {
            message: "Existing scheme initialized. Installment 1 can now be paid offline.",
            enrollment,
          },
          { status: 200, headers: corsHeaders() }
        );
      } catch (error: any) {
        return NextResponse.json(
          { error: error?.message || "Unable to initialize existing enrollment" },
          { status: 409, headers: corsHeaders() }
        );
      }
    }

    if (!customerId || !schemeId) {
      return NextResponse.json(
        { error: "Missing customerId or schemeId" },
        { status: 400, headers: corsHeaders() }
      );
    }

    const [customer, scheme] = await Promise.all([
      prisma.customer.findUnique({
        where: { id: String(customerId) },
        select: { id: true },
      }),
      prisma.scheme.findUnique({
        where: { id: String(schemeId) },
      }),
    ]);

    if (!customer) {
      return NextResponse.json(
        { error: "Customer not found" },
        { status: 404, headers: corsHeaders() }
      );
    }

    if (!scheme) {
      return NextResponse.json(
        { error: "Scheme not found" },
        { status: 404, headers: corsHeaders() }
      );
    }

    const duration = Number(scheme.durationMonths);
    if (!Number.isInteger(duration) || duration <= 0) {
      return NextResponse.json(
        { error: "Scheme duration is invalid" },
        { status: 400, headers: corsHeaders() }
      );
    }

    const rawRateType = String(scheme.rateType ?? "CASH").toUpperCase();
    const rateType: RateType =
      rawRateType === "CASH" && scheme.isWeightBased
        ? "GOLD_22K"
        : (rawRateType as RateType);

    if (
      !["CASH", "GOLD_22K", "GOLD_18K", "SILVER"].includes(rateType)
    ) {
      return NextResponse.json(
        { error: "Unsupported scheme rate type" },
        { status: 400, headers: corsHeaders() }
      );
    }

    const { year, month } = getIndianYearMonth(new Date());
    const totalAmount = installmentAmount * duration;

    // Creation is atomic: neither enrollment nor schedule is left half-created.
    const enrollment = await prisma.$transaction(async (tx) => {
      // Recheck inside the transaction.
      const existing = await tx.customerScheme.findFirst({
        where: {
          customerId: String(customerId),
          schemeId: String(schemeId),
          isCompleted: false,
        },
        select: { id: true },
      });

      if (existing) {
        throw new Error("Customer is already active in this scheme");
      }

      return tx.customerScheme.create({
        data: {
          customerId: String(customerId),
          schemeId: String(schemeId),
          installmentAmount,
          totalPaid: 0,
          installmentsPaid: 0,
          installmentsLeft: duration,
          remainingAmount: totalAmount,
          accumulatedGrams: 0,
          isCompleted: false,

          // Creating the schedule now makes the first UPCOMING
          // installment available for store Pay Offline immediately.
          installments: {
            create: Array.from({ length: duration }, (_, index) => ({
              installmentNumber: index + 1,
              dueDate: getMonthEndInIndia(year, month, index),
              amount: installmentAmount,
              status: "UPCOMING" as const,
              rateType,
            })),
          },
        },
        include: {
          scheme: true,
          installments: {
            orderBy: { installmentNumber: "asc" },
          },
          coupon: true,
        },
      });
    });

    return NextResponse.json(
      {
        message: "Scheme assigned successfully. First installment is ready for offline payment.",
        enrollment,
      },
      { status: 201, headers: corsHeaders() }
    );
  } catch (error: any) {
    console.error("Assign Scheme Error:", error);
    const duplicate = error?.message === "Customer is already active in this scheme";
    return NextResponse.json(
      { error: duplicate ? error.message : "Internal Server Error" },
      { status: duplicate ? 400 : 500, headers: corsHeaders() }
    );
  }
}
