import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  verifyToken,
  hashPassword,
} from "@/lib/auth";
import * as XLSX from "xlsx";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// ============================================================
// CONFIG
// ============================================================

const GOLD_LOCK_SCHEME_ID =
  "ca1a61b9-a759-4301-be11-17b31500518c";

const GOLD_CASH_SCHEME_ID =
  "528f54d3-cbd5-40bd-aa0b-0a360366096e";

const SCHEME_DURATION = 11;

const INDIA_TIMEZONE = "Asia/Kolkata";

const ALLOWED_SCHEMES = new Set([
  GOLD_LOCK_SCHEME_ID,
  GOLD_CASH_SCHEME_ID,
]);

// ============================================================
// TYPES
// ============================================================

type ExcelRow = {
  rowKind?: string;

  importCustomerKey?: string;
  customerName?: string;
  phone?: string;
  username?: string;
  temporaryPassword?: string;
  mpin?: string;

  importEnrollmentKey?: string;

  schemeId?: string;
  schemeType?: string;
  schemeCode?: string;
  schemeRateType?: string;

  installmentAmount?: number;

  schemeStartDate?: any;

  totalSchemeAmount?: number;
  totalPaid?: number;
  remainingAmount?: number;

  installmentsPaid?: number;
  installmentsLeft?: number;

  missedCount?: number;
  upcomingCount?: number;

  accumulatedGrams?: number;
  isCompleted?: boolean;

  couponCode?: string;
  couponType?: string;
  couponTotalCashValue?: number;
  couponTotalWeightGrams?: number;
  couponIsUsed?: boolean;
  couponIsPreClosed?: boolean;

  importInstallmentKey?: string;
  installmentNumber?: number;
  monthStart?: any;
  dueDate?: any;
  installmentAmountRow?: number;
  installmentStatus?: string;

  installmentPaidAt?: any;
  installmentPaymentMode?: string;
  installmentRateType?: string;
  installmentRateUsed?: number;
  installmentGramsAdded?: number;

  importPaymentKey?: string;
  paymentAmount?: number;
  paymentPaidAt?: any;
  paymentMode?: string;
  paymentRateType?: string;
  paymentRateUsed?: number;
  paymentGramsAdded?: number;
  paymentReference?: string;
  sourceSNo?: number;

  rowStatus?: string;
};

type ParsedCustomer = {
  customerKey: string;

  name: string;
  phone: string;
  username: string;

  plainPassword: string;
  mpin: string;

  enrollments: ParsedEnrollment[];
};

type ParsedEnrollment = {
  enrollmentKey: string;

  schemeId: string;
  schemeType: string;
  schemeRateType: string;

  installmentAmount: number;
  startDate: Date;

  couponCode: string;
  couponType: string;

  scheduleRows: ExcelRow[];

  paymentRows: ExcelRow[];
};

// ============================================================
// BASIC HELPERS
// ============================================================

function cleanString(value: unknown): string {
  if (value === undefined || value === null) return "";

  return String(value).trim();
}

function toNumber(
  value: unknown,
  fallback = 0
): number {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return fallback;
  }

  const n = Number(value);

  return Number.isFinite(n)
    ? n
    : fallback;
}

function excelDateToDate(
  value: unknown
): Date | null {
  if (!value) return null;

  if (value instanceof Date) {
    return value;
  }

  if (typeof value === "number") {
    const parsed = XLSX.SSF.parse_date_code(value);

    if (!parsed) return null;

    return new Date(
      Date.UTC(
        parsed.y,
        parsed.m - 1,
        parsed.d,
        parsed.H || 0,
        parsed.M || 0,
        Math.floor(parsed.S || 0)
      )
    );
  }

  const text = cleanString(value);

  if (!text) return null;

  const simple =
    /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);

  if (simple) {
    return new Date(
      Date.UTC(
        Number(simple[1]),
        Number(simple[2]) - 1,
        Number(simple[3])
      )
    );
  }

  const parsed = new Date(text);

  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed;
}

// ============================================================
// INDIA CURRENT MONTH
// ============================================================

function getCurrentIndiaYearMonth() {
  const parts =
    new Intl.DateTimeFormat("en-US", {
      timeZone: INDIA_TIMEZONE,
      year: "numeric",
      month: "2-digit",
    }).formatToParts(new Date());

  const year = Number(
    parts.find((p) => p.type === "year")?.value
  );

  const month = Number(
    parts.find((p) => p.type === "month")?.value
  );

  return {
    year,
    month,
  };
}

function compareYearMonth(
  date: Date,
  currentYear: number,
  currentMonth: number
) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;

  if (year < currentYear) {
    return -1;
  }

  if (
    year === currentYear &&
    month < currentMonth
  ) {
    return -1;
  }

  if (
    year === currentYear &&
    month === currentMonth
  ) {
    return 0;
  }

  return 1;
}

