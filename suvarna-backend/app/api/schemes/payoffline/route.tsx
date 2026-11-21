export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyToken } from "@/lib/auth";
import crypto from "crypto";

// ============================================================
// CORS
// ============================================================

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods":
      "POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization",
  };
}

// ============================================================
// OPTIONS
// ============================================================

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: corsHeaders(),
  });
}

// ============================================================
// TYPES
// ============================================================

type SchemeRateType =
  | "CASH"
  | "GOLD_22K"
  | "GOLD_18K"
  | "SILVER";

type OfflinePaymentType =
  | "CURRENT"
  | "MISSED";

type SchemePaymentMethod =
  | "CASH"
  | "UPI"
  | "DEBIT_CARD"
  | "CREDIT_CARD";

type IncomingPaymentSplit = {
  method: SchemePaymentMethod;
  amount: number;
  reference?: string | null;
};

type NormalizedPaymentSplit = {
  method: SchemePaymentMethod;
  amount: number;
  reference: string | null;
};

const ALLOWED_PAYMENT_METHODS:
  SchemePaymentMethod[] = [
    "CASH",
    "UPI",
    "DEBIT_CARD",
    "CREDIT_CARD",
  ];

// ============================================================
// NUMBER HELPERS
// ============================================================

function roundMoney(value: number) {
  return Math.round(
    (value + Number.EPSILON) *
      100
  ) / 100;
}

function roundWeight(value: number) {
  return Math.round(
    (value + Number.EPSILON) *
      1_000_000
  ) / 1_000_000;
}

// ============================================================
// INDIA MONTH HELPERS
// ============================================================

