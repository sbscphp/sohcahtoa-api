import { Router, Request, Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../../shared/utils/async-handler";
import { authenticate, authorize } from "../../../shared/middleware/auth";
import { UserRole } from "../../../shared/types/auth";
import { cardPickupService } from "../services/card-pickup.service";

const router = Router();
router.use(authenticate, authorize(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.OPERATIONS));

const ok = (res: Response, data: unknown) => res.json({ success: true, data });
const adminIdOf = (req: Request) => (req as any).user?.userId as string;

/** @swagger
 * /api/admin/card-pickups:
 *   get:
 *     summary: List card pickup requests awaiting or past admin approval
 *     tags: [admin-cards]
 *     security: [{ bearerAuth: [] }]
 */
router.get("/", asyncHandler(async (req, res) => {
  const q = z.object({
    status: z.enum(["PENDING_APPROVAL", "APPROVED", "REJECTED"]).optional(),
    pickupStationId: z.string().uuid().optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20),
  }).parse(req.query);
  ok(res, await cardPickupService.list(q));
}));

router.get("/:id", asyncHandler(async (req, res) => ok(res, await cardPickupService.getById(req.params.id))));

/** @swagger
 * /api/admin/card-pickups/{id}/approve:
 *   post:
 *     summary: Approve a card request; requests the card from the issuer and notifies the customer
 *     tags: [admin-cards]
 *     security: [{ bearerAuth: [] }]
 */
router.post("/:id/approve", asyncHandler(async (req, res) =>
  ok(res, await cardPickupService.approve(req.params.id, adminIdOf(req)))));

/** @swagger
 * /api/admin/card-pickups/{id}/reject:
 *   post:
 *     summary: Reject a card request (reason required)
 *     tags: [admin-cards]
 *     security: [{ bearerAuth: [] }]
 */
router.post("/:id/reject", asyncHandler(async (req, res) => {
  const { reason } = z.object({ reason: z.string().min(1) }).parse(req.body);
  ok(res, await cardPickupService.reject(req.params.id, adminIdOf(req), reason));
}));

export default router;
