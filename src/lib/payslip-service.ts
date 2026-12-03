import { connectDB } from "./db";
import { FmsEmailLog, FmsPayrollEntry, FmsPayrollRun, FmsPayslip, FmsSalaryStructure } from "@/models/fms";
import { renderSlipPdf, payslipEmailBody, amountInWords, slipMoney, dMonY, LOGO_DATA_URI, logoBuffer, SLIP_DESIGN, type SlipData } from "./payslip-template";
import { putObject, buildKey, getObjectBuffer } from "./s3";
import { sendFmsMail, isValidRecipient } from "./fms-mail";
import { getEmployeePayslipDetails } from "./oms-read";
import { readOmsStatutory, resolveStatutory, type Statutory } from "./statutory";
import { audit } from "./audit";
import { monthLabel } from "./dates";
import { HttpError } from "./auth";
import type { SalaryCalc } from "./payroll-calc";
import type { PayableDaysResult } from "./payable-days";

type Actor = { employeeId: string; name: string; role: string } | null;
const PAYSLIP_READY = ["Finalized", "Disbursed"];

/**
 * Build the exact data printed on the salary slip.
 * Template: "EPF" slip when EPF applies to the employee, otherwise the "TDS" slip.
 * Statutory / bank details: FMS salary structure (Section D) first, then OMS; still empty → the slip prints "N/A".
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function buildSlipData(entry: any, month: string): Promise<SlipData> {
  const c = entry.calc as SalaryCalc;
  const a = (entry.attendance ?? {}) as Partial<PayableDaysResult>;
  const [oms, structure] = await Promise.all([
    getEmployeePayslipDetails(entry.employeeId),
    entry.structureId ? FmsSalaryStructure.findById(entry.structureId).lean() : null,
  ]);
  // Statutory + bank: the copy saved with this payroll entry (frozen once Approved / Finalized), so a later
  // OMS change never alters a finalized slip. Older entries without a copy: FMS structure first, then OMS (live).
  const st: Statutory = (entry.statutory as Statutory | undefined)
    ?? resolveStatutory((structure?.statutory ?? {}) as Record<string, string>, (await readOmsStatutory([entry.employeeId])).get(entry.employeeId));
  const emp = entry.employee ?? {};
  const money = slipMoney(c);
  const [y, m] = month.split("-");
  return {
    design: SLIP_DESIGN,
    template: money.template,
    month,
    monthTitle: `${FULL_MONTH[Number(m) - 1]} ${y}`,
    employee: {
      name: oms?.name || emp.name || "",
      id: entry.employeeId,
      designation: oms?.designation || emp.designation || "",
      department: oms?.department || emp.dept || "",
      location: oms?.location || emp.location || "",
      joiningDate: dMonY(oms?.joiningDate),
      // "" → printed as N/A
      pan: st.pan,
      uan: st.uan,
      bankAccount: st.bankAccount,
      pfAccountNo: st.pfAccountNo,
      esiNumber: st.esiNumber,
      pran: st.pran,
      taxRegime: st.taxRegime || "Regular",
    },
    days: { payable: c.payableDays, paidLeave: a.paidLeaveDays ?? 0 },
    earnings: money.earnings,
    deductions: money.deductions,
    ...(money.tdsSlip ? { tdsSlip: money.tdsSlip } : {}),
    ...(money.netSplit ? { netSplit: money.netSplit } : {}),
    net: money.net,
    netWords: amountInWords(money.net),
    generatedAt: new Date().toISOString(),
  };
}
const FULL_MONTH = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];

export async function generatePayslipsForMonth(month: string, actor: Actor, employeeIds?: string[]) {
  await connectDB();
  const run = await FmsPayrollRun.findOne({ month }).lean();
  if (!run) throw new HttpError(404, "No payroll for this month");
  // Per employee: only employees whose payroll is Finalized / Disbursed get a payslip.
  // `calc` is encrypted in MongoDB, so "has a salary calculation" is checked here, not in the query.
  const filter: Record<string, unknown> = { runId: run._id, excluded: { $ne: true }, status: { $in: PAYSLIP_READY } };
  if (employeeIds?.length) filter.employeeId = { $in: employeeIds };
  const entries = (await FmsPayrollEntry.find(filter).lean()).filter((e) => e.calc != null);
  if (!entries.length) throw new HttpError(409, "No Finalized employee to generate a payslip for — finalize the employee's payroll first");
  const results: { employeeId: string; ok: boolean; template?: string; error?: string }[] = [];
  for (const e of entries) {
    try {
      const data = await buildSlipData(e, month);
      const buf = renderSlipPdf(data);
      const key = buildKey(`payslips/${month}`, `payslip_${e.employeeId}_${month}.pdf`, "application/pdf");
      await putObject(key, buf, "application/pdf");
      const prev = await FmsPayslip.findOne({ employeeId: e.employeeId, month }).lean();
      await FmsPayslip.updateOne(
        { employeeId: e.employeeId, month },
        { $set: { s3Key: key, entryId: e._id, runId: run._id, netPay: e.netPay, template: data.template, data, generatedBy: actor?.employeeId ?? "SYSTEM" }, $inc: { version: prev ? 1 : 0 } },
        { upsert: true },
      );
      await audit(actor, "payslip.generate", { entity: "payslip", entityId: `${e.employeeId}:${month}`, previousValue: prev?.s3Key, updatedValue: { key, template: data.template } });
      results.push({ employeeId: e.employeeId, ok: true, template: data.template });
    } catch (err) {
      results.push({ employeeId: e.employeeId, ok: false, error: (err as Error).message });
    }
  }
  return results;
}

/** Exactly what will be emailed for one payslip (used by Preview and by Send). */
/** Addresses copied (CC) on every payslip email. Empty = the email goes to the employee only. */
export const PAYSLIP_CC: string[] = [];

