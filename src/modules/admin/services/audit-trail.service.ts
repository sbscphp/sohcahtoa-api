import { PrismaClient } from "@prisma/client";
import { getDatabase } from "../../../config/database";
import { v4 as uuidv4 } from "uuid";

const prisma: PrismaClient = getDatabase();

type LogPayload = {
  adminId: string;
  actionType: string;
  actionLabel?: string;
  resourceType: string;
  resourceId: string;
  previousState?: any;
  newState?: any;
  reason?: string;
  metadata?: any;
  status?: "SUCCESS" | "PENDING" | "FAILED";
  ipAddress?: string;
  userAgent?: string;
  departmentId?: string;
};

class AuditTrailService {
  private async getWorkflowNames(items: any[]) {
    const workflowNames = new Map<string, { name: string; approvalType: string }>();
    const ids = [...new Set(
      items
        .filter((item) => String(item.resourceType || "").toUpperCase() === "WORKFLOW")
        .map((item) => item.resourceId)
        .filter(Boolean),
    )];
    if (ids.length === 0) return workflowNames;

    const templates = await (prisma as any).workflowTemplate.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, approvalType: true },
    });
    for (const template of templates) {
      workflowNames.set(template.id, { name: template.name, approvalType: template.approvalType });
    }
    return workflowNames;
  }

  private formatWorkflowAction(item: any, workflowNames: Map<string, { name: string; approvalType: string }>) {
    const label = item.actionLabel || "";
    const type = String(item.actionType || "").toUpperCase();
    if (type !== "WORKFLOW_ACTIVATE" && type !== "WORKFLOW_DEACTIVATE") return label;

    const workflowName =
      item.metadata?.workflowPermissionName ||
      item.metadata?.workflowName ||
      item.newState?.name ||
      item.previousState?.name ||
      workflowNames.get(item.resourceId)?.name;
    if (!workflowName || label.toLowerCase().includes(String(workflowName).toLowerCase())) return label;
    return `${label}: ${workflowName}`;
  }

  private formatAffected(item: any, workflowNames: Map<string, { name: string; approvalType: string }>) {
    const type = String(item.resourceType || "").toUpperCase();
    const newState = item.newState || {};
    const previousState = item.previousState || {};

    if (type === "WORKFLOW") {
      const workflow = workflowNames.get(item.resourceId);
      const workflowName =
        item.metadata?.workflowPermissionName ||
        item.metadata?.workflowName ||
        newState.name ||
        previousState.name ||
        workflow?.name;
      const approvalType =
        item.metadata?.approvalType ||
        newState.approvalType ||
        previousState.approvalType ||
        workflow?.approvalType;
      if (workflowName && approvalType) return `${workflowName} (${approvalType})`;
      if (workflowName) return workflowName;
      return `Workflow #${item.resourceId}`;
    }

    return item.resourceId || "";
  }

  async logAction(payload: LogPayload) {
    const data: any = {
      adminId: payload.adminId,
      actionType: String(payload.actionType),
      actionLabel: payload.actionLabel || null,
      resourceType: payload.resourceType,
      resourceId: payload.resourceId,
      previousState: payload.previousState || null,
      newState: payload.newState || null,
      reason: payload.reason || null,
      metadata: payload.metadata || null,
      performedAt: new Date(),
      ipAddress: payload.ipAddress || null,
      userAgent: payload.userAgent || null,
      status: payload.status || "SUCCESS",
      departmentId: payload.departmentId || null,
    };
    const client: any = prisma as any;
    try {
      return await client.adminAction.create({ data });
    } catch (error: any) {
      const msg = String(error?.message || "");
      if (
        msg.includes("Invalid value for argument `actionType`") ||
        msg.includes('invalid input value for enum "ActionType"') ||
        msg.includes('enum "ActionType"') ||
        msg.includes('Error converting field "actionType"') ||
        msg.includes('expected non-nullable type "String"')
      ) {
        if (data.actionType === "AGENT_APPROVE" || data.actionType === "AGENT_DEACTIVATE") {
          data.actionType = "AGENT_UPDATE_STATUS";
          return await client.adminAction.create({ data });
        }
        // Fallback: preserve original as label and default to REPORT_GENERATE
        data.actionLabel = data.actionLabel || String(payload.actionType || "");
        data.actionType = "REPORT_GENERATE";
        try {
          return await client.adminAction.create({ data });
        } catch (_err: any) {
          // Final fallback: raw SQL insert to bypass Prisma model/type mismatch
          const id = uuidv4();
          const ps = data.previousState ? JSON.stringify(data.previousState) : null;
          const ns = data.newState ? JSON.stringify(data.newState) : null;
          const md = data.metadata ? JSON.stringify(data.metadata) : null;
          await client.$executeRawUnsafe(
            'INSERT INTO "admin_actions" ("id","adminId","actionType","actionLabel","resourceType","resourceId","previousState","newState","reason","metadata","performedAt","ipAddress","userAgent","status","departmentId") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10::jsonb,$11,$12,$13,$14,$15)',
            id,
            data.adminId,
            String(data.actionType),
            data.actionLabel,
            data.resourceType,
            data.resourceId,
            ps,
            ns,
            data.reason,
            md,
            data.performedAt,
            data.ipAddress,
            data.userAgent,
            data.status,
            data.departmentId
          );
          return { id, ...data };
        }
      }
      throw error;
    }
  }

  async list(filters: any = {}, page = 1, limit = 20) {
    const search = (filters.search || "").toString().trim();
    const where: any = {};
    if (search) {
      where.OR = [
        { actionLabel: { contains: search, mode: "insensitive" } },
        { resourceType: { contains: search, mode: "insensitive" } },
        { resourceId: { contains: search, mode: "insensitive" } },
        { status: { contains: search, mode: "insensitive" } },
      ];
    }
    if (filters.module) {
      where.resourceType = { equals: filters.module, mode: "insensitive" };
    }
    if (filters.status) where.status = { equals: filters.status, mode: "insensitive" };
    if (filters.dateFrom || filters.dateTo) {
      where.performedAt = {};
      if (filters.dateFrom) where.performedAt.gte = new Date(filters.dateFrom);
      if (filters.dateTo) where.performedAt.lte = new Date(filters.dateTo);
    }
    const skip = (page - 1) * limit;
    const client: any = prisma as any;
    const [total, items] = await Promise.all([
      client.adminAction.count({ where }),
      client.adminAction.findMany({
        where,
        orderBy: { performedAt: "desc" },
        skip,
        take: limit,
        select: {
          id: true,
          performedAt: true,
          actionLabel: true,
          actionType: true,
          resourceType: true,
          resourceId: true,
          status: true,
          previousState: true,
          newState: true,
          metadata: true,
          admin: { select: { id: true, fullName: true, email: true, departmentId: true } },
        },
      }),
    ]);
    const workflowNames = await this.getWorkflowNames(items);
    const data = (items || []).map((item: any) => {
      const { previousState, newState, metadata, ...auditItem } = item;
      const isWorkflow = String(item.resourceType || "").toUpperCase() === "WORKFLOW";
      const workflowName =
        metadata?.workflowPermissionName ||
        metadata?.workflowName ||
        newState?.name ||
        previousState?.name ||
        workflowNames.get(item.resourceId)?.name;
      return {
        ...auditItem,
        actionLabel: this.formatWorkflowAction(item, workflowNames),
        affectedSystem: this.formatAffected(item, workflowNames),
        ...(isWorkflow
          ? {
              workflowName: workflowName || null,
              workflowApprovalType:
                metadata?.approvalType ||
                newState?.approvalType ||
                previousState?.approvalType ||
                workflowNames.get(item.resourceId)?.approvalType ||
                null,
              workflowPreviousStatus:
                metadata?.previousStatus || previousState?.status || null,
              workflowNewStatus: metadata?.newStatus || newState?.status || null,
            }
          : {}),
      };
    });
    return { data, meta: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  async export(filters: any = {}) {
    const search = (filters.search || "").toString().trim();
    const where: any = {};
    if (search) {
      where.OR = [
        { actionLabel: { contains: search, mode: "insensitive" } },
        { resourceType: { contains: search, mode: "insensitive" } },
        { resourceId: { contains: search, mode: "insensitive" } },
        { status: { contains: search, mode: "insensitive" } },
      ];
    }
    if (filters.module) {
      where.resourceType = { equals: filters.module, mode: "insensitive" };
    }
    if (filters.status) where.status = { equals: filters.status, mode: "insensitive" };
    if (filters.dateFrom || filters.dateTo) {
      where.performedAt = {};
      if (filters.dateFrom) where.performedAt.gte = new Date(filters.dateFrom);
      if (filters.dateTo) where.performedAt.lte = new Date(filters.dateTo);
    }
    const client: any = prisma as any;
    const items = await client.adminAction.findMany({
      where,
      orderBy: { performedAt: "desc" },
      take: 10_000,
      select: {
        id: true,
        performedAt: true,
        actionLabel: true,
        actionType: true,
        resourceType: true,
        resourceId: true,
        status: true,
        previousState: true,
        newState: true,
        metadata: true,
        admin: { select: { id: true, fullName: true, email: true, departmentId: true } },
      },
    });
    const deptIds = Array.from(new Set((items || []).map((i: any) => i.admin?.departmentId).filter(Boolean))) as string[];
    const departments = deptIds.length
      ? await client.department.findMany({ where: { id: { in: deptIds } }, select: { id: true, name: true } })
      : [];
    const deptMap = new Map<string, string>();
    for (const d of departments as any[]) deptMap.set(d.id, d.name);
    const workflowNames = await this.getWorkflowNames(items);
    const toTitle = (s: string | null | undefined) => {
      if (!s) return "";
      const up = String(s).toUpperCase();
      if (up === "SUCCESS") return "Success";
      if (up === "FAILED") return "Failed";
      if (up === "PENDING") return "Pending";
      return s;
    };
    const formatAffected = (i: any) => {
      const type = String(i.resourceType || "").toUpperCase();
      const ns = i.newState || i.previousState || {};
      if (type === "RATE") {
        const from = ns.fromCurrency || i.metadata?.fromCurrency;
        const to = ns.toCurrency || i.metadata?.toCurrency;
        if (from && to) return `${from}-${to} Rates`;
      } else if (type === "TRANSACTION") {
        if (i.metadata?.referenceNumber) return `Transaction ${i.metadata.referenceNumber}`;
        return `Transaction #${i.resourceId}`;
      } else if (type === "INCIDENCE") {
        return `Ticket #${i.resourceId}`;
      } else if (type === "AGENT") {
        const name = ns.name || i.metadata?.name;
        if (name) return `Agent: ${name}`;
        return `Agent #${i.resourceId}`;
      } else if (type === "OUTLET") {
        const name = ns.name || i.metadata?.name;
        if (name) return `Franchise: ${name}`;
        return `Franchise #${i.resourceId}`;
      } else if (type === "BRANCH") {
        const name = ns.name || i.metadata?.branchName || i.metadata?.name;
        if (name) return `Branch: ${name}`;
        return `Branch #${i.resourceId}`;
      } else if (type === "USER_MANAGEMENT") {
        const role = i.metadata?.name;
        const fullName = i.metadata?.fullName;
        const email = i.metadata?.email;
        if (role) return `Role: ${role}`;
        if (fullName) return `Admin: ${fullName}`;
        if (email) return `Admin: ${email}`;
        return `User Management #${i.resourceId}`;
      } else if (type === "WORKFLOW") {
        return this.formatAffected(i, workflowNames);
      }
      return i.resourceId || "";
    };
    return (items || []).map((i: any) => {
      const dept = i.admin?.departmentId ? deptMap.get(i.admin.departmentId) : "";
      const actionBy = [i.admin?.fullName || "", dept || ""].filter(Boolean).join("\n");
      return {
        timeStamp: i.performedAt,
        actionBy,
        moduleAffected: i.resourceType || "",
        actionTaken: this.formatWorkflowAction(i, workflowNames),
        affectedSystem: formatAffected(i),
        status: toTitle(i.status),
        workflowName:
          i.metadata?.workflowPermissionName ||
          i.metadata?.workflowName ||
          i.newState?.name ||
          i.previousState?.name ||
          workflowNames.get(i.resourceId)?.name ||
          null,
        workflowApprovalType:
          i.metadata?.approvalType ||
          i.newState?.approvalType ||
          i.previousState?.approvalType ||
          workflowNames.get(i.resourceId)?.approvalType ||
          null,
        previousState: i.previousState,
        newState: i.newState,
        metadata: i.metadata,
      };
    });
  }
}
  
export const auditTrailService = new AuditTrailService();
