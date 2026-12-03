/**
 * Statutory + bank details of an employee (PAN, UAN, PF account, ESI, PRAN, tax regime, bank).
 *
 * Source (per the OMS spec, 03/12/2026): OMS `employees` collection, read-only, matched on `id`,
 * isRemoved:true skipped. Priority: the value HR typed in the FMS salary structure (Section D) first;
 * if that is empty, the OMS value. An empty OMS field never overwrites an FMS value.
 * Bank name / account number / IFSC exist only in OMS.
 *
 * These numbers are used for payroll and the salary slip only — never put them in a list API or export.
 */
import { connectDB } from "./db";
import { OmsEmployee } from "@/models/oms-readonly";

/** OMS field names, in the order OMS documents them (first non-empty wins). */
export const OMS_STATUTORY_FIELDS = {
  pan: ["panNumber"],
  uan: ["uanNumber"],
  pfAccountNo: ["pfAccountNumber"],
  esiNumber: ["esiNumber"],
  pran: ["pranNumber"],
  taxRegime: ["taxRegime"],
  bankName: ["bankName", "bank_name"],
  bankAccount: ["bank_account_number", "accountNumber", "bankAccountNumber"],
  ifsc: ["ifsc_code", "ifscCode"],
} as const;
type Key = keyof typeof OMS_STATUTORY_FIELDS;
export type OmsStatutory = Record<Key, string>;

export interface Statutory {
  pan: string; uan: string; pfAccountNo: string; esiNumber: string; pran: string; taxRegime: string;
  bankName: string; bankAccount: string; ifsc: string;
  /** where each value came from */
  source: Partial<Record<Key, "FMS" | "OMS">>;
}

const firstOf = (e: Record<string, unknown>, keys: readonly string[]) => {
  for (const k of keys) { const v = e[k]; if (v !== undefined && v !== null && String(v).trim()) return String(v).trim(); }
  return "";
};

/** One query for many employees. Missing employees / fields → "". */
export async function readOmsStatutory(employeeIds: string[]): Promise<Map<string, OmsStatutory>> {
  const out = new Map<string, OmsStatutory>();
  if (!employeeIds.length) return out;
  await connectDB();
  const fields = Object.values(OMS_STATUTORY_FIELDS).flat().join(" ");
  const rows = await OmsEmployee.find({ id: { $in: employeeIds }, isRemoved: { $ne: true } }).select(`id ${fields}`).lean();
  for (const e of rows) {
    const s = {} as OmsStatutory;
    for (const k of Object.keys(OMS_STATUTORY_FIELDS) as Key[]) s[k] = firstOf(e, OMS_STATUTORY_FIELDS[k]);
    out.set(String(e.id), s);
  }
  return out;
}

/** FMS salary structure value first, then OMS. */
export function resolveStatutory(fms: Partial<Record<"pan" | "uan" | "pfAccountNo" | "esiNumber" | "pran" | "taxRegime", string>> | null | undefined, oms: Partial<OmsStatutory> | null | undefined): Statutory {
  const f = fms ?? {}, o = oms ?? {};
  const source: Statutory["source"] = {};
  const pick = (k: Key, fmsVal?: string) => {
    const a = String(fmsVal ?? "").trim();
    if (a) { source[k] = "FMS"; return a; }
    const b = String(o[k] ?? "").trim();
    if (b) { source[k] = "OMS"; return b; }
    return "";
  };
  return {
    pan: pick("pan", f.pan).toUpperCase(),
    uan: pick("uan", f.uan).replace(/\s+/g, ""),
    pfAccountNo: pick("pfAccountNo", f.pfAccountNo).toUpperCase(),
    esiNumber: pick("esiNumber", f.esiNumber).replace(/\s+/g, ""),
    pran: pick("pran", f.pran).replace(/\s+/g, ""),
    // FMS's form always has a regime ("Regular" by default), so OMS is used only when FMS has none
    taxRegime: pick("taxRegime", f.taxRegime) || "Regular",
    bankName: pick("bankName"),
    bankAccount: pick("bankAccount").replace(/\s+/g, ""),
    ifsc: pick("ifsc").toUpperCase(),
    source,
  };
}

/** For screens: account number with only the last 4 digits. */
export const maskAccount = (a: string) => (a ? `${"X".repeat(Math.max(0, Math.min(8, a.length - 4)))}${a.slice(-4)}` : "");