export async function buildPayslipEmail(employeeId: string, month: string) {
  await connectDB();
  const st = await FmsPayrollEntry.findOne({ month, employeeId }).select("status").lean();
  if (!st || !PAYSLIP_READY.includes(st.status ?? "")) throw new HttpError(409, "This employee's payroll is not finalized");
  const slip = await FmsPayslip.findOne({ employeeId, month }).lean();
  if (!slip) throw new HttpError(404, "Payslip not generated yet");
  if (!slip.data || (slip.data as { design?: number }).design !== SLIP_DESIGN) throw new HttpError(409, "This payslip was made with an older slip design — click Generate again to use the new EPF / TDS salary slip");
  const entry = await FmsPayrollEntry.findOne({ month, employeeId }).select("employee").lean();
  const data = slip.data as SlipData;
  const to = String((entry?.employee as { email?: string } | undefined)?.email ?? "");
  const log = await FmsEmailLog.findOne({ key: `payslip:${employeeId}:${month}` }).select("status sentAt").lean();
  return {
    slip,
    data,
    employeeName: data.employee.name,
    to,
    validRecipient: isValidRecipient(to),
    /** copies (CC) of the payslip email — none */
    cc: PAYSLIP_CC.filter((x) => x !== to.trim().toLowerCase()),
    subject: `Salary Slip — ${data.monthTitle} — ${data.employee.name}`,
    /** preview (logo inline as data URI) */
    html: payslipEmailBody(data, LOGO_DATA_URI),
    /** email (logo as CID attachment, which Gmail / Outlook display) */
    mailHtml: payslipEmailBody(data, "cid:goglogo"),
    attachmentName: `Salary_Slip_${employeeId}_${month}.pdf`,
    alreadySent: log?.status === "Sent",
    sentAt: log?.sentAt ?? null,
  };
}

/**
 * Send one payslip email — ONLY when a user clicks Send (no automatic sending). Duplicate-safe: one fms_email_logs doc per payslip:<emp>:<month>;
 * a Sent log is never re-sent unless `resend` is explicitly requested (manual, audited).
 */
