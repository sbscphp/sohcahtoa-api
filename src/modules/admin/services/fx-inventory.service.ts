import { getDatabase } from "../../../config/database";
import { NotFoundError, ValidationError, createLogger, generateTransactionReference } from "../../../shared/utils";
import { ActionType } from "../../../shared/types/action-type";
import { auditTrailService } from "./audit-trail.service";
import { workflowService } from "./workflow.service";
import { adminTransactionsService } from "./admin-transactions.service";
import { eventBus, EventTypes } from "../../../events/event-bus";

const prisma: any = getDatabase();
const logger = createLogger("FxInventoryService");

/** Parses a date filter; a bare YYYY-MM-DD "to" value covers the whole day. */
function parseDateFilter(value: string, isTo = false): Date {
  const d = new Date(value);
  if (isNaN(d.getTime())) throw new ValidationError(`Invalid date: ${value}`);
  if (isTo && /^\d{4}-\d{2}-\d{2}$/.test(value)) d.setUTCHours(23, 59, 59, 999);
  return d;
}

class FxInventoryService {
  // ── Balances (read-only) ──────────────────────────────────────────────────

  async getInventoryBalance(branchId: string, currency: string) {
    const row = await prisma.fxInventoryBalance.findUnique({ where: { branchId_currency: { branchId, currency } } });
    return { branchId, currency, balance: row ? Number(row.balance) : 0 };
  }

  async getTotalInventoryByCurrency(filters: { dateFrom?: string; dateTo?: string } = {}) {
    const dateRange: { gte?: Date; lte?: Date } = {};
    if (filters.dateFrom) dateRange.gte = parseDateFilter(filters.dateFrom);
    if (filters.dateTo) dateRange.lte = parseDateFilter(filters.dateTo, true);
    if (dateRange.gte && dateRange.lte && dateRange.gte > dateRange.lte) {
      throw new ValidationError("dateFrom must be earlier than or equal to dateTo");
    }

    const hasDateRange = Boolean(filters.dateFrom || filters.dateTo);
    const [hqRows, agentRows] = await Promise.all(
      hasDateRange
        ? [
            prisma.fxInventoryEntry.findMany({
              where: { createdAt: dateRange },
              include: {
                balance: {
                  include: {
                    branch: { select: { id: true, name: true, branchCode: true } },
                  },
                },
              },
            }),
            prisma.agentCashEntry.findMany({
              where: { createdAt: dateRange },
              include: {
                agentBalance: {
                  include: {
                    agent: {
                      select: {
                        id: true,
                        branch: { select: { id: true, name: true, branchCode: true } },
                      },
                    },
                  },
                },
              },
            }),
          ]
        : [
            prisma.fxInventoryBalance.findMany({
              include: { branch: { select: { id: true, name: true, branchCode: true } } },
            }),
            prisma.agentCashBalance.findMany({
              include: {
                agent: {
                  select: {
                    id: true,
                    branch: { select: { id: true, name: true, branchCode: true } },
                  },
                },
              },
            }),
          ],
    );

    type BranchTotals = {
      branchId: string | null;
      branchName: string;
      branchCode: string | null;
      hqBalanceCents: number;
      agentBalanceCents: number;
      agentIds: Set<string>;
    };
    type CurrencyTotals = {
      currency: string;
      hqBalanceCents: number;
      agentBalanceCents: number;
      branches: Map<string, BranchTotals>;
    };

    const currencies = new Map<string, CurrencyTotals>();
    const getCurrency = (currency: string) => {
      const code = currency.toUpperCase();
      let totals = currencies.get(code);
      if (!totals) {
        totals = { currency: code, hqBalanceCents: 0, agentBalanceCents: 0, branches: new Map() };
        currencies.set(code, totals);
      }
      return totals;
    };
    const getBranch = (
      totals: CurrencyTotals,
      branch: { id: string; name: string; branchCode: string } | null,
    ) => {
      const key = branch?.id ?? "unassigned";
      let result = totals.branches.get(key);
      if (!result) {
        result = {
          branchId: branch?.id ?? null,
          branchName: branch?.name ?? "Unassigned",
          branchCode: branch?.branchCode ?? null,
          hqBalanceCents: 0,
          agentBalanceCents: 0,
          agentIds: new Set(),
        };
        totals.branches.set(key, result);
      }
      return result;
    };
    const toCents = (amount: unknown) => Math.round(Number(amount) * 100);

    for (const row of hqRows) {
      const totals = getCurrency(row.currency);
      const branch = hasDateRange ? row.balance.branch : row.branch;
      const amount = hasDateRange
        ? (row.type === "CREDIT" ? 1 : -1) * Number(row.amount)
        : Number(row.balance);
      const branchTotals = getBranch(totals, branch);
      const cents = toCents(amount);
      totals.hqBalanceCents += cents;
      branchTotals.hqBalanceCents += cents;
    }

    for (const row of agentRows) {
      const totals = getCurrency(row.currency);
      const agent = hasDateRange ? row.agentBalance.agent : row.agent;
      const branch = agent.branch;
      const amount = hasDateRange
        ? (row.type === "CREDIT" ? 1 : -1) * Number(row.amount)
        : Number(row.balance);
      const branchTotals = getBranch(totals, branch);
      const cents = toCents(amount);
      totals.agentBalanceCents += cents;
      branchTotals.agentBalanceCents += cents;
      if (hasDateRange ? Number(row.amount) !== 0 : cents !== 0) {
        branchTotals.agentIds.add(agent.id);
      }
    }

    const asAmount = (cents: number) => cents / 100;
    return {
      currencies: [...currencies.values()]
        .sort((a, b) => a.currency.localeCompare(b.currency))
        .map((totals) => ({
          currency: totals.currency,
          totalBalance: asAmount(totals.hqBalanceCents + totals.agentBalanceCents),
          hqBalance: asAmount(totals.hqBalanceCents),
          agentBalance: asAmount(totals.agentBalanceCents),
          branches: [...totals.branches.values()]
            .map((branch) => ({
              branchId: branch.branchId,
              branchName: branch.branchName,
              branchCode: branch.branchCode,
              totalBalance: asAmount(branch.hqBalanceCents + branch.agentBalanceCents),
              hqBalance: asAmount(branch.hqBalanceCents),
              agentBalance: asAmount(branch.agentBalanceCents),
              agentCount: branch.agentIds.size,
            }))
            .sort((a, b) => a.branchName.localeCompare(b.branchName)),
        })),
    };
  }