function getIndiaDateParts(
  date = new Date()
) {
  const formatter =
    new Intl.DateTimeFormat(
      "en-GB",
      {
        timeZone:
          "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }
    );

  const parts =
    formatter.formatToParts(
      date
    );

  const getValue = (
    type: string
  ) =>
    parts.find(
      (part) =>
        part.type === type
    )?.value ?? "";

  return {
    year: Number(
      getValue("year")
    ),
    month: Number(
      getValue("month")
    ),
    day: Number(
      getValue("day")
    ),
  };
}

function isSameIndiaMonth(
  first: Date,
  second: Date
) {
  const a =
    getIndiaDateParts(
      first
    );

  const b =
    getIndiaDateParts(
      second
    );

  return (
    a.year === b.year &&
    a.month === b.month
  );
}

// ============================================================
// FETCH CURRENT METAL RATE
// ============================================================

async function getLiveRate(
  rateType: SchemeRateType
): Promise<number | null> {
  if (
    rateType === "CASH"
  ) {
    return null;
  }

  const response =
    await fetch(
      "https://suvarnagold-16e5.vercel.app/api/rates",
      {
        cache: "no-store",
      }
    );

  if (!response.ok) {
    throw new Error(
      "Unable to fetch current metal rate."
    );
  }

  const data =
    await response.json();

  let rawRate: unknown;

  switch (rateType) {
    case "GOLD_22K":
      rawRate =
        data?.gold22;
      break;

    case "GOLD_18K":
      rawRate =
        data?.gold18;
      break;

    case "SILVER":
      rawRate =
        data?.silver;
      break;

    default:
      rawRate = null;
  }

  const parsedRate =
    Number.parseFloat(
      String(
        rawRate ?? ""
      ).replace(
        /[^0-9.]/g,
        ""
      )
    );

  if (
    !Number.isFinite(
      parsedRate
    ) ||
    parsedRate <= 0
  ) {
    throw new Error(
      `Invalid live rate received for ${rateType}.`
    );
  }

  return parsedRate;
}

// ============================================================
// NORMALIZE PAYMENT SPLITS
//
// Multiple rows of the same method are merged.
// Example:
//
// CASH 1000 + CASH 500
//
// becomes:
//
// CASH 1500
// ============================================================

function normalizePaymentSplits(
  input: unknown
):
  | NormalizedPaymentSplit[]
  | null {
  if (
    !Array.isArray(input) ||
    input.length === 0
  ) {
    return null;
  }

  const grouped =
    new Map<
      SchemePaymentMethod,
      NormalizedPaymentSplit
    >();

  for (
    const raw
    of input
  ) {
    const method =
      String(
        raw?.method ?? ""
      )
        .trim()
        .toUpperCase() as
        SchemePaymentMethod;

    if (
      !ALLOWED_PAYMENT_METHODS
        .includes(method)
    ) {
      throw new Error(
        `Unsupported payment method: ${method || "UNKNOWN"}.`
      );
    }

    const amount =
      roundMoney(
        Number(
          raw?.amount
        )
      );

    if (
      !Number.isFinite(
        amount
      ) ||
      amount <= 0
    ) {
      throw new Error(
        `Invalid amount for ${method}.`
      );
    }

    const referenceValue =
      raw?.reference == null
        ? null
        : String(
            raw.reference
          ).trim() ||
          null;

    const existing =
      grouped.get(
        method
      );

    if (existing) {
      existing.amount =
        roundMoney(
          existing.amount +
            amount
        );

      if (
        !existing.reference &&
        referenceValue
      ) {
        existing.reference =
          referenceValue;
      }
    } else {
      grouped.set(
        method,
        {
          method,
          amount,
          reference:
            referenceValue,
        }
      );
    }
  }

  return [
    ...grouped.values(),
  ];
}

// ============================================================
// ALLOCATE STORE TENDER SPLITS TO EACH INSTALLMENT
//
// One PaymentHistory row is created per installment.
//
// Example:
// 2 installments x ₹1000
//
// Store receives:
// CASH ₹1500
// UPI  ₹500
//
// History #1:
// CASH ₹1000
//
// History #2:
// CASH ₹500
// UPI  ₹500
//
// This preserves:
// - one installment = one PaymentHistory row
// - exact tender totals
// - exact overall amount
// ============================================================

function allocateSplitsToInstallments(
  installmentAmounts: number[],
  splits: NormalizedPaymentSplit[]
) {
  const pools =
    splits.map(
      (split) => ({
        ...split,
        remaining:
          roundMoney(
            split.amount
          ),
      })
    );

  const result:
    NormalizedPaymentSplit[][] =
    [];

  for (
    const amountRaw
    of installmentAmounts
  ) {
    let needed =
      roundMoney(
        amountRaw
      );

    const allocated:
      NormalizedPaymentSplit[] =
      [];

    for (
      const pool
      of pools
    ) {
      if (
        needed <= 0.009
      ) {
        break;
      }

      if (
        pool.remaining <=
        0.009
      ) {
        continue;
      }

      const take =
        roundMoney(
          Math.min(
            needed,
            pool.remaining
          )
        );

      if (
        take <= 0
      ) {
        continue;
      }

      allocated.push({
        method:
          pool.method,

        amount:
          take,

        reference:
          pool.reference,
      });

      pool.remaining =
        roundMoney(
          pool.remaining -
            take
        );

      needed =
        roundMoney(
          needed -
            take
        );
    }

    if (
      needed > 0.009
    ) {
      throw new Error(
        "Unable to allocate payment split across installments."
      );
    }

    result.push(
      allocated
    );
  }

  const leftover =
    roundMoney(
      pools.reduce(
        (
          sum,
          pool
        ) =>
          sum +
          pool.remaining,
        0
      )
    );

  if (
    leftover > 0.009
  ) {
    throw new Error(
      "Payment split total exceeds the selected installment total."
    );
  }

  return result;
}

// ============================================================
// POST
//
// STORE / OFFLINE SCHEME PAYMENT
//
// Supports:
//
// paymentType = "CURRENT"
//   -> pays the current calendar-month UPCOMING installment.
//
// paymentType = "MISSED"
//   -> pays one or multiple MISSED installments in chronological
//      order.
//
// Backward compatibility:
//
// If paymentType is omitted:
//   -> treated as "MISSED"
//
// If payments[] is omitted:
//   -> entire amount is recorded as CASH.
//
// This allows the existing frontend to keep working while the
// new split-payment UI is introduced.
// ============================================================

export async function POST(
  req: Request
) {
  try {
    // ==========================================================
    // 1. ADMIN AUTH
    // ==========================================================

    const authHeader =
      req.headers.get(
        "authorization"
      );

    const token =
      authHeader?.startsWith(
        "Bearer "
      )
        ? authHeader.split(
            " "
          )[1]
        : null;

    if (!token) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Unauthorized",
        },
        {
          status: 401,
          headers:
            corsHeaders(),
        }
      );
    }

    const decoded: any =
      verifyToken(
        token
      );

    if (
      !decoded ||
      (
        decoded.role !==
          "ADMIN" &&
        decoded.role !==
          "SUPER_ADMIN"
      )
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Forbidden",
        },
        {
          status: 403,
          headers:
            corsHeaders(),
        }
      );
    }

    // ==========================================================
    // 2. BODY
    // ==========================================================

    const body =
      await req.json();

    const {
      customerSchemeId,

      paymentType:
        rawPaymentType,

      installmentId,
      installmentIds,

      payments:
        rawPayments,

      note,
      reference,
    } = body;

    const paymentType =
      String(
        rawPaymentType ??
          "MISSED"
      )
        .trim()
        .toUpperCase() as
        OfflinePaymentType;

    if (
      paymentType !==
        "CURRENT" &&
      paymentType !==
        "MISSED"
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            'paymentType must be "CURRENT" or "MISSED".',
        },
        {
          status: 400,
          headers:
            corsHeaders(),
        }
      );
    }

    // ==========================================================
    // 3. BASIC VALIDATION
    // ==========================================================

    if (
      !customerSchemeId
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            "customerSchemeId is required.",
        },
        {
          status: 400,
          headers:
            corsHeaders(),
        }
      );
    }

    // ==========================================================
    // 4. FETCH ENROLLMENT
    // ==========================================================

    const customerScheme =
      await prisma
        .customerScheme
        .findUnique({
          where: {
            id:
              String(
                customerSchemeId
              ),
          },

          include: {
            scheme: true,

            coupon: true,

            installments: {
              orderBy: {
                installmentNumber:
                  "asc",
              },
            },
          },
        });

    if (!customerScheme) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Enrollment not found.",
        },
        {
          status: 404,
          headers:
            corsHeaders(),
        }
      );
    }

    if (
      customerScheme
        .isCompleted
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Scheme already completed.",
        },
        {
          status: 400,
          headers:
            corsHeaders(),
        }
      );
    }

    // ==========================================================
    // 5. NORMALIZE RATE TYPE
    // ==========================================================

    let rateType =
      customerScheme
        .scheme
        .rateType as
        SchemeRateType;

    // Legacy weighted scheme safety.
    if (
      rateType ===
        "CASH" &&
      customerScheme
        .scheme
        .isWeightBased
    ) {
      rateType =
        "GOLD_22K";
    }

    if (
      ![
        "CASH",
        "GOLD_22K",
        "GOLD_18K",
        "SILVER",
      ].includes(
        rateType
      )
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Unsupported scheme rate type.",
        },
        {
          status: 400,
          headers:
            corsHeaders(),
        }
      );
    }

    // ==========================================================
    // 6. SELECT INSTALLMENT(S)
    // ==========================================================

    let selectedInstallments:
      typeof customerScheme.installments =
      [];

    const allMissedInstallments =
      customerScheme
        .installments
        .filter(
          (item) =>
            item.status ===
            "MISSED"
        )
        .sort(
          (a, b) =>
            a.installmentNumber -
            b.installmentNumber
        );

    // ----------------------------------------------------------
    // CURRENT MONTH STORE PAYMENT
    // ----------------------------------------------------------

    if (
      paymentType ===
      "CURRENT"
    ) {
      const now =
        new Date();

      const currentMonthCandidates =
        customerScheme
          .installments
          .filter(
            (item) =>
              item.status ===
                "UPCOMING" &&
              isSameIndiaMonth(
                new Date(
                  item.dueDate
                ),
                now
              )
          )
          .sort(
            (a, b) =>
              a.installmentNumber -
              b.installmentNumber
          );

      if (
        currentMonthCandidates
          .length === 0
      ) {
        return NextResponse.json(
          {
            success: false,

            code:
              "NO_CURRENT_INSTALLMENT",

            error:
              "There is no unpaid current-month installment available for offline payment.",
          },
          {
            status: 400,
            headers:
              corsHeaders(),
          }
        );
      }

      if (
        currentMonthCandidates
          .length > 1
      ) {
        return NextResponse.json(
          {
            success: false,

            code:
              "MULTIPLE_CURRENT_INSTALLMENTS",

            error:
              "Multiple current-month installments were found. Please review the schedule before recording payment.",
          },
          {
            status: 409,
            headers:
              corsHeaders(),
          }
        );
      }

      const current =
        currentMonthCandidates[0];

      // If frontend sends installmentId, verify it is the
      // backend-determined current installment.
      if (
        installmentId &&
        String(
          installmentId
        ) !== current.id
      ) {
        return NextResponse.json(
          {
            success: false,

            code:
              "INVALID_CURRENT_INSTALLMENT",

            error:
              "The selected installment is not the current payable installment.",

            currentInstallment: {
              id:
                current.id,

              installmentNumber:
                current
                  .installmentNumber,

              dueDate:
                current.dueDate,

              amount:
                current.amount,
            },
          },
          {
            status: 400,
            headers:
              corsHeaders(),
          }
        );
      }

      selectedInstallments =
        [current];
    }

    // ----------------------------------------------------------
    // MISSED PAYMENT
    // ----------------------------------------------------------

    if (
      paymentType ===
      "MISSED"
    ) {
      if (
        allMissedInstallments
          .length === 0
      ) {
        return NextResponse.json(
          {
            success: false,

            code:
              "NO_MISSED_INSTALLMENTS",

            error:
              "There are no missed installments to clear.",
          },
          {
            status: 400,
            headers:
              corsHeaders(),
          }
        );
      }

      let requestedIds:
        string[] = [];

      if (
        Array.isArray(
          installmentIds
        )
      ) {
        requestedIds =
          installmentIds
            .map(
              (id: any) =>
                String(id)
            )
            .filter(
              (id: string) =>
                id
                  .trim()
                  .length >
                0
            );
      }

      if (
        requestedIds.length ===
          0 &&
        installmentId
      ) {
        requestedIds = [
          String(
            installmentId
          ),
        ];
      }

      // Backward-compatible behavior:
      // no IDs -> earliest missed only.
      if (
        requestedIds.length ===
        0
      ) {
        requestedIds = [
          allMissedInstallments[
            0
          ].id,
        ];
      }

      requestedIds = [
        ...new Set(
          requestedIds
        ),
      ];

      selectedInstallments =
        allMissedInstallments
          .filter(
            (item) =>
              requestedIds.includes(
                item.id
              )
          )
          .sort(
            (a, b) =>
              a.installmentNumber -
              b.installmentNumber
          );

      if (
        selectedInstallments
          .length !==
        requestedIds.length
      ) {
        return NextResponse.json(
          {
            success: false,

            code:
              "INVALID_MISSED_INSTALLMENT",

            error:
              "One or more selected installments are not valid missed installments.",
          },
          {
            status: 400,
            headers:
              corsHeaders(),
          }
        );
      }

      // Cannot skip an earlier missed installment.
      for (
        let index = 0;
        index <
        selectedInstallments
          .length;
        index++
      ) {
        const expected =
          allMissedInstallments[
            index
          ];

        const selected =
          selectedInstallments[
            index
          ];

        if (
          expected.id !==
          selected.id
        ) {
          return NextResponse.json(
            {
              success: false,

              code:
                "EARLIER_MISSED_INSTALLMENT_PENDING",

              error:
                "Missed installments must be cleared in chronological order.",

              earliestMissed: {
                id:
                  allMissedInstallments[
                    0
                  ].id,

                installmentNumber:
                  allMissedInstallments[
                    0
                  ]
                    .installmentNumber,

                dueDate:
                  allMissedInstallments[
                    0
                  ]
                    .dueDate,
              },
            },
            {
              status: 400,
              headers:
                corsHeaders(),
            }
          );
        }
      }
    }

    if (
      selectedInstallments
        .length === 0
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            "No installment selected.",
        },
        {
          status: 400,
          headers:
            corsHeaders(),
        }
      );
    }

    // ==========================================================
    // 7. LIVE RATE
    //
    // CASH:
    //   rateUsed = null
    //
    // GOLD_22K / GOLD_18K / SILVER:
    //   current live rate is fetched server-side.
    //
    // The same live rate is applied to all installments in this
    // single store-payment request.
    // ==========================================================

    const rateUsed =
      await getLiveRate(
        rateType
      );

    // ==========================================================
    // 8. CALCULATE INSTALLMENT AMOUNTS + METAL WEIGHT
    // ==========================================================

    const calculations =
      selectedInstallments.map(
        (installment) => {
          const amount =
            roundMoney(
              Number(
                installment.amount
              )
            );

          if (
            !Number.isFinite(
              amount
            ) ||
            amount <= 0
          ) {
            throw new Error(
              `Invalid amount on installment ${installment.installmentNumber}.`
            );
          }

          const gramsAdded =
            rateType ===
              "CASH" ||
            rateUsed ===
              null
              ? 0
              : roundWeight(
                  amount /
                    rateUsed
                );

          return {
            installment,
            amount,
            gramsAdded,
          };
        }
      );

    const totalAmountPaid =
      roundMoney(
        calculations.reduce(
          (
            sum,
            item
          ) =>
            sum +
            item.amount,
          0
        )
      );

    const totalGramsAdded =
      roundWeight(
        calculations.reduce(
          (
            sum,
            item
          ) =>
            sum +
            item.gramsAdded,
          0
        )
      );

    const installmentCount =
      calculations.length;

    // ==========================================================
    // 9. VALIDATE / BUILD PAYMENT SPLITS
    //
    // New frontend:
    //
    // payments: [
    //   { method: "CASH", amount: 3000 },
    //   { method: "UPI", amount: 2000 },
    //   { method: "DEBIT_CARD", amount: 5000 }
    // ]
    //
    // Existing frontend compatibility:
    //
    // If payments[] is absent, the total is treated as CASH.
    // ==========================================================

    let normalizedSplits:
      NormalizedPaymentSplit[];

    const providedSplits =
      normalizePaymentSplits(
        rawPayments
      );

    if (
      providedSplits
    ) {
      const splitTotal =
        roundMoney(
          providedSplits.reduce(
            (
              sum,
              split
            ) =>
              sum +
              split.amount,
            0
          )
        );

      if (
        Math.abs(
          splitTotal -
            totalAmountPaid
        ) > 0.009
      ) {
        return NextResponse.json(
          {
            success: false,

            code:
              "PAYMENT_SPLIT_TOTAL_MISMATCH",

            error:
              "Payment method amounts must exactly match the selected installment total.",

            expectedAmount:
              totalAmountPaid,

            receivedAmount:
              splitTotal,

            difference:
              roundMoney(
                totalAmountPaid -
                  splitTotal
              ),
          },
          {
            status: 400,
            headers:
              corsHeaders(),
          }
        );
      }

      normalizedSplits =
        providedSplits;
    } else {
      // Legacy compatibility until the admin frontend is updated.
      normalizedSplits = [
        {
          method:
            "CASH",

          amount:
            totalAmountPaid,

          reference:
            reference
              ? String(
                  reference
                )
              : null,
        },
      ];
    }

    const splitAllocations =
      allocateSplitsToInstallments(
        calculations.map(
          (item) =>
            item.amount
        ),
        normalizedSplits
      );

    // ==========================================================
    // 10. TRANSACTION
    // ==========================================================

    const result =
      await prisma.$transaction(
        async (tx) => {
          // ====================================================
          // RE-READ SELECTED ROWS INSIDE TRANSACTION
          // ====================================================

          const freshInstallments =
            await tx
              .schemeInstallment
              .findMany({
                where: {
                  id: {
                    in:
                      selectedInstallments.map(
                        (
                          item
                        ) =>
                          item.id
                      ),
                  },

                  customerSchemeId:
                    customerScheme.id,
                },

                orderBy: {
                  installmentNumber:
                    "asc",
                },
              });

          if (
            freshInstallments
              .length !==
            selectedInstallments
              .length
          ) {
            throw new Error(
              "Unable to locate all selected installments."
            );
          }

          // Verify no other request processed these rows first.
          for (
            const installment
            of freshInstallments
          ) {
            const expectedStatus =
              paymentType ===
                "CURRENT"
                ? "UPCOMING"
                : "MISSED";

            if (
              installment.status !==
              expectedStatus
            ) {
              throw new Error(
                `Installment ${installment.installmentNumber} has already been processed or is no longer ${expectedStatus}.`
              );
            }

            if (
              paymentType ===
                "CURRENT" &&
              !isSameIndiaMonth(
                new Date(
                  installment.dueDate
                ),
                new Date()
              )
            ) {
              throw new Error(
                `Installment ${installment.installmentNumber} is no longer the current-month installment.`
              );
            }
          }

          const paidAt =
            new Date();

          const createdPayments:
            {
              paymentHistoryId:
                string;

              installmentId:
                string;

              installmentNumber:
                number;

              amount:
                number;

              gramsAdded:
                number;

              splits:
                NormalizedPaymentSplit[];
            }[] = [];

          // ====================================================
          // A. PAY EACH INSTALLMENT
          // ====================================================

          for (
            let index = 0;
            index <
            calculations.length;
            index++
          ) {
            const item =
              calculations[
                index
              ];

            const historyId =
              crypto.randomUUID();

            const paymentSplits =
              splitAllocations[
                index
              ];

            // --------------------------------------------------
            // INSTALLMENT
            // --------------------------------------------------

            await tx
              .schemeInstallment
              .update({
                where: {
                  id:
                    item
                      .installment
                      .id,
                },

                data: {
                  status:
                    "PAID",

                  paidAt,

                  paymentMode:
                    "OFFLINE",

                  rateType,

                  rateUsed:
                    rateType ===
                    "CASH"
                      ? null
                      : rateUsed,

                  gramsAdded:
                    rateType ===
                    "CASH"
                      ? null
                      : item
                          .gramsAdded,

                  note:
                    note
                      ? String(
                          note
                        )
                      : paymentType ===
                        "CURRENT"
                      ? `Current installment ${item.installment.installmentNumber} paid at store`
                      : `Missed installment ${item.installment.installmentNumber} paid at store`,
                },
              });

            // --------------------------------------------------
            // PAYMENT HISTORY
            // --------------------------------------------------

            await tx
              .paymentHistory
              .create({
                data: {
                  id:
                    historyId,

                  customerSchemeId:
                    customerScheme.id,

                  amountPaid:
                    item.amount,

                  rateType,

                  // Legacy compatibility.
                  liveRate22K:
                    rateType ===
                      "GOLD_22K"
                      ? rateUsed
                      : null,

                  rateUsed:
                    rateType ===
                    "CASH"
                      ? null
                      : rateUsed,

                  gramsAdded:
                    rateType ===
                    "CASH"
                      ? null
                      : item
                          .gramsAdded,

                  paymentMode:
                    "OFFLINE",

                  reference:
                    reference
                      ? String(
                          reference
                        )
                      : `STORE-${item.installment.installmentNumber}-${historyId}`,
                },
              });

            // --------------------------------------------------
            // PAYMENT METHOD SPLITS
            // --------------------------------------------------

            if (
              paymentSplits.length >
              0
            ) {
              await tx
                .schemePaymentSplit
                .createMany({
                  data:
                    paymentSplits.map(
                      (
                        split
                      ) => ({
                        id:
                          crypto.randomUUID(),

                        paymentHistoryId:
                          historyId,

                        method:
                          split.method,

                        amount:
                          split.amount,

                        reference:
                          split.reference,
                      })
                    ),
                });
            }

            createdPayments.push({
              paymentHistoryId:
                historyId,

              installmentId:
                item.installment.id,

              installmentNumber:
                item
                  .installment
                  .installmentNumber,

              amount:
                item.amount,

              gramsAdded:
                item.gramsAdded,

              splits:
                paymentSplits,
            });
          }

          // ====================================================
          // B. FINAL SCHEME PROGRESS
          // ====================================================

          const finalPaidCount =
            customerScheme
              .installmentsPaid +
            installmentCount;

          const finalInstallmentsLeft =
            Math.max(
              0,
              customerScheme
                .installmentsLeft -
                installmentCount
            );

          const finalRemainingAmount =
            Math.max(
              0,
              roundMoney(
                Number(
                  customerScheme
                    .remainingAmount
                ) -
                  totalAmountPaid
              )
            );

          const isCompleted =
            finalInstallmentsLeft ===
              0 ||
            finalPaidCount >=
              customerScheme
                .scheme
                .durationMonths;

          // ====================================================
          // C. UPDATE CUSTOMER SCHEME
          //
          // CASH:
          //   totalPaid increments
          //
          // GOLD / SILVER:
          //   totalPaid increments
          //   accumulatedGrams increments
          //
          // This is the customer's active scheme wallet/progress.
          // ====================================================

          const updated =
            await tx
              .customerScheme
              .update({
                where: {
                  id:
                    customerScheme.id,
                },

                data: {
                  totalPaid: {
                    increment:
                      totalAmountPaid,
                  },

                  remainingAmount:
                    finalRemainingAmount,

                  installmentsPaid: {
                    increment:
                      installmentCount,
                  },

                  installmentsLeft:
                    finalInstallmentsLeft,

                  accumulatedGrams: {
                    increment:
                      totalGramsAdded,
                  },

                  isCompleted,
                },
              });

          // ====================================================
          // D. UPDATE CUSTOMER WALLET / COUPON
          //
          // CASH:
          //   Coupon.totalCashValue += amount
          //
          // GOLD_22K / GOLD_18K / SILVER:
          //   Coupon.totalWeightGrams += calculated grams
          // ====================================================

          const couponCode =
            `SUV-${rateType}-${crypto
              .randomBytes(3)
              .toString("hex")
              .toUpperCase()}`;

          const updatedCoupon =
            await tx
              .coupon
              .upsert({
                where: {
                  customerSchemeId:
                    customerScheme.id,
                },

                update: {
                  totalWeightGrams:
                    rateType ===
                    "CASH"
                      ? undefined
                      : {
                          increment:
                            totalGramsAdded,
                        },

                  totalCashValue:
                    rateType ===
                    "CASH"
                      ? {
                          increment:
                            totalAmountPaid,
                        }
                      : undefined,

                  isActive:
                    isCompleted,
                },

                create: {
                  id:
                    crypto.randomUUID(),

                  code:
                    couponCode,

                  customerId:
                    customerScheme
                      .customerId,

                  schemeId:
                    customerScheme
                      .schemeId,

                  customerSchemeId:
                    customerScheme.id,

                  type:
                    rateType ===
                      "CASH"
                      ? "CASH"
                      : "WEIGHT",

                  totalCashValue:
                    rateType ===
                    "CASH"
                      ? totalAmountPaid
                      : 0,

                  totalWeightGrams:
                    rateType ===
                    "CASH"
                      ? 0
                      : totalGramsAdded,

                  value:
                    rateType ===
                      "CASH"
                      ? totalAmountPaid
                      : totalGramsAdded,

                  isActive:
                    isCompleted,
                },
              });

          // ====================================================
          // E. VERIFY DATABASE TOTALS BEFORE COMMIT
          // ====================================================

          const paymentHistoryCheck =
            await tx
              .paymentHistory
              .findMany({
                where: {
                  id: {
                    in:
                      createdPayments.map(
                        (
                          payment
                        ) =>
                          payment
                            .paymentHistoryId
                      ),
                  },
                },

                include: {
                  splits: true,
                },
              });

          for (
            const history
            of paymentHistoryCheck
          ) {
            const splitTotal =
              roundMoney(
                history.splits.reduce(
                  (
                    sum,
                    split
                  ) =>
                    sum +
                    Number(
                      split.amount
                    ),
                  0
                )
              );

            if (
              Math.abs(
                splitTotal -
                  Number(
                    history.amountPaid
                  )
              ) > 0.009
            ) {
              throw new Error(
                `Payment split verification failed for payment history ${history.id}.`
              );
            }
          }

          return {
            updated,
            updatedCoupon,
            createdPayments,
            isCompleted,
          };
        },
        {
          timeout: 20000,
        }
      );

    // ==========================================================
    // 11. RESPONSE
    // ==========================================================

    return NextResponse.json(
      {
        success: true,

        status:
          "Success",

        paymentType,

        message:
          paymentType ===
          "CURRENT"
            ? "Current installment recorded successfully."
            : installmentCount ===
              1
            ? "Missed installment recorded successfully."
            : `${installmentCount} missed installments recorded successfully.`,

        summary: {
          customerSchemeId:
            customerScheme.id,

          rateType,

          paymentMode:
            "OFFLINE",

          paymentType,

          installmentsPaidNow:
            calculations.map(
              (
                item
              ) => ({
                id:
                  item
                    .installment
                    .id,

                installmentNumber:
                  item
                    .installment
                    .installmentNumber,

                amount:
                  item.amount,

                gramsAdded:
                  rateType ===
                  "CASH"
                    ? 0
                    : Number(
                        item
                          .gramsAdded
                          .toFixed(
                            6
                          )
                      ),
              })
            ),

          installmentCount,

          totalAmountPaid,

          paymentSplits:
            normalizedSplits,

          rateUsed:
            rateType ===
            "CASH"
              ? null
              : rateUsed,

          totalGramsAdded:
            rateType ===
            "CASH"
              ? 0
              : Number(
                  totalGramsAdded
                    .toFixed(
                      6
                    )
                ),

          installmentsPaid:
            result.updated
              .installmentsPaid,

          installmentsLeft:
            result.updated
              .installmentsLeft,

          remainingAmount:
            result.updated
              .remainingAmount,

          totalPaid:
            result.updated
              .totalPaid,

          accumulatedGrams:
            Number(
              result.updated
                .accumulatedGrams
            ),

          wallet: {
            totalCashValue:
              Number(
                result
                  .updatedCoupon
                  .totalCashValue
              ),

            totalWeightGrams:
              Number(
                result
                  .updatedCoupon
                  .totalWeightGrams
              ),
          },

          isCompleted:
            result.updated
              .isCompleted,
        },

        payments:
          result.createdPayments,

        data:
          result.updated,
      },
      {
        status: 200,
        headers:
          corsHeaders(),
      }
    );
  } catch (
    error: any
  ) {
    console.error(
      "[STORE OFFLINE PAYMENT ERROR]",
      error
    );

    return NextResponse.json(
      {
        success: false,

        error:
          error?.message ||
          "Internal Server Error",
      },
      {
        status: 500,
        headers:
          corsHeaders(),
      }
    );
  }
}
