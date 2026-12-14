import { Request, Response } from "express";
import { asyncHandler } from "../../../shared/middleware";
import { successResponse, streamCsv } from "../../../shared/utils";
import { ActionType } from "../../../shared/types/action-type";
import { auditTrailService } from "../services/audit-trail.service";
import { workflowService } from "../services/workflow.service";

class WorkflowController {
  private async logConfigurationChange(
    req: Request,
    actionType: ActionType,
    resourceType: string,
    resourceId: string,
    previousState: unknown,
    newState: unknown,
  ) {
    const adminId = (req as any).user?.userId as string | undefined;
    if (!adminId) {
      throw new Error("Authenticated admin context is missing");
    }

    const previousTemplate = previousState as { name?: string; approvalType?: string; status?: string } | null;
    const currentTemplate = newState as { name?: string; approvalType?: string; status?: string } | null;
    const workflowName = currentTemplate?.name || previousTemplate?.name;
    const isStatusChange =
      actionType === ActionType.WORKFLOW_ACTIVATE || actionType === ActionType.WORKFLOW_DEACTIVATE;
    const actionLabel = String(actionType).replace(/_/g, " ");

    await auditTrailService.logAction({
      adminId,
      actionType,
      actionLabel: workflowName && isStatusChange ? `${actionLabel}: ${workflowName}` : actionLabel,
      resourceType: "WORKFLOW",
      resourceId,
      previousState,
      newState,
      metadata: {
        resourceType,
        ...(workflowName ? { workflowName } : {}),
        ...(currentTemplate?.approvalType || previousTemplate?.approvalType
          ? { approvalType: currentTemplate?.approvalType || previousTemplate?.approvalType }
          : {}),
        ...(isStatusChange
          ? {
              workflowPermissionName: workflowName || null,
              previousStatus: previousTemplate?.status || null,
              newStatus: currentTemplate?.status || null,
            }
          : {}),
      },
      ipAddress: req.ip,
      userAgent: req.get("user-agent") || undefined,
    });
  }

  stats = asyncHandler(async (_req: Request, res: Response) => {
    const result = await workflowService.stats();
    res.json(successResponse(result));
  });

  actions = asyncHandler(async (req: Request, res: Response) => {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const result = await workflowService.list({ ...req.query, module: "Transaction" } as any, page, limit);
    res.json(successResponse(result.data, { pagination: result.meta }));
  });

  exportActionsCsv = asyncHandler(async (req: Request, res: Response) => {
    const result = await workflowService.list({ ...req.query, module: "Transaction" } as any, 1, 10_000);
    const rows = result.data || [];
    streamCsv(
      res,
      "workflow-actions.csv",
      [
        { header: "ID", select: (r: any) => r.id || "" },
        { header: "Module", select: (r: any) => r.module || "" },
        { header: "Workflow Action", select: (r: any) => r.workflowAction || "" },
        { header: "Action Needed", select: (r: any) => r.actionNeeded || "" },
        { header: "Status", select: (r: any) => r.status || "" },
        { header: "Date Initiated", select: (r: any) => (r.dateInitiated ? new Date(r.dateInitiated).toISOString() : "") },
        { header: "Escalation Minutes", select: (r: any) => r.escalationMinutes ?? "" },
        { header: "Title", select: (r: any) => r.title || "" },
        { header: "Subtype", select: (r: any) => r.subtype || "" },
      ],
      rows as any[]
    );
  });

  createTemplate = asyncHandler(async (req: Request, res: Response) => {
    const user = (req as any).user;
    const result = await workflowService.createTemplate(req.body, user?.userId);
    const current = await workflowService.getTemplate(result.id);
    await this.logConfigurationChange(
      req,
      ActionType.WORKFLOW_CREATE,
      "WORKFLOW_TEMPLATE",
      result.id,
      null,
      current,
    );
    res.json(successResponse(result));
  });

  saveDraft = asyncHandler(async (req: Request, res: Response) => {
    const user = (req as any).user;
    const result = await workflowService.saveDraft(req.body, user?.userId);
    const current = await workflowService.getTemplate(result.id);
    await this.logConfigurationChange(
      req,
      ActionType.WORKFLOW_DRAFT_SAVE,
      "WORKFLOW_TEMPLATE",
      result.id,
      null,
      current,
    );
    res.json(successResponse(result));
  });

  listTemplates = asyncHandler(async (req: Request, res: Response) => {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const status = (req.query.status as string) || undefined;
    const result = await workflowService.listTemplates(status, page, limit);
    res.json(successResponse(result.data, { pagination: result.meta }));
  });