// ============================================================
// COUPON VALIDATION
// ============================================================

function validCoupon(
  code: string,
  schemeType: string
) {
  if (schemeType === "GOLD CASH") {
    return /^SUV-CASH-[A-Z0-9]{6}$/.test(
      code
    );
  }

  if (schemeType === "GOLD LOCK") {
    return /^SUV-GOLD_22k-[A-Z0-9]{6}$/.test(
      code
    );
  }

  return false;
}

// ============================================================
// READ SINGLE SHEET
// ============================================================

function readBulkSheet(
  buffer: Buffer
): ExcelRow[] {
  const workbook = XLSX.read(buffer, {
    type: "buffer",
    cellDates: true,
  });

  const sheetName =
    workbook.SheetNames.find(
      (name) => name === "BulkUpload_All"
    ) ?? workbook.SheetNames[0];

  if (!sheetName) {
    throw new Error(
      "Excel workbook contains no sheets."
    );
  }

  const sheet = workbook.Sheets[sheetName];

  const matrix = XLSX.utils.sheet_to_json<
    any[]
  >(sheet, {
    header: 1,
    raw: true,
    defval: null,
  });

  const headerIndex = matrix.findIndex(
    (row) =>
      Array.isArray(row) &&
      row.some(
        (value) =>
          cleanString(value) === "rowKind"
      )
  );

  if (headerIndex === -1) {
    throw new Error(
      'Could not find "rowKind" header in Excel.'
    );
  }

  const headers = matrix[
    headerIndex
  ].map((h) => cleanString(h));

  const dataRows =
    matrix.slice(headerIndex + 1);

  const results: ExcelRow[] = [];

  for (const row of dataRows) {
    if (
      !Array.isArray(row) ||
      row.every(
        (cell) =>
          cell === null ||
          cell === undefined ||
          cleanString(cell) === ""
      )
    ) {
      continue;
    }

    const obj: Record<string, any> = {};

    headers.forEach((header, index) => {
      if (header) {
        obj[header] = row[index];
      }
    });

    const rowKind =
      cleanString(obj.rowKind).toUpperCase();

    if (
      rowKind !== "SCHEDULE" &&
      rowKind !== "PAYMENT_ONLY"
    ) {
      continue;
    }

    results.push(obj as ExcelRow);
  }

  return results;
}

// ============================================================
// PARSE + VALIDATE FILE STRUCTURE
// ============================================================