  async listInventoryBalances(filters: { branchId?: string; currency?: string } = {}) {
    const where: any = {};
    if (filters.branchId) where.branchId = filters.branchId;
    if (filters.currency) where.currency = filters.currency;

    const rows = await prisma.fxInventoryBalance.findMany({
      where,
      include: { branch: { select: { name: true, branchCode: true } } },
      orderBy: [{ branchId: "asc" }, { currency: "asc" }],
    });

    return rows.map((r: any) => ({
      branchId: r.branchId,
      branchName: r.branch?.name ?? null,
      branchCode: r.branch?.branchCode ?? null,
      currency: r.currency,
      balance: Number(r.balance),
      updatedAt: r.updatedAt,
    }));
  }

  async getStats(filters: { branchId?: string; agentId?: string } = {}) {
    const where: any = {};
    if (filters.branchId) where.branchId = filters.branchId;
    if (filters.agentId) where.agentId = filters.agentId;

    const [disbursementGroups, lodgmentGroups] = await Promise.all([
      prisma.cashDisbursement.groupBy({ by: ["status"], where, _count: { _all: true } }),
      prisma.cashLodgment.groupBy({ by: ["status"], where, _count: { _all: true } }),
    ]);

    const toMap = (groups: any[]) =>
      groups.reduce((acc: Record<string, number>, g: any) => {
        acc[g.status] = g._count._all;
        return acc;
      }, {});
    const sum = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0);

    const disbursementsByStatus = toMap(disbursementGroups);
    const lodgmentsByStatus = toMap(lodgmentGroups);