/** After this long a payslip email stuck in "Sending" (server restart / crash mid-send) may be sent again. */
const SENDING_STALE_MS = 5 * 60 * 1000;

export async function sendPayslipEmail(
  employeeId: string,
  month: string,
  opts: { trigger: "MANUAL" | "SCHEDULED"; actor: Actor; resend?: boolean },
): Promise<{ status: string; error?: string }> {
  const mail = await buildPayslipEmail(employeeId, month);
  const { slip, to, subject, cc } = mail;
  const key = `payslip:${employeeId}:${month}`;

  // Atomic claim: only one sender can move the log into "Sending".
  await FmsEmailLog.updateOne(
    { key },
    { $setOnInsert: { key, kind: "PAYSLIP", employeeId, month, to, subject, status: "Queued", trigger: opts.trigger, createdAt: new Date(), updatedAt: new Date() } },
    // timestamps off: this no-op must not refresh updatedAt, or a stuck "Sending" would never look stale
    { upsert: true, timestamps: false },
  );
  // A "Sending" claim older than SENDING_STALE_MS was left behind by a crash / restart mid-send → it can be claimed again.
  const stale = { status: "Sending", updatedAt: { $lt: new Date(Date.now() - SENDING_STALE_MS) } };
  const claimFilter: Record<string, unknown> = {
    key,
    $or: [{ status: { $in: opts.resend ? ["Queued", "Failed", "Sent"] : ["Queued", "Failed"] } }, stale],
  };
  const claimed = await FmsEmailLog.findOneAndUpdate(claimFilter, { $set: { status: "Sending", to, trigger: opts.trigger } }, { new: true });
  if (!claimed) {
    const cur = await FmsEmailLog.findOne({ key }).lean();
    if (cur?.status === "Sent") return { status: "AlreadySent" };
    return { status: "InProgress", error: "This payslip email is already being sent — wait a few minutes, refresh, and try again if it did not arrive" };
  }

  const attempt = { at: new Date(), ok: false, error: "", messageId: "", by: opts.actor?.employeeId ?? "SCHEDULER" };
  try {
    if (!isValidRecipient(to)) throw new Error("Employee has no valid registered email in OMS");
    const pdf = await getObjectBuffer(slip.s3Key);
    const { messageId } = await sendFmsMail({
      to,
      cc,
      subject,
      html: mail.mailHtml,
      attachments: [
        { filename: mail.attachmentName, content: pdf, contentType: "application/pdf" },
        { filename: "geeks-of-gurukul.jpg", content: logoBuffer(), contentType: "image/jpeg", cid: "goglogo" },
      ],
    });
    attempt.ok = true;
    attempt.messageId = messageId;
    // Keep an exact copy reference of the PDF that was mailed (S3 objects are never overwritten),
    // so the month-wise "Sent Payslips" archive always opens what the employee received.
    await FmsEmailLog.updateOne(
      { key },
      {
        $set: {
          status: "Sent", sentAt: new Date(), lastError: "", to, subject,
          employeeName: mail.employeeName, netPay: slip.netPay, sentS3Key: slip.s3Key, sentVersion: slip.version ?? 1,
          sentBy: opts.actor?.employeeId ?? "SYSTEM", sentByName: opts.actor?.name ?? "System",
        },
        $push: { attempts: attempt, sentHistory: { at: new Date(), s3Key: slip.s3Key, version: slip.version ?? 1, to, by: opts.actor?.employeeId ?? "SYSTEM" } },
      },
    );
    await audit(opts.actor, opts.resend ? "payslip.email_resend" : "payslip.email", { entity: "payslip", entityId: `${employeeId}:${month}`, updatedValue: { to, cc, trigger: opts.trigger, template: mail.data.template } });
    return { status: "Sent" };
  } catch (err) {
    attempt.error = (err as Error).message;
    await FmsEmailLog.updateOne({ key }, { $set: { status: "Failed", lastError: attempt.error }, $push: { attempts: attempt } });
    return { status: "Failed", error: attempt.error };
  }
}