function buildImportStructure(
  rows: ExcelRow[]
) {
  const errors: string[] = [];

  const customerMap =
    new Map<string, ParsedCustomer>();

  const enrollmentMap =
    new Map<string, ParsedEnrollment>();

  const couponOwner =
    new Map<string, string>();

  const paymentKeys = new Set<string>();

  for (const [
    index,
    row,
  ] of rows.entries()) {
    const excelRow = index + 1;

    const customerKey =
      cleanString(row.importCustomerKey);

    const enrollmentKey =
      cleanString(row.importEnrollmentKey);

    const name =
      cleanString(row.customerName);

    const phone =
      cleanString(row.phone).replace(/\D/g, "");

    const username =
      cleanString(row.username);

    const password =
      cleanString(row.temporaryPassword);

    const mpin =
      cleanString(row.mpin);

    const schemeId =
      cleanString(row.schemeId);

    const schemeType =
      cleanString(row.schemeType).toUpperCase();

    const schemeRateType =
      cleanString(
        row.schemeRateType
      ).toUpperCase();

    const couponCode =
      cleanString(row.couponCode);

    const couponType =
      cleanString(row.couponType).toUpperCase();

    const rowKind =
      cleanString(row.rowKind).toUpperCase();

    if (!customerKey) {
      errors.push(
        `Row ${excelRow}: importCustomerKey missing`
      );
    }

    if (!enrollmentKey) {
      errors.push(
        `Row ${excelRow}: importEnrollmentKey missing`
      );
    }

    if (!name) {
      errors.push(
        `Row ${excelRow}: customerName missing`
      );
    }

    if (phone.length !== 10) {
      errors.push(
        `Row ${excelRow}: invalid phone ${phone}`
      );
    }

    if (!username) {
      errors.push(
        `Row ${excelRow}: username missing`
      );
    }

    if (password !== phone) {
      errors.push(
        `Row ${excelRow}: temporary password must equal phone`
      );
    }

    if (mpin !== "7777") {
      errors.push(
        `Row ${excelRow}: MPIN must be 7777`
      );
    }

    if (!ALLOWED_SCHEMES.has(schemeId)) {
      errors.push(
        `Row ${excelRow}: invalid schemeId ${schemeId}`
      );
    }

    if (
      schemeType !== "GOLD LOCK" &&
      schemeType !== "GOLD CASH"
    ) {
      errors.push(
        `Row ${excelRow}: invalid schemeType ${schemeType}`
      );
    }

    if (
      schemeType === "GOLD LOCK" &&
      schemeId !== GOLD_LOCK_SCHEME_ID
    ) {
      errors.push(
        `Row ${excelRow}: Gold Lock has wrong schemeId`
      );
    }

    if (
      schemeType === "GOLD CASH" &&
      schemeId !== GOLD_CASH_SCHEME_ID
    ) {
      errors.push(
        `Row ${excelRow}: Gold Cash has wrong schemeId`
      );
    }

    if (
      schemeType === "GOLD LOCK" &&
      schemeRateType !== "GOLD_22K"
    ) {
      errors.push(
        `Row ${excelRow}: Gold Lock must use GOLD_22K`
      );
    }

    if (
      schemeType === "GOLD CASH" &&
      schemeRateType !== "CASH"
    ) {
      errors.push(
        `Row ${excelRow}: Gold Cash must use CASH`
      );
    }

    if (
      !validCoupon(
        couponCode,
        schemeType
      )
    ) {
      errors.push(
        `Row ${excelRow}: invalid coupon ${couponCode}`
      );
    }

    if (
      schemeType === "GOLD LOCK" &&
      couponType !== "WEIGHT"
    ) {
      errors.push(
        `Row ${excelRow}: Gold Lock coupon type must be WEIGHT`
      );
    }

    if (
      schemeType === "GOLD CASH" &&
      couponType !== "CASH"
    ) {
      errors.push(
        `Row ${excelRow}: Gold Cash coupon type must be CASH`
      );
    }

    let customer =
      customerMap.get(customerKey);

    if (!customer) {
      customer = {
        customerKey,
        name,
        phone,
        username,
        plainPassword: password,
        mpin,
        enrollments: [],
      };

      customerMap.set(
        customerKey,
        customer
      );
    } else {
      if (
        customer.phone !== phone ||
        customer.username !== username ||
        customer.name !== name
      ) {
        errors.push(
          `Row ${excelRow}: inconsistent customer data for ${customerKey}`
        );
      }
    }

    let enrollment =
      enrollmentMap.get(
        enrollmentKey
      );

    if (!enrollment) {
      const startDate =
        excelDateToDate(
          row.schemeStartDate
        );

      if (!startDate) {
        errors.push(
          `Row ${excelRow}: invalid schemeStartDate`
        );

        continue;
      }

      enrollment = {
        enrollmentKey,
        schemeId,
        schemeType,
        schemeRateType,
        installmentAmount:
          toNumber(
            row.installmentAmount
          ),
        startDate,

        couponCode,
        couponType,

        scheduleRows: [],
        paymentRows: [],
      };

      enrollmentMap.set(
        enrollmentKey,
        enrollment
      );

      customer.enrollments.push(
        enrollment
      );

      const existingCouponOwner =
        couponOwner.get(couponCode);

      if (
        existingCouponOwner &&
        existingCouponOwner !==
          enrollmentKey
      ) {
        errors.push(
          `Coupon ${couponCode} is used by multiple enrollments`
        );
      } else {
        couponOwner.set(
          couponCode,
          enrollmentKey
        );
      }
    } else {
      if (
        enrollment.schemeId !==
          schemeId ||
        enrollment.couponCode !==
          couponCode ||
        enrollment.installmentAmount !==
          toNumber(
            row.installmentAmount
          )
      ) {
        errors.push(
          `Row ${excelRow}: inconsistent enrollment data for ${enrollmentKey}`
        );
      }
    }

    if (rowKind === "SCHEDULE") {
      enrollment.scheduleRows.push(
        row
      );
    }

    const paymentKey =
      cleanString(
        row.importPaymentKey
      );

    if (paymentKey) {
      if (
        !paymentKeys.has(
          paymentKey
        )
      ) {
        paymentKeys.add(
          paymentKey
        );

        enrollment.paymentRows.push(
          row
        );
      }
    }
  }

  for (const enrollment of enrollmentMap.values()) {
    if (
      enrollment.scheduleRows.length !==
      SCHEME_DURATION
    ) {
      errors.push(
        `${enrollment.enrollmentKey}: expected 11 schedule rows, found ${enrollment.scheduleRows.length}`
      );
    }

    const installmentNumbers =
      enrollment.scheduleRows.map(
        (r) =>
          toNumber(
            r.installmentNumber
          )
      );

    const uniqueNumbers =
      new Set(
        installmentNumbers
      );

    if (
      uniqueNumbers.size !==
      SCHEME_DURATION
    ) {
      errors.push(
        `${enrollment.enrollmentKey}: duplicate/missing installment numbers`
      );
    }

    for (
      let n = 1;
      n <= SCHEME_DURATION;
      n++
    ) {
      if (!uniqueNumbers.has(n)) {
        errors.push(
          `${enrollment.enrollmentKey}: installment ${n} missing`
        );
      }
    }

    const paymentTotal =
      enrollment.paymentRows.reduce(
        (sum, row) =>
          sum +
          toNumber(
            row.paymentAmount
          ),
        0
      );

    const goldGrams =
      enrollment.paymentRows.reduce(
        (sum, row) =>
          sum +
          toNumber(
            row.paymentGramsAdded
          ),
        0
      );

    const firstSchedule =
      enrollment.scheduleRows[0];

    const fileTotalPaid =
      toNumber(
        firstSchedule?.totalPaid
      );

    const fileAccumulatedGrams =
      toNumber(
        firstSchedule?.accumulatedGrams
      );

    const couponCash =
      toNumber(
        firstSchedule?.couponTotalCashValue
      );

    const couponWeight =
      toNumber(
        firstSchedule?.couponTotalWeightGrams
      );

    if (
      Math.abs(
        paymentTotal -
          fileTotalPaid
      ) > 0.001
    ) {
      errors.push(
        `${enrollment.enrollmentKey}: totalPaid mismatch. Payments=${paymentTotal}, Excel=${fileTotalPaid}`
      );
    }

    if (
      enrollment.schemeType ===
      "GOLD LOCK"
    ) {
      if (
        Math.abs(
          goldGrams -
            fileAccumulatedGrams
        ) > 0.000001
      ) {
        errors.push(
          `${enrollment.enrollmentKey}: accumulated gold mismatch`
        );
      }

      if (
        Math.abs(
          goldGrams -
            couponWeight
        ) > 0.000001
      ) {
        errors.push(
          `${enrollment.enrollmentKey}: coupon gold mismatch`
        );
      }
    }

    if (
      enrollment.schemeType ===
      "GOLD CASH"
    ) {
      if (
        Math.abs(
          paymentTotal -
            couponCash
        ) > 0.001
      ) {
        errors.push(
          `${enrollment.enrollmentKey}: coupon cash mismatch`
        );
      }
    }
  }

  return {
    customers: [
      ...customerMap.values(),
    ],

    enrollments: [
      ...enrollmentMap.values(),
    ],

    errors,

    stats: {
      customers:
        customerMap.size,

      enrollments:
        enrollmentMap.size,

      schedules:
        [...enrollmentMap.values()]
          .reduce(
            (sum, e) =>
              sum +
              e.scheduleRows.length,
            0
          ),

      payments:
        paymentKeys.size,

      coupons:
        couponOwner.size,
    },
  };
}