    return {
      totalDisbursements: sum(disbursementsByStatus),
      totalLodgments: sum(lodgmentsByStatus),
      pendingApprovals: disbursementsByStatus.PENDING_APPROVAL ?? 0,
      approvedDisbursements: (disbursementsByStatus.APPROVED ?? 0) + (disbursementsByStatus.COMPLETED ?? 0),
      disbursementsByStatus,
      lodgmentsByStatus,
    };
  }

  async getInventoryHistory(filters: { branchId?: string; agentId?: string; currency?: string; page?: number; limit?: number } = {}) {
    const page = Math.max(1, filters.page || 1);
    const limit = Math.max(1, Math.min(100, filters.limit || 20));
    const where: any = {};
    if (filters.branchId) where.branchId = filters.branchId;
    if (filters.currency) where.currency = filters.currency.toUpperCase();
    if (filters.agentId) {
      const agent = await prisma.agent.findUnique({ where: { id: filters.agentId }, select: { branchId: true } });
      if (!agent) throw new NotFoundError("Agent not found");
      const [disb, lodg] = await Promise.all([
        prisma.cashDisbursement.findMany({ where: { agentId: filters.agentId }, select: { id: true } }),
        prisma.cashLodgment.findMany({ where: { agentId: filters.agentId }, select: { id: true } }),
      ]);
      where.sourceId = { in: [...disb.map((d: any) => d.id), ...lodg.map((l: any) => l.id)] };
    }

    const [rows, total] = await Promise.all([
      prisma.fxInventoryEntry.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.fxInventoryEntry.count({ where }),
    ]);

    return {
      data: rows.map((r: any) => ({
        id: r.id,
        branchId: r.branchId,
        currency: r.currency,
        type: r.type,
        amount: Number(r.amount),
        balanceBefore: Number(r.balanceBefore),
        balanceAfter: Number(r.balanceAfter),
        sourceType: r.sourceType,
        sourceId: r.sourceId,
        createdAt: r.createdAt,
      })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  // ── Balance mutation helpers ──────────────────────────────────────────────

  private async getOrCreateInventoryBalanceRow(tx: any, branchId: string, currency: string) {
    return tx.fxInventoryBalance.upsert({
      where: { branchId_currency: { branchId, currency } },
      update: {},
      create: { branchId, currency, balance: 0 },
    });
  }

  private async getOrCreateAgentCashBalanceRow(tx: any, agentId: string, currency: string) {
    return tx.agentCashBalance.upsert({
      where: { agentId_currency: { agentId, currency } },
      update: {},
      create: { agentId, currency, balance: 0 },
    });
  }

  /**
   * Converts an amount to its NGN equivalent for approval-matrix matching.
   * The disbursement amount/currency itself is unaffected — this is only
   * used so approval thresholds can be configured in a single base currency (NGN)
   * regardless of which currency is actually being disbursed.
   */
  async convertToNgn(currency: string, amount: number): Promise<number> {
    const code = currency.toUpperCase();
    if (code === "NGN") return amount;
    const rate = await adminTransactionsService.getExchangeRate(code);
    return amount * rate;
  }

  private async applyDisbursementToBalancesInTransaction(
    tx: any,
    disbursement: { id: string; branchId: string; agentId: string; currency: string; amount: number },
  ) {
    const inventoryBalance = await this.getOrCreateInventoryBalanceRow(tx, disbursement.branchId, disbursement.currency);
    const agentBalance = await this.getOrCreateAgentCashBalanceRow(tx, disbursement.agentId, disbursement.currency);

    const inventoryUpdate = await tx.fxInventoryBalance.updateMany({
      where: { id: inventoryBalance.id, balance: { gte: disbursement.amount } },
      data: { balance: { decrement: disbursement.amount } },
    });
    if (inventoryUpdate.count === 0) {
      throw new ValidationError(`Insufficient ${disbursement.currency} inventory to approve this disbursement`);
    }

    await tx.agentCashBalance.update({
      where: { id: agentBalance.id },
      data: { balance: { increment: disbursement.amount } },
    });

    const [inventoryAfterRow, agentAfterRow] = await Promise.all([
      tx.fxInventoryBalance.findUnique({ where: { id: inventoryBalance.id }, select: { balance: true } }),
      tx.agentCashBalance.findUnique({ where: { id: agentBalance.id }, select: { balance: true } }),
    ]);
    const invAfter = Number(inventoryAfterRow.balance);
    const agentAfter = Number(agentAfterRow.balance);
    const invBefore = invAfter + disbursement.amount;
    const agentBefore = agentAfter - disbursement.amount;

    await Promise.all([
      tx.fxInventoryEntry.create({
        data: {
          balanceId: inventoryBalance.id,
          branchId: disbursement.branchId,
          currency: disbursement.currency,
          type: "DEBIT",
          amount: disbursement.amount,
          balanceBefore: invBefore,
          balanceAfter: invAfter,
          sourceType: "CASH_DISBURSEMENT",
          sourceId: disbursement.id,
        },
      }),
      tx.agentCashEntry.create({
        data: {
          agentBalanceId: agentBalance.id,
          agentId: disbursement.agentId,
          currency: disbursement.currency,
          type: "CREDIT",
          amount: disbursement.amount,
          balanceBefore: agentBefore,
          balanceAfter: agentAfter,
          sourceType: "CASH_DISBURSEMENT",
          sourceId: disbursement.id,
        },
      }),
    ]);
  }

  async confirmDisbursementReceipt(
    disbursement: { id: string; branchId: string; agentId: string; currency: string; amount: number },
    performedBy: string,
  ) {
    return prisma.$transaction(async (tx: any) => {
      const result = await tx.cashDisbursement.updateMany({
        where: { id: disbursement.id, agentId: disbursement.agentId, status: "APPROVED" },
        data: { status: "COMPLETED", receiptConfirmedAt: new Date() },
      });
      if (result.count === 0) {
        throw new ValidationError("Disbursement state changed concurrently — please refresh and retry");
      }

      await this.applyDisbursementToBalancesInTransaction(tx, disbursement);
      await tx.cashDisbursementHistory.create({
        data: { disbursementId: disbursement.id, action: "RECEIPT_CONFIRMED", performedBy },
      });
      return tx.cashDisbursement.findUnique({ where: { id: disbursement.id } });
    });
  }

  /**
   * Applies the balance-mutating side of a lodgment confirmation: agent balance decreases, inventory increases.
   * Uses the admin-confirmed amount, not the agent-stated amount.
   */
  private async applyLodgmentToBalancesInTransaction(
    tx: any,
    lodgment: { id: string; branchId: string; agentId: string; currency: string; confirmedAmount: number; statedAmount: number; varianceAmount: number },
  ) {
    const inventoryBalance = await this.getOrCreateInventoryBalanceRow(tx, lodgment.branchId, lodgment.currency);
    const agentBalance = await this.getOrCreateAgentCashBalanceRow(tx, lodgment.agentId, lodgment.currency);

    await tx.fxInventoryBalance.update({
      where: { id: inventoryBalance.id },
      data: { balance: { increment: lodgment.confirmedAmount } },
    });

    const agentUpdate = await tx.agentCashBalance.updateMany({
      where: { id: agentBalance.id, balance: { gte: lodgment.confirmedAmount } },
      data: { balance: { decrement: lodgment.confirmedAmount } },
    });
    if (agentUpdate.count === 0) {
      throw new ValidationError(`Insufficient ${lodgment.currency} cash balance to confirm this lodgment`);
    }

    const [agentAfterRow, inventoryAfterRow] = await Promise.all([
      tx.agentCashBalance.findUnique({ where: { id: agentBalance.id }, select: { balance: true } }),
      tx.fxInventoryBalance.findUnique({ where: { id: inventoryBalance.id }, select: { balance: true } }),
    ]);
    const agentAfter = Number(agentAfterRow.balance);
    const invAfter = Number(inventoryAfterRow.balance);
    const agentBefore = agentAfter + lodgment.confirmedAmount;
    const invBefore = invAfter - lodgment.confirmedAmount;

    const metadata = { statedAmount: lodgment.statedAmount, varianceAmount: lodgment.varianceAmount };

    await Promise.all([
      tx.agentCashEntry.create({
        data: {
          agentBalanceId: agentBalance.id,
          agentId: lodgment.agentId,
          currency: lodgment.currency,
          type: "DEBIT",
          amount: lodgment.confirmedAmount,
          balanceBefore: agentBefore,
          balanceAfter: agentAfter,
          sourceType: "CASH_LODGMENT",
          sourceId: lodgment.id,
          metadata,
        },
      }),
      tx.fxInventoryEntry.create({
        data: {
          balanceId: inventoryBalance.id,
          branchId: lodgment.branchId,
          currency: lodgment.currency,
          type: "CREDIT",
          amount: lodgment.confirmedAmount,
          balanceBefore: invBefore,
          balanceAfter: invAfter,
          sourceType: "CASH_LODGMENT",
          sourceId: lodgment.id,
          metadata,
        },
      }),
    ]);
  }

  // ── Cash Disbursement: Admin -> Agent ─────────────────────────────────────

  async initiateDisbursement(adminId: string, payload: { agentId: string; currency: string; amount: number; purpose?: string }) {
    const { agentId, purpose } = payload;
    const currency = payload.currency?.trim().toUpperCase();
    if (!currency) throw new ValidationError("currency is required");
    const amount = Number(payload.amount);

    if (!amount || isNaN(amount) || amount <= 0) {
      throw new ValidationError("amount must be a positive number");
    }

    const agent = await prisma.agent.findUnique({ where: { id: agentId } });
    if (!agent) throw new NotFoundError("Agent not found");
    if (!agent.isActive || !agent.isApproved) {
      throw new ValidationError("Agent must be active and approved to receive a cash disbursement");
    }
    if (!agent.branchId) {
      throw new ValidationError("Agent must be assigned to a branch to use FX Inventory");
    }

    const referenceNumber = generateTransactionReference("FXD");
    // Approval thresholds are configured in NGN regardless of the currency being
    // disbursed, so convert to NGN equivalent before matching against the approval matrix.
    const ngnEquivalent = await this.convertToNgn(currency, amount);
    const template = await workflowService.findApplicableWorkflow({ approvalType: "FX_CASH_DISBURSEMENT", amount: ngnEquivalent });

    if (!template || !template.stages?.length) {
      const disbursement = await prisma.$transaction(async (tx: any) => {
        const created = await tx.cashDisbursement.create({
          data: {
            referenceNumber,
            agentId,
            branchId: agent.branchId,
            currency,
            amount,
            purpose: purpose || null,
            status: "COMPLETED",
            initiatedBy: adminId,
            autoApproved: true,
            approvedAt: new Date(),
            history: { create: { action: "AUTO_APPROVED", performedBy: adminId } },
          },
        });
        await this.applyDisbursementToBalancesInTransaction(tx, {
          id: created.id,
          branchId: created.branchId,
          agentId: created.agentId,
          currency: created.currency,
          amount: Number(created.amount),
        });
        return created;
      });

      await auditTrailService.logAction({
        adminId,
        actionType: ActionType.FX_DISBURSEMENT_INITIATE,
        resourceType: "CashDisbursement",
        resourceId: disbursement.id,
        newState: { status: "COMPLETED", autoApproved: true, amount, currency },
      });

      eventBus.publish(EventTypes.FX_DISBURSEMENT_APPROVED, { disbursementId: disbursement.id, agentId, initiatedBy: adminId, approvedBy: null });

      return { ...disbursement, amount: Number(disbursement.amount), autoApproved: true };
    }

    const firstStage = template.stages[0];
    const disbursement = await prisma.cashDisbursement.create({
      data: {
        referenceNumber,
        agentId,
        branchId: agent.branchId,
        currency,
        amount,
        purpose: purpose || null,
        status: "PENDING_APPROVAL",
        initiatedBy: adminId,
        workflowTemplateId: template.id,
        currentStageId: firstStage.id,
        history: { create: { action: "INITIATED", performedBy: adminId } },
      },
    });

    await auditTrailService.logAction({
      adminId,
      actionType: ActionType.FX_DISBURSEMENT_INITIATE,
      resourceType: "CashDisbursement",
      resourceId: disbursement.id,
      newState: { status: "PENDING_APPROVAL", amount, currency },
    });

    const adminIds = (firstStage.assignees || []).map((a: any) => a.adminId);
    if (adminIds.length > 0) {
      eventBus.publish(EventTypes.FX_DISBURSEMENT_REVIEW_REQUIRED, { disbursementId: disbursement.id, adminIds, agentId, initiatedBy: adminId });
    }

    return { ...disbursement, amount: Number(disbursement.amount) };
  }

  async listDisbursements(filters: { status?: string; branchId?: string; agentId?: string; currency?: string; search?: string; dateFrom?: string; dateTo?: string; page?: number; limit?: number; all?: boolean } = {}) {
    const page = Math.max(1, filters.page || 1);
    const limit = Math.max(1, Math.min(100, filters.limit || 20));
    const where: any = {};
    if (filters.status) where.status = filters.status;
    if (filters.branchId) where.branchId = filters.branchId;
    if (filters.agentId) where.agentId = filters.agentId;
    if (filters.currency) where.currency = filters.currency.toUpperCase();
    if (filters.search?.trim()) where.referenceNumber = { contains: filters.search.trim(), mode: "insensitive" };
    if (filters.dateFrom || filters.dateTo) {
      where.initiatedAt = {};
      if (filters.dateFrom) where.initiatedAt.gte = parseDateFilter(filters.dateFrom);
      if (filters.dateTo) where.initiatedAt.lte = parseDateFilter(filters.dateTo, true);
    }

    const [rows, total] = await Promise.all([
      prisma.cashDisbursement.findMany({
        where,
        include: {
          agent: {
            select: {
              name: true,
              email: true,
              branch: { select: { name: true, branchCode: true } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
        ...(filters.all ? {} : { skip: (page - 1) * limit, take: limit }),
      }),
      prisma.cashDisbursement.count({ where }),
    ]);

    return {
      data: rows.map((r: any) => ({
        id: r.id,
        referenceNumber: r.referenceNumber,
        agentId: r.agentId,
        agentName: r.agent?.name ?? null,
        agentEmail: r.agent?.email ?? null,
        branchId: r.branchId,
        branchName: r.agent?.branch?.name ?? null,
        branchCode: r.agent?.branch?.branchCode ?? null,
        currency: r.currency,
        amount: Number(r.amount),
        purpose: r.purpose,
        status: r.status,
        autoApproved: r.autoApproved,
        initiatedBy: r.initiatedBy,
        initiatedAt: r.initiatedAt,
        approvedBy: r.approvedBy,
        approvedAt: r.approvedAt,
        rejectedBy: r.rejectedBy,
        rejectedAt: r.rejectedAt,
        decisionReason: r.decisionReason,
      })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  async getDisbursementForApproval(id: string, adminId?: string) {
    const disbursement = await prisma.cashDisbursement.findUnique({
      where: { id },
      include: {
        agent: { select: { id: true, name: true, email: true } },
        history: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!disbursement) throw new NotFoundError("Cash disbursement not found");

    const initiator = await prisma.adminUser.findUnique({ where: { id: disbursement.initiatedBy }, select: { fullName: true, email: true } });
    const currentInventory = await this.getInventoryBalance(disbursement.branchId, disbursement.currency);
    const amount = Number(disbursement.amount);

    const [approvalProcess, workflowLine, inventoryEntry] = await Promise.all([
      this.buildApprovalProcess(disbursement, adminId),
      this.buildWorkflowLine(disbursement),
      prisma.fxInventoryEntry.findFirst({
        where: { sourceType: "CASH_DISBURSEMENT", sourceId: disbursement.id },
        orderBy: { createdAt: "desc" },
        select: { balanceAfter: true },
      }),
    ]);
    const balanceAfterDisbursement = inventoryEntry
      ? Number(inventoryEntry.balanceAfter)
      : disbursement.status === "PENDING_APPROVAL"
        ? currentInventory.balance - amount
        : currentInventory.balance;

    return {
      id: disbursement.id,
      referenceNumber: disbursement.referenceNumber,
      status: disbursement.status,
      agent: { id: disbursement.agent.id, name: disbursement.agent.name, email: disbursement.agent.email },
      currency: disbursement.currency,
      amount,
      purpose: disbursement.purpose,
      requestedAt: disbursement.initiatedAt,
      initiator: initiator ? { name: initiator.fullName, email: initiator.email } : null,
      currentInventoryBalance: currentInventory.balance,
      balanceAfterDisbursement,
      approvalProcess,
      workflowLine,
    };
  }

  /** Approval progress for the details page (same shape as transactions' approvalProcess, plus per-stage status). */
  private async buildApprovalProcess(disbursement: any, adminId?: string) {
    const empty = {
      name: null, approvalType: null, isApprovalOfficer: false, approvalState: null,
      currentOrder: null, pendingAssignees: [] as any[], workflowStages: [] as any[],
    };

    if (!disbursement.workflowTemplateId) {
      return { ...empty, approvalState: disbursement.status === "REJECTED" ? "Rejected" : "Approved (no approval workflow required)" };
    }

    const workflow = await prisma.workflowTemplate.findUnique({
      where: { id: disbursement.workflowTemplateId },
      include: {
        stages: {
          orderBy: { order: "asc" },
          include: { assignees: { include: { admin: { select: { id: true, fullName: true, role: { select: { name: true } } } } } } },
        },
      },
    });
    if (!workflow) return empty;

    const stages: any[] = workflow.stages || [];
    const total = stages.length;
    const history: any[] = disbursement.history || [];
    const stagesApproved = history.filter((h) => h.action === "STAGE_APPROVED").length;

    // Index of the stage the disbursement is at (or was rejected at); -1 once fully approved
    let activeIndex = -1;
    if (disbursement.status === "PENDING_APPROVAL") {
      activeIndex = stages.findIndex((s) => s.id === disbursement.currentStageId);
    } else if (disbursement.status === "REJECTED") {
      activeIndex = Math.min(stagesApproved, total - 1);
    }

    const mapAssignees = (s: any) =>
      (s.assignees || []).map((a: any) => ({
        adminId: a.adminId,
        adminName: a.admin?.fullName || "Unknown Admin",
        roleName: a.admin?.role?.name || "No Role",
      }));

    const stageStatus = (idx: number) => {
      if (activeIndex === -1) return "APPROVED";
      if (idx < activeIndex) return "APPROVED";
      if (idx === activeIndex) return disbursement.status === "REJECTED" ? "REJECTED" : "PENDING";
      return "WAITING";
    };

    let approvalState: string;
    if (disbursement.status === "PENDING_APPROVAL" && activeIndex !== -1) {
      approvalState = `Step ${activeIndex + 1} of ${total} (${stages[activeIndex].name})`;
    } else if (disbursement.status === "REJECTED") {
      approvalState = `Rejected at Step ${activeIndex + 1} of ${total}`;
    } else {
      approvalState = "Approved (Workflow Completed)";
    }

    const isPending = disbursement.status === "PENDING_APPROVAL" && activeIndex !== -1;
    return {
      name: workflow.name || null,
      approvalType: workflow.approvalType || null,
      isApprovalOfficer: adminId
        ? stages.some((s) => (s.assignees || []).some((a: any) => String(a.adminId).toLowerCase() === String(adminId).toLowerCase()))
        : false,
      approvalState,
      currentOrder: isPending ? activeIndex + 1 : null,
      pendingAssignees: isPending ? mapAssignees(stages[activeIndex]) : [],
      workflowStages: stages.map((s, idx) => ({
        stageId: s.id,
        name: s.name,
        order: idx + 1,
        isCurrent: isPending && idx === activeIndex,
        status: stageStatus(idx),
        assignees: mapAssignees(s),
      })),
    };
  }

  /** Chronological approval/audit timeline (same shape as transactions' workflowLine). */
  private async buildWorkflowLine(disbursement: any) {
    const history: any[] = (disbursement.history || []).filter((h: any) => h.performedBy);
    const ids: string[] = Array.from(new Set(history.map((h: any) => String(h.performedBy))));
    if (ids.length === 0) return [];

    const [admins, agents] = await Promise.all([
      prisma.adminUser.findMany({
        where: { id: { in: ids } },
        select: { id: true, fullName: true, position: true, role: { select: { name: true } } },
      }),
      prisma.agent.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
    ]);
    const adminMap = new Map<string, any>(admins.map((a: any) => [a.id, a]));
    const agentMap = new Map<string, any>(agents.map((a: any) => [a.id, a]));

    const titles: Record<string, [string, string]> = {
      INITIATED: ["Disbursement Initiated", "Initiated"],
      AUTO_APPROVED: ["Disbursement Auto-Approved", "Approved"],
      STAGE_APPROVED: ["Stage Approved", "Approved"],
      APPROVED: ["Disbursement Approved", "Approved"],
      REJECTED: ["Disbursement Rejected", "Rejected"],
      RECEIPT_CONFIRMED: ["Receipt Confirmed by Agent", "Completed"],
      RECEIPT_REJECTED: ["Receipt Rejected by Agent", "Rejected"],
    };

    return history.map((h: any) => {
      const performerId = String(h.performedBy);
      const admin = adminMap.get(performerId);
      const agent = agentMap.get(performerId);
      const [title, outcome] = titles[h.action] || [h.action, "Action Taken"];
      return {
        id: h.id,
        timestamp: h.createdAt,
        adminId: performerId,
        adminName: admin?.fullName || agent?.name || performerId,
        adminRole: admin ? (admin.position || admin.role?.name || null) : agent ? "Agent" : null,
        title,
        outcome,
        comment: h.reason || null,
        action: h.action,
      };
    });
  }

  private async loadDisbursementWithWorkflow(id: string) {
    const disbursement = await prisma.cashDisbursement.findUnique({ where: { id } });
    if (!disbursement) throw new NotFoundError("Cash disbursement not found");
    if (disbursement.status !== "PENDING_APPROVAL") {
      throw new ValidationError(`Cash disbursement is already ${disbursement.status.toLowerCase()}`);
    }
    if (!disbursement.workflowTemplateId || !disbursement.currentStageId) {
      throw new ValidationError("This disbursement has no active approval workflow");
    }

    const template = await prisma.workflowTemplate.findUnique({
      where: { id: disbursement.workflowTemplateId },
      include: { stages: { orderBy: { order: "asc" }, include: { assignees: true } } },
    });
    if (!template) throw new NotFoundError("Approval workflow template not found");

    const currentStageIndex = template.stages.findIndex((s: any) => s.id === disbursement.currentStageId);
    if (currentStageIndex === -1) throw new ValidationError("Disbursement is in an invalid workflow stage");

    return { disbursement, template, currentStageIndex, currentStage: template.stages[currentStageIndex] };
  }

  async approveDisbursement(id: string, adminId: string, reason?: string) {
    const { disbursement, template, currentStageIndex, currentStage } = await this.loadDisbursementWithWorkflow(id);

    const isAssigned = currentStage.assignees.some((a: any) => String(a.adminId) === String(adminId));
    if (!isAssigned) {
      throw new ValidationError("You are not authorized to approve this disbursement at its current stage");
    }

    const isFinalStage = currentStageIndex + 1 >= template.stages.length;

    if (!isFinalStage) {
      const nextStage = template.stages[currentStageIndex + 1];
      const result = await prisma.cashDisbursement.updateMany({
        where: { id, currentStageId: disbursement.currentStageId, status: "PENDING_APPROVAL" },
        data: { currentStageId: nextStage.id },
      });
      if (result.count === 0) throw new ValidationError("Disbursement state changed concurrently — please refresh and retry");

      await prisma.cashDisbursementHistory.create({ data: { disbursementId: id, action: "STAGE_APPROVED", performedBy: adminId, reason } });

      const adminIds = (nextStage.assignees || []).map((a: any) => a.adminId);
      if (adminIds.length > 0) {
        eventBus.publish(EventTypes.FX_DISBURSEMENT_REVIEW_REQUIRED, { disbursementId: id, adminIds, agentId: disbursement.agentId, initiatedBy: disbursement.initiatedBy });
      }

      await auditTrailService.logAction({
        adminId, actionType: ActionType.FX_DISBURSEMENT_APPROVE, resourceType: "CashDisbursement", resourceId: id,
        newState: { stageAdvancedTo: nextStage.id }, reason,
      });

      return { message: `Stage "${currentStage.name}" approved. Advanced to next stage.`, isFinalApproval: false };
    }

    await prisma.$transaction(async (tx: any) => {
      const result = await tx.cashDisbursement.updateMany({
        where: { id, currentStageId: disbursement.currentStageId, status: "PENDING_APPROVAL" },
        data: { status: "COMPLETED", approvedBy: adminId, approvedAt: new Date(), decisionReason: reason || null, currentStageId: null },
      });
      if (result.count === 0) throw new ValidationError("Disbursement state changed concurrently — please refresh and retry");

      await this.applyDisbursementToBalancesInTransaction(tx, {
        id: disbursement.id,
        branchId: disbursement.branchId,
        agentId: disbursement.agentId,
        currency: disbursement.currency,
        amount: Number(disbursement.amount),
      });
      await tx.cashDisbursementHistory.create({ data: { disbursementId: id, action: "APPROVED", performedBy: adminId, reason } });
    });
    await auditTrailService.logAction({
      adminId, actionType: ActionType.FX_DISBURSEMENT_APPROVE, resourceType: "CashDisbursement", resourceId: id,
      newState: { status: "COMPLETED", balancesUpdated: true }, reason,
    });

    eventBus.publish(EventTypes.FX_DISBURSEMENT_APPROVED, { disbursementId: id, agentId: disbursement.agentId, initiatedBy: disbursement.initiatedBy, approvedBy: adminId });

    return { message: "Cash disbursement approved and balances updated.", isFinalApproval: true };
  }

  async rejectDisbursement(id: string, adminId: string, reason: string) {
    if (!reason?.trim()) throw new ValidationError("A rejection reason is required");

    const { disbursement, currentStage } = await this.loadDisbursementWithWorkflow(id);
    const isAssigned = currentStage.assignees.some((a: any) => String(a.adminId) === String(adminId));
    if (!isAssigned) {
      throw new ValidationError("You are not authorized to reject this disbursement at its current stage");
    }

    const result = await prisma.cashDisbursement.updateMany({
      where: { id, currentStageId: disbursement.currentStageId, status: "PENDING_APPROVAL" },
      data: { status: "REJECTED", rejectedBy: adminId, rejectedAt: new Date(), decisionReason: reason, currentStageId: null },
    });
    if (result.count === 0) throw new ValidationError("Disbursement state changed concurrently — please refresh and retry");

    await prisma.cashDisbursementHistory.create({ data: { disbursementId: id, action: "REJECTED", performedBy: adminId, reason } });

    await auditTrailService.logAction({
      adminId, actionType: ActionType.FX_DISBURSEMENT_REJECT, resourceType: "CashDisbursement", resourceId: id,
      newState: { status: "REJECTED" }, reason,
    });

    eventBus.publish(EventTypes.FX_DISBURSEMENT_REJECTED, { disbursementId: id, agentId: disbursement.agentId, initiatedBy: disbursement.initiatedBy, rejectedBy: adminId, reason });

    return { message: "Cash disbursement rejected.", status: "REJECTED" };
  }

  // ── Cash Lodgment: Agent -> Admin (admin-side confirm/reject) ─────────────

  async listLodgments(filters: { status?: string; branchId?: string; agentId?: string; currency?: string; search?: string; dateFrom?: string; dateTo?: string; page?: number; limit?: number } = {}) {
    const page = Math.max(1, filters.page || 1);
    const limit = Math.max(1, Math.min(100, filters.limit || 20));
    const where: any = {};
    if (filters.status) where.status = filters.status;
    if (filters.branchId) where.branchId = filters.branchId;
    if (filters.agentId) where.agentId = filters.agentId;
    if (filters.currency) where.currency = filters.currency.toUpperCase();
    if (filters.search?.trim()) where.referenceNumber = { contains: filters.search.trim(), mode: "insensitive" };
    if (filters.dateFrom || filters.dateTo) {
      where.submittedAt = {};
      if (filters.dateFrom) where.submittedAt.gte = parseDateFilter(filters.dateFrom);
      if (filters.dateTo) where.submittedAt.lte = parseDateFilter(filters.dateTo, true);
    }

    const [rows, total] = await Promise.all([
      prisma.cashLodgment.findMany({
        where,
        include: { agent: { select: { name: true, email: true } } },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.cashLodgment.count({ where }),
    ]);

    return {
      data: rows.map((r: any) => ({
        id: r.id,
        referenceNumber: r.referenceNumber,
        agentId: r.agentId,
        agentName: r.agent?.name ?? null,
        branchId: r.branchId,
        currency: r.currency,
        statedAmount: Number(r.statedAmount),
        confirmedAmount: r.confirmedAmount != null ? Number(r.confirmedAmount) : null,
        varianceAmount: r.varianceAmount != null ? Number(r.varianceAmount) : null,
        notes: r.notes,
        status: r.status,
        submittedAt: r.submittedAt,
      })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  async confirmLodgment(id: string, adminId: string, confirmedAmount?: number, reason?: string) {
    const lodgment = await prisma.cashLodgment.findUnique({ where: { id } });
    if (!lodgment) throw new NotFoundError("Cash lodgment not found");
    if (lodgment.status !== "PENDING_VERIFICATION") {
      throw new ValidationError(`Cash lodgment is already ${lodgment.status.toLowerCase()}`);
    }

    const statedAmount = Number(lodgment.statedAmount);
    const finalAmount = confirmedAmount != null ? Number(confirmedAmount) : statedAmount;
    if (!finalAmount || isNaN(finalAmount) || finalAmount <= 0) {
      throw new ValidationError("confirmedAmount must be a positive number");
    }
    const varianceAmount = Math.round((finalAmount - statedAmount) * 100) / 100;

    const updated = await prisma.$transaction(async (tx: any) => {
      const result = await tx.cashLodgment.updateMany({
        where: { id, status: "PENDING_VERIFICATION" },
        data: {
          status: "CONFIRMED",
          confirmedAmount: finalAmount,
          varianceAmount,
          confirmedBy: adminId,
          confirmedAt: new Date(),
          decisionReason: reason || null,
        },
      });
      if (result.count === 0) {
        throw new ValidationError("Cash lodgment state changed concurrently — please refresh and retry");
      }

      await this.applyLodgmentToBalancesInTransaction(tx, {
        id: lodgment.id, branchId: lodgment.branchId, agentId: lodgment.agentId, currency: lodgment.currency,
        confirmedAmount: finalAmount, statedAmount, varianceAmount,
      });
      return tx.cashLodgment.findUnique({ where: { id } });
    });

    await auditTrailService.logAction({
      adminId, actionType: ActionType.FX_LODGMENT_CONFIRM, resourceType: "CashLodgment", resourceId: id,
      previousState: { statedAmount }, newState: { confirmedAmount: finalAmount, varianceAmount }, reason,
    });

    eventBus.publish(EventTypes.FX_LODGMENT_CONFIRMED, { lodgmentId: id, agentId: lodgment.agentId, confirmedBy: adminId, varianceAmount });

    return { ...updated, statedAmount, confirmedAmount: finalAmount, varianceAmount };
  }

  async rejectLodgment(id: string, adminId: string, reason: string) {
    if (!reason?.trim()) throw new ValidationError("A rejection reason is required");

    const lodgment = await prisma.cashLodgment.findUnique({ where: { id } });
    if (!lodgment) throw new NotFoundError("Cash lodgment not found");
    if (lodgment.status !== "PENDING_VERIFICATION") {
      throw new ValidationError(`Cash lodgment is already ${lodgment.status.toLowerCase()}`);
    }

    await prisma.cashLodgment.update({
      where: { id },
      data: { status: "REJECTED", rejectedBy: adminId, rejectedAt: new Date(), decisionReason: reason },
    });

    await auditTrailService.logAction({
      adminId, actionType: ActionType.FX_LODGMENT_REJECT, resourceType: "CashLodgment", resourceId: id,
      newState: { status: "REJECTED" }, reason,
    });

    eventBus.publish(EventTypes.FX_LODGMENT_REJECTED, { lodgmentId: id, agentId: lodgment.agentId, rejectedBy: adminId, reason });

    return { message: "Cash lodgment rejected.", status: "REJECTED" };
  }
}

export const fxInventoryService = new FxInventoryService();
export default fxInventoryService;
