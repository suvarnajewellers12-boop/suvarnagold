"use client";

import { useEffect, useMemo, useState } from "react";
import { SidebarProvider } from "@/components/ui/sidebar";
import { DashboardSidebar } from "@/components/DashboardSidebar";
import { LuxuryCard } from "@/components/LuxuryCard";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { SuccessToast } from "@/components/SuccessToast";
import { Badge } from "@/components/ui/badge";
import { useAuth } from "@/hooks/useAuth";
import {
  Plus,
  X,
  Phone,
  UserCircle,
  Check,
  ChevronsUpDown,
  ChevronRight,
  Loader2,
  Search,
  RefreshCcw,
  Scale,
  FileText,
  CreditCard,
  UserPlus,
  Gem,
  Coins,
  CircleDollarSign,
  AlertTriangle,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";

let customerRegistryCache: {
  customers: any[] | null;
  schemes: any[] | null;
} = { customers: null, schemes: null };

type SchemeRateType = "CASH" | "GOLD_22K" | "GOLD_18K" | "SILVER";

// Same allowed installment amounts as the assignment API.
const ASSIGNMENT_AMOUNT_OPTIONS = [
  500, 1000, 2000, 5000, 7000, 10000, 15000, 20000,
  25000, 30000, 40000, 50000, 75000, 100000, 125000,
  150000, 175000, 200000,
] as const;

const getDefaultAssignmentAmount = (scheme: any) => {
  const masterAmount = Number(scheme?.monthlyAmount);
  return ASSIGNMENT_AMOUNT_OPTIONS.includes(
    masterAmount as (typeof ASSIGNMENT_AMOUNT_OPTIONS)[number]
  ) ? masterAmount : 1000;
};


const normalizeRateType = (scheme: any): SchemeRateType => {
  const raw = String(scheme?.rateType ?? "").toUpperCase();
  if (raw === "GOLD_22K") return "GOLD_22K";
  if (raw === "GOLD_18K") return "GOLD_18K";
  if (raw === "SILVER") return "SILVER";
  if (scheme?.isWeightBased === true) return "GOLD_22K";
  return "CASH";
};

const getSchemeTypeLabel = (scheme: any) => {
  switch (normalizeRateType(scheme)) {
    case "GOLD_22K": return "22K Gold";
    case "GOLD_18K": return "18K Gold";
    case "SILVER": return "Silver";
    case "CASH": return "Cash";
  }
};

const getMissedInstallments = (customerScheme: any) => {
  if (!Array.isArray(customerScheme?.installments)) return [];
  return [...customerScheme.installments]
    .filter((item: any) => item.status === "MISSED")
    .sort((a: any, b: any) => Number(a.installmentNumber) - Number(b.installmentNumber));
};


type OfflinePaymentType = "CURRENT" | "MISSED";

type SchemePaymentMethod =
  | "CASH"
  | "UPI"
  | "DEBIT_CARD"
  | "CREDIT_CARD";

type PaymentSplitForm = {
  method: SchemePaymentMethod;
  label: string;
  amount: string;
  reference: string;
  selected: boolean;
};

const createDefaultPaymentSplits = (
  totalAmount = 0
): PaymentSplitForm[] => [
  {
    method: "CASH",
    label: "Cash",
    amount:
      totalAmount > 0
        ? String(totalAmount)
        : "",
    reference: "",
    selected: true,
  },
  {
    method: "UPI",
    label: "UPI",
    amount: "",
    reference: "",
    selected: false,
  },
  {
    method: "DEBIT_CARD",
    label: "Debit Card",
    amount: "",
    reference: "",
    selected: false,
  },
  {
    method: "CREDIT_CARD",
    label: "Credit Card",
    amount: "",
    reference: "",
    selected: false,
  },
];

const getIndiaDateParts = (
  date = new Date()
) => {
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
};

const isSameIndiaMonth = (
  first: Date,
  second: Date
) => {
  const a =
    getIndiaDateParts(first);

  const b =
    getIndiaDateParts(second);

  return (
    a.year === b.year &&
    a.month === b.month
  );
};

const isUninitializedZeroPaymentScheme = (customerScheme: any) => {
  if (!customerScheme || customerScheme.isCompleted) return false;

  return (
    Number(customerScheme.installmentsPaid || 0) === 0 &&
    Number(customerScheme.totalPaid || 0) === 0 &&
    Number(customerScheme.installmentAmount || 0) === 0 &&
    Number(customerScheme.remainingAmount || 0) === 0 &&
    Number(customerScheme.accumulatedGrams || 0) === 0 &&
    Array.isArray(customerScheme.installments) &&
    customerScheme.installments.length === 0 &&
    (!Array.isArray(customerScheme.payments) ||
      customerScheme.payments.length === 0)
  );
};

const getCurrentMonthInstallment = (
  customerScheme: any
) => {
  if (
    !Array.isArray(
      customerScheme?.installments
    )
  ) {
    return null;
  }

  const now = new Date();

  return (
    [...customerScheme.installments]
      .filter(
        (item: any) =>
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
        (a: any, b: any) =>
          Number(
            a.installmentNumber
          ) -
          Number(
            b.installmentNumber
          )
      )[0] ?? null
  );
};

const getOfflinePaymentTotal = (
  customerScheme: any,
  paymentType: OfflinePaymentType,
  missedCount = 1
) => {
  if (
    paymentType ===
    "CURRENT"
  ) {
    const current =
      getCurrentMonthInstallment(
        customerScheme
      );

    return Number(
      current?.amount || 0
    );
  }

  return getMissedInstallments(
    customerScheme
  )
    .slice(
      0,
      missedCount
    )
    .reduce(
      (
        sum: number,
        item: any
      ) =>
        sum +
        Number(
          item.amount || 0
        ),
      0
    );
};

const getSchemeIcon = (scheme: any) => {
  switch (normalizeRateType(scheme)) {
    case "GOLD_22K":
    case "GOLD_18K": return Gem;
    case "SILVER": return Coins;
    case "CASH": return CircleDollarSign;
  }
};

const CustomerSkeleton = () => (
  <div className="border border-gold/10 rounded-[22px] overflow-hidden bg-white animate-pulse p-6">
    <div className="flex items-center gap-4 mb-4">
      <div className="h-12 w-12 rounded-full bg-slate-100" />
      <div className="space-y-2">
        <div className="h-4 w-24 bg-slate-100 rounded" />
        <div className="h-3 w-16 bg-slate-50 rounded" />
      </div>
    </div>
    <div className="h-5 w-32 bg-slate-50 rounded-full" />
  </div>
);

const SuperadminCustomerManagement = () => {
  const { token, isAuthChecking, isAuthenticated } = useAuth();

  const [customers, setCustomers] = useState<any[]>([]);
  const [schemes, setSchemes] = useState<any[]>([]);
  const [selectedSchemeId, setSelectedSchemeId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [selectedCustomer, setSelectedCustomer] = useState<any>(null);
  const [openDropdown, setOpenDropdown] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const [isAssigning, setIsAssigning] = useState(false);
  const [assigningSchemeId, setAssigningSchemeId] = useState("");
  const [assigningInstallmentAmount, setAssigningInstallmentAmount] = useState(1000);
  const [isProcessingPayment, setIsProcessingPayment] = useState<string | null>(null);

  const [isUpdatingPassword, setIsUpdatingPassword] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [isSavingPassword, setIsSavingPassword] = useState(false);
  const [isCreating, setIsCreating] = useState(false);

  const [legacySchemeToInitialize, setLegacySchemeToInitialize] =
    useState<any | null>(null);
  const [legacyInstallmentAmount, setLegacyInstallmentAmount] =
    useState<number>(1000);
  const [isInitializingLegacyScheme, setIsInitializingLegacyScheme] =
    useState(false);

  const [offlinePaymentScheme, setOfflinePaymentScheme] = useState<any | null>(null);
  const [offlinePaymentType, setOfflinePaymentType] =
    useState<OfflinePaymentType>("CURRENT");
  const [missedInstallmentsToClear, setMissedInstallmentsToClear] = useState(1);
  const [isOfflinePaymentDialogOpen, setIsOfflinePaymentDialogOpen] = useState(false);
  const [paymentSplits, setPaymentSplits] =
    useState<PaymentSplitForm[]>(
      createDefaultPaymentSplits()
    );
  const [offlinePaymentNote, setOfflinePaymentNote] = useState("");

  const [form, setForm] = useState({ name: "", username: "", password: "", phone: "" });
  const [toastMessage, setToastMessage] = useState("");
  const [showToast, setShowToast] = useState(false);

  const fetchData = async (forceRefresh = false) => {
    if (!forceRefresh && customerRegistryCache.customers && customerRegistryCache.schemes) {
      setCustomers(customerRegistryCache.customers);
      setSchemes(customerRegistryCache.schemes);
      setIsInitialLoading(false);
      return;
    }

    setIsInitialLoading(true);
    try {
      const [resS, resC] = await Promise.all([
        fetch("https://suvarnagold-16e5.vercel.app/api/schemes/all", {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        }),
        fetch("https://suvarnagold-16e5.vercel.app/api/customers/all", {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        }),
      ]);

      const dataS = await resS.json();
      const dataC = await resC.json();

      if (resS.ok && resC.ok) {
        const fetchedSchemes = dataS.schemes || [];
        const fetchedCustomers = dataC.customers || [];
        setSchemes(fetchedSchemes);
        setCustomers(fetchedCustomers);
        customerRegistryCache.schemes = fetchedSchemes;
        customerRegistryCache.customers = fetchedCustomers;
      } else {
        setToastMessage(dataC?.error || dataS?.error || "Unable to fetch customer registry.");
        setShowToast(true);
      }
    } catch (error) {
      console.error("Fetch error", error);
      setToastMessage("Unable to fetch customer registry.");
      setShowToast(true);
    } finally {
      setIsInitialLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshSelectedCustomer = async () => {
    if (!selectedCustomer?.id) return;

    const res = await fetch(
      `https://suvarnagold-16e5.vercel.app/api/customers/${selectedCustomer.id}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      }
    );

    const data = await res.json();
    if (res.ok && data?.customer) setSelectedCustomer(data.customer);
  };

  const generateCustomerReport = (customer: any) => {
    const doc = new jsPDF();
    doc.setFontSize(20);
    doc.text(`Statement: ${customer.name}`, 14, 22);
    doc.setFontSize(10);
    doc.text(`Phone: ${customer.phone} | Generated: ${new Date().toLocaleDateString()}`, 14, 30);

    const body = (customer.schemes || []).map((cs: any) => {
      const rateType = normalizeRateType(cs.scheme);
      return [
        cs.scheme.name,
        getSchemeTypeLabel(cs.scheme),
        cs.installmentsPaid,
        `Rs. ${Number(cs.totalPaid || 0).toLocaleString()}`,
        rateType === "CASH" ? "-" : `${Number(cs.accumulatedGrams || 0).toFixed(3)}g`,
        getMissedInstallments(cs).length,
        cs.isCompleted ? "COMPLETED" : "ACTIVE",
      ];
    });

    autoTable(doc, {
      startY: 40,
      head: [["Scheme Name", "Type", "Paid Months", "Total Cash", "Weight", "Missed", "Status"]],
      body,
      headStyles: { fillColor: [184, 134, 11] },
    });

    doc.save(`${customer.name}_Suvarna_Report.pdf`);
  };

  const startFirstOfflinePayment = (customerScheme: any) => {
    const current = getCurrentMonthInstallment(customerScheme);
    if (current) {
      openOfflinePaymentDialog(customerScheme, "CURRENT");
      return;
    }

    if (isUninitializedZeroPaymentScheme(customerScheme)) {
      setLegacySchemeToInitialize(customerScheme);
      setLegacyInstallmentAmount(
        getDefaultAssignmentAmount(customerScheme.scheme)
      );
      return;
    }

    setToastMessage(
      "No current-month unpaid installment is available. Review the installment schedule."
    );
    setShowToast(true);
  };

  const initializeLegacyEnrollment = async () => {
    if (!legacySchemeToInitialize || !selectedCustomer?.id) return;

    if (
      !ASSIGNMENT_AMOUNT_OPTIONS.includes(
        legacyInstallmentAmount as (typeof ASSIGNMENT_AMOUNT_OPTIONS)[number]
      )
    ) {
      setToastMessage("Select a valid installment amount.");
      setShowToast(true);
      return;
    }

    setIsInitializingLegacyScheme(true);
    try {
      const response = await fetch(
        "https://suvarnagold-16e5.vercel.app/api/schemes/assign-scheme",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            action: "INITIALIZE_EXISTING",
            customerSchemeId: legacySchemeToInitialize.id,
            installmentAmount: legacyInstallmentAmount,
          }),
        }
      );

      const data = await response.json();

      if (!response.ok || !data?.enrollment) {
        throw new Error(data?.error || "Unable to initialize the first installment.");
      }

      const updatedEnrollment = data.enrollment;
      setSelectedCustomer((prev: any) =>
        prev
          ? {
              ...prev,
              schemes: (prev.schemes || []).map((cs: any) =>
                cs.id === updatedEnrollment.id ? updatedEnrollment : cs
              ),
            }
          : prev
      );

      setLegacySchemeToInitialize(null);
      setToastMessage(
        `Installment fixed at ₹${legacyInstallmentAmount.toLocaleString("en-IN")}/month. Record the first store payment below.`
      );
      setShowToast(true);

      customerRegistryCache = { customers: null, schemes: null };
      openOfflinePaymentDialog(updatedEnrollment, "CURRENT");
    } catch (error: any) {
      console.error("Initialize first installment error:", error);
      setToastMessage(error?.message || "Unable to prepare first installment.");
      setShowToast(true);
    } finally {
      setIsInitializingLegacyScheme(false);
    }
  };

  const openOfflinePaymentDialog = (
    customerScheme: any,
    paymentType: OfflinePaymentType
  ) => {
    const total =
      getOfflinePaymentTotal(
        customerScheme,
        paymentType,
        1
      );

    if (
      paymentType ===
      "CURRENT"
    ) {
      const current =
        getCurrentMonthInstallment(
          customerScheme
        );

      if (!current) {
        setToastMessage(
          "There is no current-month installment available for offline payment."
        );
        setShowToast(true);
        return;
      }
    }

    if (
      paymentType ===
        "MISSED" &&
      getMissedInstallments(
        customerScheme
      ).length === 0
    ) {
      setToastMessage(
        "There are no missed installments to clear."
      );
      setShowToast(true);
      return;
    }

    setOfflinePaymentScheme(
      customerScheme
    );

    setOfflinePaymentType(
      paymentType
    );

    setMissedInstallmentsToClear(
      1
    );

    setPaymentSplits(
      createDefaultPaymentSplits(
        total
      )
    );

    setOfflinePaymentNote("");

    setIsOfflinePaymentDialogOpen(
      true
    );
  };

  const resetOfflinePaymentDialog =
    () => {
      setOfflinePaymentScheme(
        null
      );

      setOfflinePaymentType(
        "CURRENT"
      );

      setMissedInstallmentsToClear(
        1
      );

      setPaymentSplits(
        createDefaultPaymentSplits()
      );

      setOfflinePaymentNote("");
    };

  const updatePaymentSplit = (
    method: SchemePaymentMethod,
    patch: Partial<
      PaymentSplitForm
    >
  ) => {
    setPaymentSplits(
      (previous) =>
        previous.map(
          (split) =>
            split.method ===
            method
              ? {
                  ...split,
                  ...patch,
                }
              : split
        )
    );
  };

  const handlePaymentMethodToggle = (
    method: SchemePaymentMethod
  ) => {
    setPaymentSplits(
      (previous) =>
        previous.map(
          (split) => {
            if (
              split.method !==
              method
            ) {
              return split;
            }

            const selected =
              !split.selected;

            return {
              ...split,
              selected,
              amount:
                selected
                  ? split.amount
                  : "",
              reference:
                selected
                  ? split.reference
                  : "",
            };
          }
        )
    );
  };

  const handleMissedCountChange = (
    value: number
  ) => {
    if (
      !offlinePaymentScheme
    ) {
      return;
    }

    setMissedInstallmentsToClear(
      value
    );

    const total =
      getOfflinePaymentTotal(
        offlinePaymentScheme,
        "MISSED",
        value
      );

    // Reset tender allocation when the selected missed total changes.
    setPaymentSplits(
      createDefaultPaymentSplits(
        total
      )
    );
  };

  const handleManualPayment =
    async () => {
      if (
        !offlinePaymentScheme
      ) {
        return;
      }

      const customerScheme =
        offlinePaymentScheme;

      const expectedAmount =
        getOfflinePaymentTotal(
          customerScheme,
          offlinePaymentType,
          missedInstallmentsToClear
        );

      const activeSplits =
        paymentSplits
          .filter(
            (split) =>
              split.selected
          )
          .map(
            (split) => ({
              method:
                split.method,

              amount:
                Number(
                  split.amount ||
                    0
                ),

              reference:
                split.reference
                  .trim() ||
                undefined,
            })
          )
          .filter(
            (split) =>
              split.amount >
              0
          );

      const receivedAmount =
        activeSplits.reduce(
          (
            sum,
            split
          ) =>
            sum +
            split.amount,
          0
        );

      if (
        activeSplits.length ===
        0
      ) {
        setToastMessage(
          "Select at least one payment method and enter the amount."
        );
        setShowToast(true);
        return;
      }

      if (
        Math.abs(
          receivedAmount -
            expectedAmount
        ) > 0.009
      ) {
        setToastMessage(
          `Payment methods total must exactly equal ₹${Number(
            expectedAmount
          ).toLocaleString("en-IN")}.`
        );
        setShowToast(true);
        return;
      }

      const currentInstallment =
        getCurrentMonthInstallment(
          customerScheme
        );

      const missedInstallments =
        getMissedInstallments(
          customerScheme
        );

      const installmentsToPay =
        missedInstallments.slice(
          0,
          missedInstallmentsToClear
        );

      const installmentIds =
        installmentsToPay.map(
          (item: any) =>
            item.id
        );

      setIsProcessingPayment(
        customerScheme.id
      );

      try {
        const res =
          await fetch(
            "https://suvarnagold-16e5.vercel.app/api/schemes/payoffline",
            {
              method: "POST",

              headers: {
                "Content-Type":
                  "application/json",

                Authorization:
                  `Bearer ${token}`,
              },

              body:
                JSON.stringify({
                  customerSchemeId:
                    customerScheme.id,

                  paymentType:
                    offlinePaymentType,

                  ...(offlinePaymentType ===
                  "CURRENT"
                    ? {
                        installmentId:
                          currentInstallment
                            ?.id,
                      }
                    : {
                        installmentIds,
                      }),

                  payments:
                    activeSplits,

                  note:
                    offlinePaymentNote
                      .trim() ||
                    undefined,
                }),
            }
          );

        const data =
          await res.json();

        if (!res.ok) {
          setToastMessage(
            data?.error ||
              "Unable to record offline payment."
          );
          setShowToast(
            true
          );
          return;
        }

        const gramsAdded =
          Number(
            data?.summary
              ?.totalGramsAdded ||
              0
          );

        const rateType =
          String(
            data?.summary
              ?.rateType ||
              ""
          );

        if (
          rateType !==
            "CASH" &&
          gramsAdded > 0
        ) {
          setToastMessage(
            `${offlinePaymentType === "CURRENT" ? "Offline payment" : "Missed payment"} recorded successfully ✅ ${gramsAdded.toFixed(
              3
            )}g added to the customer wallet.`
          );
        } else {
          setToastMessage(
            `${
              offlinePaymentType ===
              "CURRENT"
                ? "Offline payment"
                : "Missed payment"
            } recorded successfully ✅`
          );
        }

        setShowToast(true);

        setIsOfflinePaymentDialogOpen(
          false
        );

        resetOfflinePaymentDialog();

        customerRegistryCache = {
          customers: null,
          schemes: null,
        };

        await refreshSelectedCustomer();
        await fetchData(
          true
        );
      } catch (error) {
        console.error(
          "Offline payment error:",
          error
        );

        setToastMessage(
          "Unable to record offline payment."
        );

        setShowToast(
          true
        );
      } finally {
        setIsProcessingPayment(
          null
        );
      }
    };

  const handleAssignNewScheme = async () => {
    if (!selectedCustomer?.id || !assigningSchemeId) {
      return;
    }

    if (
      !ASSIGNMENT_AMOUNT_OPTIONS.includes(
        assigningInstallmentAmount as (typeof ASSIGNMENT_AMOUNT_OPTIONS)[number]
      )
    ) {
      setToastMessage("Select a valid monthly installment amount.");
      setShowToast(true);
      return;
    }

    setIsCreating(true);
    try {
      const res = await fetch(
        "https://suvarnagold-16e5.vercel.app/api/schemes/assign-scheme",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            customerId: selectedCustomer.id,
            schemeId: assigningSchemeId,
            installmentAmount: assigningInstallmentAmount,
          }),
        }
      );

      const data = await res.json();

      if (res.ok) {
        setToastMessage(
          `Scheme assigned at ₹${assigningInstallmentAmount.toLocaleString("en-IN")}/month. The first installment can now be paid offline.`
        );
        setShowToast(true);
        setIsAssigning(false);
        setAssigningSchemeId("");
        setAssigningInstallmentAmount(1000);
        customerRegistryCache = { customers: null, schemes: null };
        await fetchData(true);
        await refreshSelectedCustomer();
      } else {
        setToastMessage(data?.error || "Unable to assign scheme.");
        setShowToast(true);
      }
    } catch (error) {
      console.error("Assign scheme error:", error);
      setToastMessage("Unable to assign scheme. Check connection and retry.");
      setShowToast(true);
    } finally {
      setIsCreating(false);
    }
  };

  const filteredCustomers = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    return customers.filter((c) =>
      String(c.name || "").toLowerCase().includes(q) ||
      String(c.username || "").toLowerCase().includes(q) ||
      String(c.phone || "").includes(q)
    );
  }, [customers, searchQuery]);

  const handleCreateCustomer = async () => {
    if (!form.name || !form.username || !form.password || !form.phone || !selectedSchemeId) {
      setToastMessage("All fields required");
      setShowToast(true);
      return;
    }

    setIsCreating(true);
    try {
      const res = await fetch(
        "https://suvarnagold-16e5.vercel.app/api/customers/create",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ ...form, schemeIds: [selectedSchemeId] }),
        }
      );

      const data = await res.json();

      if (res.ok) {
        setToastMessage("Authorized & Registered 🎉");
        setShowToast(true);
        setForm({ name: "", username: "", password: "", phone: "" });
        setSelectedSchemeId(null);
        setShowForm(false);
        customerRegistryCache = { customers: null, schemes: null };
        await fetchData(true);
      } else {
        setToastMessage(data?.error || "Unable to create customer.");
        setShowToast(true);
      }
    } finally {
      setIsCreating(false);
    }
  };

  // The pasted source referenced this handler but did not include its API route.
  const handleSaveNewPassword = async () => {
    if (!newPassword.trim()) {
      setToastMessage("Enter a new password.");
      setShowToast(true);
      return;
    }

    setToastMessage("Password reset API is not configured in this file.");
    setShowToast(true);
  };

  if (isAuthChecking) {
    return (
      <div className="min-h-screen grid place-items-center bg-[#fdfdfc]">
        <Loader2 className="w-7 h-7 animate-spin text-gold" />
      </div>
    );
  }

  if (!isAuthenticated) return null;

  return (
    <SidebarProvider>
      <div className="min-h-screen flex w-full bg-[#fdfdfc] dark:bg-[#0a0a0a] overflow-hidden">
        <DashboardSidebar />
        <main className="flex-1 flex flex-col h-screen w-full overflow-hidden">
          <header className="bg-transparent px-8 py-6 flex justify-between items-center shrink-0 w-full z-10">
            <div>
              <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-gold/60">Superadmin Control</span>
              <h1 className="text-3xl font-serif font-bold tracking-tight text-slate-900">Member Directory</h1>
            </div>

            <div className="flex gap-2">
              <div className="relative w-48 hidden lg:block mr-2">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
                <Input
                  placeholder="Search..."
                  className="h-10 pl-9 rounded-full bg-slate-100/50 border-none text-xs"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>

              <Button
                onClick={() => {
                  customerRegistryCache = { customers: null, schemes: null };
                  fetchData(true);
                }}
                variant="outline"
                size="icon"
                className="rounded-full h-10 w-10 border-gold/10 text-gold"
              >
                <RefreshCcw size={16} className={isInitialLoading ? "animate-spin" : ""} />
              </Button>

              <Button
                onClick={() => setShowForm(!showForm)}
                variant={showForm ? "outline" : "gold"}
                className="rounded-full font-bold uppercase text-[10px] h-10 px-6 gap-2"
              >
                {showForm ? <X size={14} /> : <Plus size={14} />}
                {showForm ? "Close" : "Register User"}
              </Button>
            </div>
          </header>

          <div className="flex-1 flex overflow-hidden w-full px-6 pb-6 gap-6">
            <aside className={`h-full transition-all duration-500 shrink-0 z-20 ${showForm ? "w-[380px] opacity-100" : "w-0 opacity-0 overflow-hidden"}`}>
              <div className="h-[calc(100vh-140px)] bg-white border border-gold/10 rounded-[2.5rem] shadow-2xl flex flex-col p-8 border-b-4 border-b-gold/20">
                <div className="flex items-center gap-3 mb-8">
                  <UserCircle className="w-6 h-6 text-gold" />
                  <h2 className="text-xl font-serif font-bold">Member Entry</h2>
                </div>

                <div className="space-y-4 flex-1">
                  <Input placeholder="Full Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="h-11 rounded-xl bg-slate-50/50" />
                  <div className="grid grid-cols-2 gap-3">
                    <Input placeholder="Username" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} className="h-11 rounded-xl bg-slate-50/50" />
                    <Input type="password" placeholder="Password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} className="h-11 rounded-xl bg-slate-50/50" />
                  </div>
                  <Input placeholder="Phone Number" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className="h-11 rounded-xl bg-slate-50/50" />

                  <div className="space-y-2">
                    <label className="text-[10px] uppercase font-bold text-gold ml-1">Initial Scheme</label>
                    <Popover open={openDropdown} onOpenChange={setOpenDropdown}>
                      <PopoverTrigger asChild>
                        <Button variant="outline" className="w-full justify-between rounded-xl border-gold/10 h-11 text-muted-foreground font-medium">
                          {selectedSchemeId ? schemes.find((s) => s.id === selectedSchemeId)?.name : "Choose Portfolio"}
                          <ChevronsUpDown className="ml-2 h-4 w-4 text-gold" />
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent className="w-[315px] p-0 rounded-2xl z-[100]">
                        <Command>
                          <CommandInput placeholder="Search..." />
                          <CommandList>
                            <CommandGroup>
                              {schemes.map((scheme) => (
                                <CommandItem
                                  key={scheme.id}
                                  onSelect={() => {
                                    setSelectedSchemeId(scheme.id);
                                    setOpenDropdown(false);
                                  }}
                                  className="p-3 cursor-pointer"
                                >
                                  <div className="flex flex-col">
                                    <span>{scheme.name}</span>
                                    <span className="text-[9px] text-muted-foreground">{getSchemeTypeLabel(scheme)}</span>
                                  </div>
                                  {selectedSchemeId === scheme.id && <Check className="ml-auto h-4 w-4" />}
                                </CommandItem>
                              ))}
                            </CommandGroup>
                          </CommandList>
                        </Command>
                      </PopoverContent>
                    </Popover>
                  </div>
                </div>

                <Button variant="gold" className="w-full h-14 rounded-2xl font-bold mt-6 shadow-lg" onClick={handleCreateCustomer} disabled={isCreating}>
                  {isCreating ? <Loader2 className="animate-spin mr-2" /> : "Authorize Registration"}
                </Button>
              </div>
            </aside>

            <section className="flex-1 bg-white border border-gold/10 rounded-[2.5rem] overflow-hidden flex flex-col">
              <div className="flex-1 overflow-y-auto p-8 custom-scrollbar">
                <div className={`grid gap-6 ${showForm ? "grid-cols-1 xl:grid-cols-2" : "grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"}`}>
                  {isInitialLoading
                    ? Array.from({ length: 8 }).map((_, i) => <CustomerSkeleton key={i} />)
                    : filteredCustomers.map((customer) => (
                        <div key={customer.id} onClick={() => setSelectedCustomer(customer)} className="group cursor-pointer">
                          <LuxuryCard className="p-6 rounded-[22px] bg-white border-gold/5 border hover:shadow-xl transition-all">
                            <div className="flex items-center gap-4 mb-5">
                              <div className="h-12 w-12 rounded-full bg-gold/10 flex items-center justify-center text-gold font-serif text-xl font-bold">{customer.name?.charAt(0)}</div>
                              <div className="overflow-hidden">
                                <h3 className="font-serif font-bold text-lg truncate group-hover:text-gold transition-colors">{customer.name}</h3>
                                <p className="text-[10px] text-muted-foreground uppercase font-bold tracking-widest">@{customer.username}</p>
                              </div>
                            </div>

                            <div className="flex flex-wrap gap-1.5 mt-auto">
                              {customer.schemes?.map((cs: any) => {
                                const missed = getMissedInstallments(cs).length;
                                return (
                                  <Badge
                                    key={cs.id}
                                    className={missed > 0
                                      ? "bg-orange-50 text-orange-700 text-[8px] font-bold border border-orange-200 uppercase tracking-tighter"
                                      : "bg-gold/5 text-gold text-[8px] font-bold border-none uppercase tracking-tighter"}
                                  >
                                    {cs.scheme.name}{missed > 0 ? ` • ${missed} missed` : ""}
                                  </Badge>
                                );
                              })}
                            </div>

                            <div className="mt-4 pt-4 border-t flex justify-between items-center text-muted-foreground">
                              <span className="text-[10px] font-bold"><Phone size={10} className="inline mr-1" /> {customer.phone}</span>
                              <ChevronRight size={14} className="text-gold" />
                            </div>
                          </LuxuryCard>
                        </div>
                      ))}
                </div>
              </div>
            </section>
          </div>
        </main>
      </div>

      <Dialog
        open={!!selectedCustomer}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedCustomer(null);
            setIsAssigning(false);
            setIsUpdatingPassword(false);
          }
        }}
      >
        <DialogContent className="max-w-4xl rounded-[2.5rem] border-gold/20 p-0 overflow-hidden shadow-2xl bg-white/95 backdrop-blur-xl">
          <DialogHeader className="p-8 bg-slate-50/50 border-b">
            <div className="flex justify-between items-center w-full pr-8">
              <div className="flex items-center gap-5">
                <div className="h-16 w-16 rounded-full bg-gold/10 flex items-center justify-center text-gold font-serif text-3xl font-bold">{selectedCustomer?.name?.charAt(0)}</div>
                <div className="text-left">
                  <DialogTitle className="text-3xl font-serif font-bold text-slate-900">{selectedCustomer?.name}</DialogTitle>
                  <div className="flex items-center gap-2 mt-1 font-bold">
                    <Badge className="bg-gold/5 text-gold text-[10px]">@{selectedCustomer?.username}</Badge>
                    <Button variant="ghost" onClick={() => generateCustomerReport(selectedCustomer)} className="h-7 text-[9px] bg-blue-50 text-blue-600 rounded-full font-bold px-3 gap-1">
                      <FileText size={12} /> DOWNLOAD REPORT
                    </Button>
                  </div>
                </div>
              </div>

              <div className="flex gap-2">
                <Button onClick={() => setIsAssigning(!isAssigning)} variant="outline" className="rounded-full border-gold/20 text-gold text-[10px] h-9 gap-2 font-bold uppercase">
                  {isAssigning ? <X size={14} /> : <UserPlus size={14} />} {isAssigning ? "Cancel" : "Assign Scheme"}
                </Button>
                <Button onClick={() => setIsUpdatingPassword(!isUpdatingPassword)} variant="outline" className="rounded-full border-gold/20 text-gold text-[10px] h-9 gap-2 font-bold uppercase">Reset PWD</Button>
              </div>
            </div>
          </DialogHeader>

          {isAssigning && (
            <div className="bg-emerald-50/50 border-b border-emerald-100 p-8 flex flex-wrap gap-4 items-end">
              <div className="flex-1 space-y-2">
                <label className="text-[10px] font-bold uppercase text-emerald-700 ml-1">New Portfolio Assignment</label>
                <select
                  value={assigningSchemeId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setAssigningSchemeId(id);
                    const chosen = schemes.find((s) => s.id === id);
                    setAssigningInstallmentAmount(
                      getDefaultAssignmentAmount(chosen)
                    );
                  }}
                  className="w-full h-11 rounded-xl bg-white border border-emerald-200 px-3 text-sm font-medium"
                >
                  <option value="">Select Scheme to Link</option>
                  {schemes.map((s) => (
                    <option key={s.id} value={s.id}>{s.name} — {getSchemeTypeLabel(s)}</option>
                  ))}
                </select>
              </div>
              <div className="w-full md:w-48 space-y-2">
                <label
                  htmlFor="assignment-installment-amount"
                  className="text-[10px] font-bold uppercase text-emerald-700 ml-1"
                >
                  Monthly Installment
                </label>
                <select
                  id="assignment-installment-amount"
                  value={assigningInstallmentAmount}
                  onChange={(e) =>
                    setAssigningInstallmentAmount(Number(e.target.value))
                  }
                  className="w-full h-11 rounded-xl bg-white border border-emerald-200 px-3 text-sm font-medium"
                  aria-label="Choose monthly installment amount for this scheme"
                >
                  {ASSIGNMENT_AMOUNT_OPTIONS.map((amount) => (
                    <option key={amount} value={amount}>
                      ₹{amount.toLocaleString("en-IN")}
                    </option>
                  ))}
                </select>
              </div>
              <Button onClick={handleAssignNewScheme} disabled={isCreating || !assigningSchemeId || assigningInstallmentAmount <= 0} className="h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold px-8 uppercase text-[10px] tracking-widest">
                {isCreating ? <Loader2 className="animate-spin" /> : "Confirm Link"}
              </Button>
            </div>
          )}

          {isUpdatingPassword && (
            <div className="bg-gold/[0.03] p-8 border-b flex gap-4">
              <Input type="password" placeholder="New Password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} className="h-11 rounded-xl" />
              <Button variant="gold" onClick={handleSaveNewPassword} disabled={isSavingPassword} className="h-11 px-8 font-bold text-[10px] uppercase">UPDATE</Button>
            </div>
          )}

          <div className="p-8 max-h-[50vh] overflow-y-auto custom-scrollbar">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {selectedCustomer?.schemes?.map((cs: any) => {
                const rateType = normalizeRateType(cs.scheme);
                const missed = getMissedInstallments(cs);
                const currentInstallment =
                  getCurrentMonthInstallment(
                    cs
                  );
                const SchemeIcon = getSchemeIcon(cs.scheme);

                return (
                  <div key={cs.id} className="border border-gold/10 rounded-3xl p-6 bg-[#fafaf9] flex flex-col justify-between hover:bg-white transition-all shadow-sm">
                    <div>
                      <div className="flex justify-between items-start gap-3 mb-4">
                        <div>
                          <h5 className="font-serif font-bold text-lg">{cs.scheme.name}</h5>
                          <div className="flex items-center gap-1.5 mt-1 text-[9px] font-bold text-muted-foreground">
                            <SchemeIcon size={12} /> {getSchemeTypeLabel(cs.scheme)}
                          </div>
                        </div>
                        <Badge className={cs.isCompleted ? "bg-emerald-500 rounded-full" : missed.length > 0 ? "bg-orange-500 rounded-full" : "bg-gold rounded-full"}>
                          {cs.isCompleted ? "DONE" : missed.length > 0 ? "MISSED" : "ACTIVE"}
                        </Badge>
                      </div>

                      <div className="grid grid-cols-2 gap-4 mb-4">
                        <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100 shadow-sm">
                          <p className="text-[8px] font-bold text-muted-foreground uppercase mb-1">Installments</p>
                          <p className="text-sm font-bold">{cs.installmentsPaid} <span className="text-muted-foreground font-medium">/ {cs.scheme.durationMonths} Mo.</span></p>
                        </div>

                        <div className="bg-slate-50 p-3 rounded-2xl border border-slate-100 shadow-sm">
                          <p className="text-[8px] font-bold text-muted-foreground uppercase mb-1">{rateType === "CASH" ? "Installment" : "Weight Saved"}</p>
                          {rateType === "CASH" ? (
                            <p className="text-sm font-bold text-emerald-600">₹{Number(cs.installmentAmount || 0).toLocaleString()}</p>
                          ) : (
                            <p className="text-sm font-bold text-amber-600 flex items-center gap-1"><Scale size={12} /> {Number(cs.accumulatedGrams || 0).toFixed(3)}g</p>
                          )}
                        </div>
                      </div>

                      {rateType !== "CASH" && (
                        <div className="mb-4 rounded-2xl bg-slate-50 border border-slate-100 p-3">
                          <p className="text-[8px] font-bold text-muted-foreground uppercase mb-1">Customer Installment</p>
                          <p className="text-sm font-bold text-emerald-600">₹{Number(cs.installmentAmount || 0).toLocaleString()}</p>
                        </div>
                      )}

                      {missed.length > 0 && (
                        <div className="mb-4 rounded-2xl border border-orange-200 bg-orange-50 p-3">
                          <div className="flex items-start gap-2">
                            <AlertTriangle className="w-4 h-4 text-orange-600 mt-0.5 shrink-0" />
                            <div>
                              <p className="text-[8px] font-black uppercase text-orange-600">Missed Installments</p>
                              <p className="mt-1 text-sm font-bold text-orange-700">{missed.length} pending</p>
                              <p className="mt-1 text-[10px] leading-4 text-orange-700/80">Oldest missed month must be cleared first.</p>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="pt-4 border-t border-gold/10 flex justify-between items-center mt-4 gap-3">
                      <div>
                        <p className="text-[9px] font-black text-muted-foreground uppercase tracking-widest">Balance Rem.</p>
                        <p className="font-bold text-gold text-lg">₹{Number(cs.remainingAmount || 0).toLocaleString()}</p>
                      </div>

                      {!cs.isCompleted && (
                        <div className="flex flex-wrap justify-end gap-2">
                          {(currentInstallment || isUninitializedZeroPaymentScheme(cs)) && (
                            <Button
                              size="sm"
                              onClick={() =>
                                startFirstOfflinePayment(cs)
                              }
                              disabled={
                                isProcessingPayment ===
                                cs.id
                              }
                              className="rounded-full h-11 px-5 bg-slate-900 text-white hover:bg-black font-bold text-[10px] gap-2 shadow-lg tracking-widest uppercase"
                            >
                              {isProcessingPayment ===
                              cs.id ? (
                                <Loader2 className="animate-spin w-4 h-4" />
                              ) : (
                                <CreditCard size={14} />
                              )}
                              Pay Offline
                            </Button>
                          )}

                          {missed.length > 0 && (
                            <Button
                              size="sm"
                              onClick={() =>
                                openOfflinePaymentDialog(
                                  cs,
                                  "MISSED"
                                )
                              }
                              disabled={
                                isProcessingPayment ===
                                cs.id
                              }
                              className="rounded-full h-11 px-5 bg-orange-600 text-white hover:bg-orange-700 font-bold text-[10px] gap-2 shadow-lg tracking-widest uppercase"
                            >
                              {isProcessingPayment ===
                              cs.id ? (
                                <Loader2 className="animate-spin w-4 h-4" />
                              ) : (
                                <AlertTriangle size={14} />
                              )}
                              Clear Missed
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="p-6 bg-slate-50 flex justify-end">
            <Button variant="outline" onClick={() => setSelectedCustomer(null)} className="rounded-full px-10 font-black text-[10px] border-gold/20 text-gold h-11 tracking-widest uppercase">DISMISS PROFILE</Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Existing zero-payment enrollments have no installment schedule.
          Fix them once by selecting the amount; no payment is marked as paid. */}
      <Dialog
        open={!!legacySchemeToInitialize}
        onOpenChange={(open) => {
          if (!open && !isInitializingLegacyScheme) {
            setLegacySchemeToInitialize(null);
          }
        }}
      >
        <DialogContent className="max-w-md rounded-[2rem] border-gold/20 bg-white">
          <DialogHeader>
            <DialogTitle className="font-serif text-2xl">
              Set First Installment
            </DialogTitle>
          </DialogHeader>

          {legacySchemeToInitialize && (
            <div className="space-y-5">
              <div className="rounded-xl bg-slate-50 p-4 border border-slate-200">
                <p className="font-bold">{legacySchemeToInitialize.scheme?.name}</p>
                <p className="text-xs text-muted-foreground mt-1">
                  This existing enrollment has no payment schedule yet.
                  Choose the fixed monthly amount before recording its first payment.
                  No payment will be marked paid until you record it.
                </p>
              </div>

              <div className="space-y-2">
                <label
                  htmlFor="legacy-installment-amount"
                  className="text-xs font-semibold"
                >
                  Monthly installment amount
                </label>
                <select
                  id="legacy-installment-amount"
                  className="h-11 w-full rounded-xl border border-gold/20 px-3 bg-white"
                  value={legacyInstallmentAmount}
                  onChange={(e) => setLegacyInstallmentAmount(Number(e.target.value))}
                  disabled={isInitializingLegacyScheme}
                >
                  {ASSIGNMENT_AMOUNT_OPTIONS.map((amount) => (
                    <option key={amount} value={amount}>
                      ₹{amount.toLocaleString("en-IN")}
                    </option>
                  ))}
                </select>
              </div>

              <p className="text-sm text-muted-foreground">
                Full scheme amount: ₹{(
                  legacyInstallmentAmount *
                  Number(legacySchemeToInitialize.scheme?.durationMonths || 11)
                ).toLocaleString("en-IN")}
              </p>

              <Button
                className="w-full h-12 rounded-xl bg-slate-900 text-white hover:bg-black"
                disabled={isInitializingLegacyScheme}
                onClick={initializeLegacyEnrollment}
              >
                {isInitializingLegacyScheme ? (
                  <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Preparing...</>
                ) : (
                  "Continue to Pay Offline"
                )}
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={
          isOfflinePaymentDialogOpen
        }
        onOpenChange={(open) => {
          setIsOfflinePaymentDialogOpen(
            open
          );

          if (!open) {
            resetOfflinePaymentDialog();
          }
        }}
      >
        <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto rounded-[2rem] border-gold/20 bg-white">
          <DialogHeader>
            <DialogTitle className="font-serif text-2xl">
              {offlinePaymentType ===
              "CURRENT"
                ? "Record Offline Payment"
                : "Clear Missed Payment"}
            </DialogTitle>
          </DialogHeader>

          {offlinePaymentScheme && (
            <div className="space-y-5">
              <div className="rounded-2xl border border-gold/10 bg-slate-50 p-4">
                <p className="text-xs text-muted-foreground">
                  Scheme
                </p>

                <p className="mt-1 font-bold">
                  {
                    offlinePaymentScheme
                      .scheme?.name
                  }
                </p>

                <p className="mt-1 text-[10px] font-semibold text-gold">
                  {getSchemeTypeLabel(
                    offlinePaymentScheme
                      .scheme
                  )}
                </p>
              </div>

              {offlinePaymentType ===
              "CURRENT" ? (
                (() => {
                  const current =
                    getCurrentMonthInstallment(
                      offlinePaymentScheme
                    );

                  return current ? (
                    <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4">
                      <p className="text-[10px] font-black uppercase tracking-wider text-emerald-700">
                        Current Installment
                      </p>

                      <div className="mt-3 flex items-center justify-between">
                        <div>
                          <p className="text-sm font-bold">
                            Installment #
                            {
                              current.installmentNumber
                            }
                          </p>

                          <p className="text-[10px] text-muted-foreground">
                            Last date{" "}
                            {new Date(
                              current.dueDate
                            ).toLocaleDateString(
                              "en-IN"
                            )}
                          </p>
                        </div>

                        <p className="text-lg font-bold text-emerald-700">
                          ₹
                          {Number(
                            current.amount
                          ).toLocaleString(
                            "en-IN"
                          )}
                        </p>
                      </div>
                    </div>
                  ) : null;
                })()
              ) : (
                <>
                  <div>
                    <p className="mb-3 text-[10px] font-black uppercase tracking-wider text-muted-foreground">
                      Missed installments
                    </p>

                    <div className="space-y-2">
                      {getMissedInstallments(
                        offlinePaymentScheme
                      ).map(
                        (
                          installment: any,
                          index: number
                        ) => {
                          const selected =
                            index <
                            missedInstallmentsToClear;

                          return (
                            <div
                              key={
                                installment.id
                              }
                              className={`flex items-center justify-between rounded-xl border p-3 ${
                                selected
                                  ? "border-orange-300 bg-orange-50"
                                  : "border-slate-100 bg-white"
                              }`}
                            >
                              <div>
                                <p className="text-sm font-bold">
                                  Installment #
                                  {
                                    installment.installmentNumber
                                  }
                                </p>

                                <p className="text-[10px] text-muted-foreground">
                                  Due{" "}
                                  {new Date(
                                    installment.dueDate
                                  ).toLocaleDateString(
                                    "en-IN"
                                  )}
                                </p>
                              </div>

                              <p className="font-bold">
                                ₹
                                {Number(
                                  installment.amount
                                ).toLocaleString(
                                  "en-IN"
                                )}
                              </p>
                            </div>
                          );
                        }
                      )}
                    </div>
                  </div>

                  {getMissedInstallments(
                    offlinePaymentScheme
                  ).length >
                    1 && (
                    <div>
                      <label className="mb-2 block text-[10px] font-black uppercase text-muted-foreground">
                        Number to clear
                      </label>

                      <select
                        value={
                          missedInstallmentsToClear
                        }
                        onChange={(e) =>
                          handleMissedCountChange(
                            Number(
                              e.target
                                .value
                            )
                          )
                        }
                        className="h-11 w-full rounded-xl border border-gold/10 bg-white px-3"
                      >
                        {getMissedInstallments(
                          offlinePaymentScheme
                        ).map(
                          (
                            _: any,
                            index: number
                          ) => (
                            <option
                              key={
                                index + 1
                              }
                              value={
                                index + 1
                              }
                            >
                              Clear first{" "}
                              {index + 1}{" "}
                              missed{" "}
                              {index === 0
                                ? "installment"
                                : "installments"}
                            </option>
                          )
                        )}
                      </select>
                    </div>
                  )}
                </>
              )}

              {(() => {
                const amountDue =
                  getOfflinePaymentTotal(
                    offlinePaymentScheme,
                    offlinePaymentType,
                    missedInstallmentsToClear
                  );

                const received =
                  paymentSplits
                    .filter(
                      (split) =>
                        split.selected
                    )
                    .reduce(
                      (
                        sum,
                        split
                      ) =>
                        sum +
                        Number(
                          split.amount ||
                            0
                        ),
                      0
                    );

                const remaining =
                  Math.max(
                    0,
                    amountDue -
                      received
                  );

                const excess =
                  Math.max(
                    0,
                    received -
                      amountDue
                  );

                const exact =
                  Math.abs(
                    received -
                      amountDue
                  ) <=
                  0.009;

                return (
                  <>
                    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <div className="flex justify-between text-sm">
                        <span className="font-semibold text-muted-foreground">
                          Amount Due
                        </span>

                        <span className="font-bold text-slate-900">
                          ₹
                          {Number(
                            amountDue
                          ).toLocaleString(
                            "en-IN"
                          )}
                        </span>
                      </div>

                      <div className="mt-2 flex justify-between text-sm">
                        <span className="font-semibold text-muted-foreground">
                          Entered
                        </span>

                        <span className="font-bold text-slate-900">
                          ₹
                          {Number(
                            received
                          ).toLocaleString(
                            "en-IN"
                          )}
                        </span>
                      </div>

                      <div className="mt-2 flex justify-between text-sm">
                        <span
                          className={`font-semibold ${
                            exact
                              ? "text-emerald-600"
                              : "text-orange-600"
                          }`}
                        >
                          {excess > 0
                            ? "Excess"
                            : "Remaining"}
                        </span>

                        <span
                          className={`font-bold ${
                            exact
                              ? "text-emerald-600"
                              : "text-orange-600"
                          }`}
                        >
                          ₹
                          {Number(
                            excess > 0
                              ? excess
                              : remaining
                          ).toLocaleString(
                            "en-IN"
                          )}
                        </span>
                      </div>
                    </div>

                    <div>
                      <p className="mb-3 text-[10px] font-black uppercase tracking-wider text-muted-foreground">
                        Payment Methods
                      </p>

                      <div className="space-y-3">
                        {paymentSplits.map(
                          (split) => (
                            <div
                              key={
                                split.method
                              }
                              className={`rounded-2xl border p-4 transition-all ${
                                split.selected
                                  ? "border-gold/30 bg-gold/[0.03]"
                                  : "border-slate-100 bg-white"
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  handlePaymentMethodToggle(
                                    split.method
                                  )
                                }
                                className="flex w-full items-center justify-between text-left"
                              >
                                <span className="font-bold text-sm">
                                  {
                                    split.label
                                  }
                                </span>

                                <span
                                  className={`h-5 w-5 rounded-md border flex items-center justify-center ${
                                    split.selected
                                      ? "border-gold bg-gold text-white"
                                      : "border-slate-300"
                                  }`}
                                >
                                  {split.selected && (
                                    <Check
                                      size={
                                        13
                                      }
                                    />
                                  )}
                                </span>
                              </button>

                              {split.selected && (
                                <div className="mt-3 space-y-2">
                                  <Input
                                    type="number"
                                    min="0"
                                    step="0.01"
                                    placeholder="Amount"
                                    value={
                                      split.amount
                                    }
                                    onChange={(
                                      e
                                    ) =>
                                      updatePaymentSplit(
                                        split.method,
                                        {
                                          amount:
                                            e
                                              .target
                                              .value,
                                        }
                                      )
                                    }
                                    className="h-11 rounded-xl"
                                  />

                                  {split.method !==
                                    "CASH" && (
                                    <Input
                                      placeholder={`${split.label} reference (optional)`}
                                      value={
                                        split.reference
                                      }
                                      onChange={(
                                        e
                                      ) =>
                                        updatePaymentSplit(
                                          split.method,
                                          {
                                            reference:
                                              e
                                                .target
                                                .value,
                                          }
                                        )
                                      }
                                      className="h-10 rounded-xl"
                                    />
                                  )}
                                </div>
                              )}
                            </div>
                          )
                        )}
                      </div>
                    </div>

                    <div>
                      <label className="mb-2 block text-[10px] font-black uppercase text-muted-foreground">
                        Note (optional)
                      </label>

                      <Input
                        placeholder="Store payment note"
                        value={
                          offlinePaymentNote
                        }
                        onChange={(e) =>
                          setOfflinePaymentNote(
                            e.target.value
                          )
                        }
                        className="h-11 rounded-xl"
                      />
                    </div>

                    <div className="rounded-xl border border-amber-200 bg-amber-50 p-3">
                      <p className="text-xs leading-5 text-amber-800">
                        {offlinePaymentType ===
                        "MISSED"
                          ? "Missed installments are cleared from the oldest month first. "
                          : "This records the current month installment at the store. "}
                        Gold and silver schemes use today&apos;s live rate. The calculated weight is added to the customer&apos;s scheme wallet and payment history automatically.
                      </p>
                    </div>

                    <Button
                      className="h-12 w-full rounded-xl bg-slate-900 font-bold text-white hover:bg-black disabled:opacity-50"
                      disabled={
                        isProcessingPayment ===
                          offlinePaymentScheme.id ||
                        !exact ||
                        amountDue <= 0
                      }
                      onClick={
                        handleManualPayment
                      }
                    >
                      {isProcessingPayment ===
                      offlinePaymentScheme.id ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          Processing...
                        </>
                      ) : offlinePaymentType ===
                        "CURRENT" ? (
                        `Record Payment ₹${Number(
                          amountDue
                        ).toLocaleString(
                          "en-IN"
                        )}`
                      ) : (
                        `Clear ${missedInstallmentsToClear} Missed ${
                          missedInstallmentsToClear ===
                          1
                            ? "Installment"
                            : "Installments"
                        }`
                      )}
                    </Button>
                  </>
                );
              })()}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <SuccessToast message={toastMessage} isVisible={showToast} onClose={() => setShowToast(false)} />
    </SidebarProvider>
  );
};

export default SuperadminCustomerManagement;