// ============================================================
// CALCULATE FINAL ENROLLMENT VALUES SERVER SIDE
// ============================================================

function calculateEnrollment(
  enrollment: ParsedEnrollment
) {
  const {
    year: currentYear,
    month: currentMonth,
  } =
    getCurrentIndiaYearMonth();

  const paymentTotal =
    enrollment.paymentRows.reduce(
      (sum, row) =>
        sum +
        toNumber(
          row.paymentAmount
        ),
      0
    );

  const accumulatedGrams =
    enrollment.schemeType ===
    "GOLD LOCK"
      ? enrollment.paymentRows.reduce(
          (sum, row) =>
            sum +
            toNumber(
              row.paymentGramsAdded
            ),
          0
        )
      : 0;

  let paid = 0;
  let missed = 0;
  let upcoming = 0;

  const schedule =
    enrollment.scheduleRows
      .map((row) => {
        const installmentNumber =
          toNumber(
            row.installmentNumber
          );

        const dueDate =
          excelDateToDate(
            row.dueDate
          );

        if (!dueDate) {
          throw new Error(
            `${enrollment.enrollmentKey}: invalid dueDate for installment ${installmentNumber}`
          );
        }

        const paidAt =
          excelDateToDate(
            row.installmentPaidAt
          );

        const originallyPaid =
          cleanString(
            row.installmentStatus
          ).toUpperCase() ===
            "PAID" ||
          !!paidAt;

        let status:
          | "PAID"
          | "MISSED"
          | "UPCOMING";

        if (originallyPaid) {
          status = "PAID";
          paid++;
        } else {
          const comparison =
            compareYearMonth(
              dueDate,
              currentYear,
              currentMonth
            );

          if (comparison < 0) {
            status = "MISSED";
            missed++;
          } else {
            status = "UPCOMING";
            upcoming++;
          }
        }

        return {
          installmentNumber,

          dueDate,

          amount:
            toNumber(
              row.installmentAmountRow,
              enrollment.installmentAmount
            ),

          status,

          paidAt:
            status === "PAID"
              ? paidAt
              : null,

          paymentMode:
            status === "PAID"
              ? "OFFLINE"
              : null,

          rateType:
            enrollment.schemeRateType,

          rateUsed:
            status === "PAID"
              ? toNumber(
                  row.installmentRateUsed,
                  0
                ) || null
              : null,

          gramsAdded:
            status === "PAID" &&
            enrollment.schemeType ===
              "GOLD LOCK"
              ? toNumber(
                  row.installmentGramsAdded,
                  0
                )
              : null,

          note:
            cleanString(
              row.importPaymentKey
            )
              ? `Bulk migration payment: ${cleanString(
                  row.importPaymentKey
                )}`
              : "Bulk migration",
        };
      })
      .sort(
        (a, b) =>
          a.installmentNumber -
          b.installmentNumber
      );

  const installmentsLeft =
    SCHEME_DURATION - paid;

  const totalSchemeAmount =
    enrollment.installmentAmount *
    SCHEME_DURATION;

  const remainingAmount =
    Math.max(
      0,
      totalSchemeAmount -
        paymentTotal
    );

  const isCompleted =
    paid >= SCHEME_DURATION;

  return {
    paymentTotal,
    accumulatedGrams,

    paid,
    missed,
    upcoming,

    installmentsLeft,

    totalSchemeAmount,
    remainingAmount,

    isCompleted,

    schedule,
  };
}