  getTemplate = asyncHandler(async (req: Request, res: Response) => {
    const result = await workflowService.getTemplate(req.params.id);
    res.json(successResponse(result));
  });

  updateTemplate = asyncHandler(async (req: Request, res: Response) => {
    const previous = await workflowService.getTemplate(req.params.id);
    const result = await workflowService.updateTemplate(req.params.id, req.body);
    const current = await workflowService.getTemplate(req.params.id);
    await this.logConfigurationChange(
      req,
      ActionType.WORKFLOW_UPDATE,
      "WORKFLOW_TEMPLATE",
      req.params.id,
      previous,
      current,
    );
    res.json(successResponse(result));
  });

  publishTemplate = asyncHandler(async (req: Request, res: Response) => {
    const previous = await workflowService.getTemplate(req.params.id);
    const result = await workflowService.publishTemplate(req.params.id);
    const current = await workflowService.getTemplate(req.params.id);
    await this.logConfigurationChange(
      req,
      ActionType.WORKFLOW_PUBLISH,
      "WORKFLOW_TEMPLATE",
      req.params.id,
      previous,
      current,
    );
    res.json(successResponse(result));
  });

  managementStats = asyncHandler(async (_req: Request, res: Response) => {
    const result = await workflowService.managementStats();
    res.json(successResponse(result));
  });

  managementList = asyncHandler(async (req: Request, res: Response) => {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const status = (req.query.status as string) || "ALL";
    const search = (req.query.search as string) || (req.query.q as string) || "";
    const result = await workflowService.managementList({ status, search }, page, limit);
    res.json(successResponse(result.data, { pagination: result.meta }));
  });

  activateTemplate = asyncHandler(async (req: Request, res: Response) => {
    const previous = await workflowService.getTemplate(req.params.id);
    const result = await workflowService.setTemplateStatus(req.params.id, "ACTIVATE");
    const current = await workflowService.getTemplate(req.params.id);
    await this.logConfigurationChange(
      req,
      ActionType.WORKFLOW_ACTIVATE,
      "WORKFLOW_TEMPLATE",
      req.params.id,
      previous,
      current,
    );
    res.json(successResponse(result));
  });

  deactivateTemplate = asyncHandler(async (req: Request, res: Response) => {
    const previous = await workflowService.getTemplate(req.params.id);
    const result = await workflowService.setTemplateStatus(req.params.id, "DEACTIVATE");
    const current = await workflowService.getTemplate(req.params.id);
    await this.logConfigurationChange(
      req,
      ActionType.WORKFLOW_DEACTIVATE,
      "WORKFLOW_TEMPLATE",
      req.params.id,
      previous,
      current,
    );
    res.json(successResponse(result));
  });

  exportTemplates = asyncHandler(async (req: Request, res: Response) => {
    const user = (req as any).user;
    const status = (req.query.status as string) || "ALL";
    const search = (req.query.search as string) || (req.query.q as string) || "";
    const result = await workflowService.exportTemplates({ status, search }, user?.userId);
    res.json(successResponse(result));
  });

  listStageTypes = asyncHandler(async (_req: Request, res: Response) => {
    const result = await workflowService.listStageTypes();
    res.json(successResponse(result));
  });

  createStageType = asyncHandler(async (req: Request, res: Response) => {
    const { name, description } = req.body;
    const result = await workflowService.createStageType(name, description);
    await this.logConfigurationChange(
      req,
      ActionType.WORKFLOW_STAGE_TYPE_CREATE,
      "WORKFLOW_STAGE_TYPE",
      result.id,
      null,
      result,
    );
    res.json(successResponse(result));
  });

  updateStageType = asyncHandler(async (req: Request, res: Response) => {
    const { name, description } = req.body;
    const previous = (await workflowService.listStageTypes()).find((type: any) => type.id === req.params.id);
    const result = await workflowService.updateStageType(req.params.id, name, description);
    await this.logConfigurationChange(
      req,
      ActionType.WORKFLOW_STAGE_TYPE_UPDATE,
      "WORKFLOW_STAGE_TYPE",
      req.params.id,
      previous || null,
      result,
    );
    res.json(successResponse(result));
  });

  deleteStageType = asyncHandler(async (req: Request, res: Response) => {
    const previous = (await workflowService.listStageTypes()).find((type: any) => type.id === req.params.id);
    const result = await workflowService.deleteStageType(req.params.id);
    await this.logConfigurationChange(
      req,
      ActionType.WORKFLOW_STAGE_TYPE_DELETE,
      "WORKFLOW_STAGE_TYPE",
      req.params.id,
      previous || result,
      null,
    );
    res.json(successResponse(result));
  });
}

export const workflowController = new WorkflowController();