// ============================================================
// POST
// ============================================================

export async function POST(
  request: Request
) {
  try {
    // ========================================================
    // AUTH - FIXED FOR YOUR lib/auth.ts
    // ========================================================

    const authHeader =
      request.headers.get(
        "authorization"
      );

    if (
      !authHeader ||
      !authHeader.startsWith(
        "Bearer "
      )
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Authorization token missing",
        },
        {
          status: 401,
        }
      );
    }

    const token =
      authHeader.slice(7).trim();

    let decoded: {
      id: string;
    };

    try {
      decoded =
        verifyToken(token);
    } catch (error) {
      console.error(
        "JWT VERIFY ERROR:",
        error
      );

      return NextResponse.json(
        {
          success: false,
          error:
            "Invalid or expired token",
        },
        {
          status: 401,
        }
      );
    }

    if (!decoded?.id) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Invalid token payload",
        },
        {
          status: 401,
        }
      );
    }

    // ========================================================
    // QUERY OPTIONS
    // ========================================================

    const url =
      new URL(request.url);

    const dryRun =
      url.searchParams.get(
        "dryRun"
      ) === "true";

    const resetCredentials =
      url.searchParams.get(
        "resetCredentials"
      ) !== "false";

    const onExisting =
      url.searchParams.get(
        "onExisting"
      ) ?? "error";

    if (
      !["error", "skip"].includes(
        onExisting
      )
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            'onExisting must be "error" or "skip"',
        },
        {
          status: 400,
        }
      );
    }

    // ========================================================
    // FILE
    // ========================================================

    const formData =
      await request.formData();

    const file =
      formData.get("file");

    if (
      !file ||
      !(file instanceof File)
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            'Upload Excel using form-data field "file"',
        },
        {
          status: 400,
        }
      );
    }

    if (
      file.size >
      5 * 1024 * 1024
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Excel file exceeds 5 MB.",
        },
        {
          status: 400,
        }
      );
    }

    const buffer =
      Buffer.from(
        await file.arrayBuffer()
      );

    // ========================================================
    // PARSE
    // ========================================================

    const rows =
      readBulkSheet(buffer);

    if (rows.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error:
            "No import rows found.",
        },
        {
          status: 400,
        }
      );
    }

    const parsed =
      buildImportStructure(rows);

    if (
      parsed.errors.length >
      0
    ) {
      return NextResponse.json(
        {
          success: false,

          stage: "VALIDATION",

          message:
            "Excel validation failed. Nothing was uploaded.",

          stats:
            parsed.stats,

          errors:
            parsed.errors,
        },
        {
          status: 400,
        }
      );
    }

    // ========================================================
    // SCHEME VALIDATION
    // ========================================================

    const schemes =
      await prisma.scheme.findMany({
        where: {
          id: {
            in: [
              GOLD_LOCK_SCHEME_ID,
              GOLD_CASH_SCHEME_ID,
            ],
          },
        },

        select: {
          id: true,
          name: true,
          durationMonths: true,
          rateType: true,
        },
      });

    if (schemes.length !== 2) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Gold Lock or Gold Cash scheme is missing from database.",
        },
        {
          status: 400,
        }
      );
    }

    for (const scheme of schemes) {
      if (
        scheme.durationMonths !==
        SCHEME_DURATION
      ) {
        return NextResponse.json(
          {
            success: false,
            error: `Scheme ${scheme.name} is not an 11-month scheme.`,
          },
          {
            status: 400,
          }
        );
      }
    }

    // ========================================================
    // DB COLLISION CHECKS
    // ========================================================

    const usernames =
      parsed.customers.map(
        (c) => c.username
      );

    const phones =
      parsed.customers.map(
        (c) => c.phone
      );

    const couponCodes =
      parsed.enrollments.map(
        (e) => e.couponCode
      );

    const existingUsers =
      await prisma.customer.findMany({
        where: {
          OR: [
            {
              username: {
                in: usernames,
              },
            },
            {
              phone: {
                in: phones,
              },
            },
          ],
        },

        select: {
          id: true,
          name: true,
          username: true,
          phone: true,
        },
      });

    const usernameConflicts =
      existingUsers.filter(
        (existing) => {
          const imported =
            parsed.customers.find(
              (c) =>
                c.username ===
                existing.username
            );

          return (
            imported &&
            imported.phone !==
              existing.phone
          );
        }
      );

    if (
      usernameConflicts.length >
      0
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Username conflicts detected.",

          conflicts:
            usernameConflicts,
        },
        {
          status: 409,
        }
      );
    }

    const phoneCounts =
      new Map<string, number>();

    for (
      const customer of existingUsers
    ) {
      phoneCounts.set(
        customer.phone,
        (phoneCounts.get(
          customer.phone
        ) ?? 0) + 1
      );
    }

    const duplicatedPhones = [
      ...phoneCounts.entries(),
    ]
      .filter(
        ([, count]) =>
          count > 1
      )
      .map(
        ([phone]) => phone
      );

    if (
      duplicatedPhones.length >
      0
    ) {
      return NextResponse.json(
        {
          success: false,

          error:
            "Multiple existing Customer rows use the same phone number.",

          phones:
            duplicatedPhones,
        },
        {
          status: 409,
        }
      );
    }

    const existingCoupons =
      await prisma.coupon.findMany({
        where: {
          code: {
            in: couponCodes,
          },
        },

        select: {
          id: true,
          code: true,
          customerSchemeId: true,
        },
      });

    if (
      existingCoupons.length >
        0 &&
      onExisting === "error"
    ) {
      return NextResponse.json(
        {
          success: false,

          error:
            "Some coupon codes already exist. Import stopped.",

          coupons:
            existingCoupons,
        },
        {
          status: 409,
        }
      );
    }

    const existingEnrollmentConflicts: any[] =
      [];

    for (
      const customer of parsed.customers
    ) {
      const existingCustomer =
        existingUsers.find(
          (existing) =>
            existing.username ===
              customer.username ||
            existing.phone ===
              customer.phone
        );

      if (!existingCustomer) {
        continue;
      }

      for (
        const enrollment of customer.enrollments
      ) {
        const existingScheme =
          await prisma.customerScheme.findFirst({
            where: {
              customerId:
                existingCustomer.id,

              schemeId:
                enrollment.schemeId,
            },

            select: {
              id: true,
              customerId: true,
              schemeId: true,
            },
          });

        if (existingScheme) {
          existingEnrollmentConflicts.push({
            customer:
              customer.name,

            phone:
              customer.phone,

            schemeId:
              enrollment.schemeId,

            customerSchemeId:
              existingScheme.id,
          });
        }
      }
    }

    if (
      existingEnrollmentConflicts.length >
        0 &&
      onExisting === "error"
    ) {
      return NextResponse.json(
        {
          success: false,

          error:
            "Some customer scheme enrollments already exist.",

          conflicts:
            existingEnrollmentConflicts,
        },
        {
          status: 409,
        }
      );
    }

    // ========================================================
    // DRY RUN
    // ========================================================

    if (dryRun) {
      return NextResponse.json({
        success: true,

        dryRun: true,

        message:
          "Validation passed. Nothing was written to database.",

        stats: {
          ...parsed.stats,

          existingCustomers:
            existingUsers.length,

          existingEnrollments:
            existingEnrollmentConflicts.length,

          existingCoupons:
            existingCoupons.length,
        },
      });
    }

    // ========================================================
    // HASH PASSWORDS USING YOUR EXISTING hashPassword()
    // ========================================================

    const passwordHashMap =
      new Map<string, string>();

    for (
      const customer of parsed.customers
    ) {
      passwordHashMap.set(
        customer.customerKey,

        await hashPassword(
          customer.plainPassword
        )
      );
    }

    // ========================================================
    // ONE DATABASE TRANSACTION
    // ========================================================

    const result =
      await prisma.$transaction(
        async (tx) => {
          let createdCustomers = 0;
          let reusedCustomers = 0;

          let createdEnrollments = 0;
          let skippedEnrollments = 0;

          let createdInstallments = 0;
          let createdPayments = 0;
          let createdCoupons = 0;

          for (
            const customer of parsed.customers
          ) {
            const candidates =
              await tx.customer.findMany({
                where: {
                  OR: [
                    {
                      username:
                        customer.username,
                    },
                    {
                      phone:
                        customer.phone,
                    },
                  ],
                },
              });

            let dbCustomer =
              candidates.find(
                (c) =>
                  c.phone ===
                  customer.phone
              );

            if (!dbCustomer) {
              dbCustomer =
                candidates.find(
                  (c) =>
                    c.username ===
                    customer.username
                );
            }

            if (!dbCustomer) {
              dbCustomer =
                await tx.customer.create({
                  data: {
                    name:
                      customer.name,

                    phone:
                      customer.phone,

                    username:
                      customer.username,

                    password:
                      passwordHashMap.get(
                        customer.customerKey
                      )!,

                    mpin:
                      customer.mpin,
                  },
                });

              createdCustomers++;
            } else {
              const updateData: any = {
                name:
                  customer.name,

                phone:
                  customer.phone,

                username:
                  customer.username,

                mpin:
                  customer.mpin,
              };

              if (
                resetCredentials
              ) {
                updateData.password =
                  passwordHashMap.get(
                    customer.customerKey
                  )!;
              }

              dbCustomer =
                await tx.customer.update({
                  where: {
                    id:
                      dbCustomer.id,
                  },

                  data:
                    updateData,
                });

              reusedCustomers++;
            }

            for (
              const enrollment of customer.enrollments
            ) {
              const existing =
                await tx.customerScheme.findFirst({
                  where: {
                    customerId:
                      dbCustomer.id,

                    schemeId:
                      enrollment.schemeId,
                  },
                });

              if (existing) {
                if (
                  onExisting ===
                  "skip"
                ) {
                  skippedEnrollments++;
                  continue;
                }

                throw new Error(
                  `Customer ${customer.name} already has scheme ${enrollment.schemeId}`
                );
              }

              const calculated =
                calculateEnrollment(
                  enrollment
                );

              const customerScheme =
                await tx.customerScheme.create({
                  data: {
                    customerId:
                      dbCustomer.id,

                    schemeId:
                      enrollment.schemeId,

                    installmentAmount:
                      enrollment.installmentAmount,

                    totalPaid:
                      calculated.paymentTotal,

                    remainingAmount:
                      calculated.remainingAmount,

                    installmentsPaid:
                      calculated.paid,

                    installmentsLeft:
                      calculated.installmentsLeft,

                    isCompleted:
                      calculated.isCompleted,

                    startDate:
                      enrollment.startDate,

                    accumulatedGrams:
                      calculated.accumulatedGrams,
                  },
                });

              createdEnrollments++;

              await tx.schemeInstallment.createMany({
                data:
                  calculated.schedule.map(
                    (item) => ({
                      customerSchemeId:
                        customerScheme.id,

                      installmentNumber:
                        item.installmentNumber,

                      dueDate:
                        item.dueDate,

                      amount:
                        item.amount,

                      status:
                        item.status as any,

                      paidAt:
                        item.paidAt,

                      paymentMode:
                        item.paymentMode as any,

                      rateType:
                        item.rateType as any,

                      rateUsed:
                        item.rateUsed,

                      gramsAdded:
                        item.gramsAdded,

                      razorpayPaymentId:
                        null,

                      note:
                        item.note,
                    })
                  ),
              });

              createdInstallments +=
                calculated.schedule.length;

              const paymentData =
                enrollment.paymentRows.map(
                  (row) => {
                    const paidAt =
                      excelDateToDate(
                        row.paymentPaidAt
                      );

                    if (!paidAt) {
                      throw new Error(
                        `${enrollment.enrollmentKey}: payment date missing for ${row.importPaymentKey}`
                      );
                    }

                    const rateType =
                      cleanString(
                        row.paymentRateType
                      ) ||
                      enrollment.schemeRateType;

                    const rateUsed =
                      toNumber(
                        row.paymentRateUsed,
                        0
                      ) || null;

                    const gramsAdded =
                      enrollment.schemeType ===
                      "GOLD LOCK"
                        ? toNumber(
                            row.paymentGramsAdded,
                            0
                          )
                        : null;

                    return {
                      customerSchemeId:
                        customerScheme.id,

                      amountPaid:
                        toNumber(
                          row.paymentAmount
                        ),

                      liveRate22K:
                        rateType ===
                          "GOLD_22K"
                          ? rateUsed
                          : null,

                      rateType:
                        rateType as any,

                      rateUsed,

                      gramsAdded,

                      paidAt,

                      paymentMode:
                        "OFFLINE" as any,

                      reference:
                        cleanString(
                          row.paymentReference
                        ) ||
                        cleanString(
                          row.importPaymentKey
                        ),
                    };
                  }
                );

              if (
                paymentData.length >
                0
              ) {
                await tx.paymentHistory.createMany({
                  data:
                    paymentData,
                });

                createdPayments +=
                  paymentData.length;
              }

              const couponCash =
                enrollment.schemeType ===
                "GOLD CASH"
                  ? calculated.paymentTotal
                  : 0;

              const couponWeight =
                enrollment.schemeType ===
                "GOLD LOCK"
                  ? calculated.accumulatedGrams
                  : 0;

              await tx.coupon.create({
                data: {
                  code:
                    enrollment.couponCode,

                  customerId:
                    dbCustomer.id,

                  customerSchemeId:
                    customerScheme.id,

                  schemeId:
                    enrollment.schemeId,

                  type:
                    enrollment.couponType,

                  totalCashValue:
                    couponCash,

                  totalWeightGrams:
                    couponWeight,

                  value:
                    enrollment.schemeType ===
                    "GOLD LOCK"
                      ? couponWeight
                      : couponCash,

                  isUsed:
                    false,

                  isActive:
                    true,

                  isPreClosed:
                    false,

                  description:
                    "Bulk migrated historical scheme data",
                },
              });

              createdCoupons++;

              const [
                dbPayments,
                dbInstallments,
                dbCoupon,
              ] =
                await Promise.all([
                  tx.paymentHistory.aggregate({
                    where: {
                      customerSchemeId:
                        customerScheme.id,
                    },

                    _sum: {
                      amountPaid:
                        true,

                      gramsAdded:
                        true,
                    },

                    _count: {
                      id: true,
                    },
                  }),

                  tx.schemeInstallment.findMany({
                    where: {
                      customerSchemeId:
                        customerScheme.id,
                    },

                    select: {
                      status: true,
                      gramsAdded: true,
                      amount: true,
                    },
                  }),

                  tx.coupon.findUnique({
                    where: {
                      customerSchemeId:
                        customerScheme.id,
                    },
                  }),
                ]);

              if (
                dbInstallments.length !==
                SCHEME_DURATION
              ) {
                throw new Error(
                  `${customer.name}: installment count is ${dbInstallments.length}, expected 11`
                );
              }

              const dbPaidAmount =
                dbPayments._sum
                  .amountPaid ?? 0;

              if (
                Math.abs(
                  dbPaidAmount -
                    calculated.paymentTotal
                ) >
                0.001
              ) {
                throw new Error(
                  `${customer.name}: PaymentHistory total verification failed`
                );
              }

              if (
                enrollment.schemeType ===
                "GOLD LOCK"
              ) {
                const dbGrams =
                  dbPayments._sum
                    .gramsAdded ?? 0;

                if (
                  Math.abs(
                    dbGrams -
                      calculated.accumulatedGrams
                  ) >
                    0.000001 ||
                  Math.abs(
                    (dbCoupon
                      ?.totalWeightGrams ??
                      0) -
                      calculated.accumulatedGrams
                  ) >
                    0.000001
                ) {
                  throw new Error(
                    `${customer.name}: accumulated gold verification failed`
                  );
                }
              }

              if (
                enrollment.schemeType ===
                "GOLD CASH"
              ) {
                if (
                  Math.abs(
                    (dbCoupon
                      ?.totalCashValue ??
                      0) -
                      calculated.paymentTotal
                  ) >
                  0.001
                ) {
                  throw new Error(
                    `${customer.name}: Gold Cash coupon verification failed`
                  );
                }
              }
            }
          }

          return {
            createdCustomers,
            reusedCustomers,

            createdEnrollments,
            skippedEnrollments,

            createdInstallments,
            createdPayments,
            createdCoupons,
          };
        },
        {
          maxWait: 20_000,
          timeout: 120_000,
        }
      );

    return NextResponse.json({
      success: true,

      message:
        "Gold Lock and Gold Cash bulk migration completed successfully.",

      input: {
        file:
          file.name,

        customers:
          parsed.stats.customers,

        enrollments:
          parsed.stats.enrollments,

        schedules:
          parsed.stats.schedules,

        payments:
          parsed.stats.payments,

        coupons:
          parsed.stats.coupons,
      },

      database:
        result,
    });
  } catch (error: any) {
    console.error(
      "BULK IMPORT ERROR:",
      error
    );

    return NextResponse.json(
      {
        success: false,

        error:
          error?.message ??
          "Bulk import failed.",

        message:
          "The transaction was rolled back. No partial bulk-import data was committed.",
      },
      {
        status: 500,
      }
    );
  }
}
