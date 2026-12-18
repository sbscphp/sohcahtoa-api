import { getDatabase } from "../../../config/database";
import { NotFoundError, ValidationError, createLogger } from "../../../shared/utils";
import { ActionType } from "../../../shared/types/action-type";
import { auditTrailService } from "./audit-trail.service";
import { eventBus, EventTypes } from "../../../events/event-bus";
import cardInfra from "../../payments/services/cardinfra.service";

const prisma: any = getDatabase();
const logger = createLogger("CardPickupService");

const INCLUDE = {
  pickupStation: { select: { id: true, name: true, address: true, state: true } },
  transaction: {
    select: {
      id: true, referenceNumber: true, currency: true, foreignAmount: true, disbursementOption: true,
      user: { select: { id: true, email: true, phoneNumber: true } },
    },
  },
};

class CardPickupService {
  /** Called when a customer places a card disbursement: validates the station and queues the request for admin approval. */
  async createForTransaction(params: { transactionId: string; userId: string; pickupStationId: string }) {
    const station = await prisma.pickupStation.findUnique({ where: { id: params.pickupStationId } });
    if (!station || !station.isActive) {
      throw new ValidationError("Selected pickup location is not available");
    }
    return prisma.cardPickupRequest.create({ data: params });
  }

  async assertStationAvailable(pickupStationId: string) {
    const station = await prisma.pickupStation.findUnique({ where: { id: pickupStationId }, select: { isActive: true } });
    if (!station || !station.isActive) throw new ValidationError("Selected pickup location is not available");
  }

  async list(filters: { status?: string; pickupStationId?: string; page: number; pageSize: number }) {
    const where: any = {};
    if (filters.status) where.status = filters.status;
    if (filters.pickupStationId) where.pickupStationId = filters.pickupStationId;
    const [items, total] = await Promise.all([
      prisma.cardPickupRequest.findMany({
        where, include: INCLUDE, orderBy: { createdAt: "desc" },
        skip: (filters.page - 1) * filters.pageSize, take: filters.pageSize,
      }),
      prisma.cardPickupRequest.count({ where }),
    ]);
    return { items, total, page: filters.page, pageSize: filters.pageSize };
  }

  async getById(id: string) {
    const row = await prisma.cardPickupRequest.findUnique({ where: { id }, include: INCLUDE });
    if (!row) throw new NotFoundError("Card pickup request not found");
    return row;
  }

  /** Admin approves: the card is requested from the issuer, and the customer is told which station to collect from. */
  async approve(id: string, adminId: string) {
    const existing = await this.getById(id);

    // Claim the request atomically so two admins cannot trigger two issuer calls.
    const claim = await prisma.cardPickupRequest.updateMany({
      where: { id, status: "PENDING_APPROVAL" },
      data: { status: "APPROVED", reviewedBy: adminId, reviewedAt: new Date() },
    });
    if (claim.count === 0) throw new ValidationError("Card request has already been reviewed");

    const profileId = process.env.CARDINFRA_PROFILE_ID;
    const cardProfileId = process.env.CARDINFRA_CARD_PROFILE_ID;
    try {
      if (!profileId || !cardProfileId) throw new ValidationError("Card issuer profile is not configured");
      const nameOnCard = (existing.transaction?.user?.email || "CUSTOMER").split("@")[0].toUpperCase().slice(0, 26);
      const issued = await cardInfra.requestCard({ profileId, cardProfileId, nameOnCards: [nameOnCard], instantQty: 1 });
      await prisma.cardPickupRequest.update({
        where: { id }, data: { issuerRequestId: issued.requestId, issuerRequestNo: issued.requestNo },
      });
    } catch (error) {
      // Issuer failed: put the request back so the admin can retry.
      await prisma.cardPickupRequest.update({
        where: { id }, data: { status: "PENDING_APPROVAL", reviewedBy: null, reviewedAt: null },
      });
      logger.error("Card issuance failed on approval", { id, error: error instanceof Error ? error.message : String(error) });
      throw error;
    }

    await auditTrailService.logAction({
      adminId, actionType: ActionType.PREPAID_CARD_APPROVE, resourceType: "CardPickupRequest", resourceId: id,
      previousState: { status: "PENDING_APPROVAL" }, newState: { status: "APPROVED", pickupStationId: existing.pickupStationId },
    });
    eventBus.publish(EventTypes.PREPAID_CARD_APPROVED, {
      requestId: id, userId: existing.userId, transactionId: existing.transactionId,
      referenceNumber: existing.transaction?.referenceNumber, pickupStationName: existing.pickupStation?.name,
    });
    return this.getById(id);
  }

  async reject(id: string, adminId: string, reason: string) {
    if (!reason?.trim()) throw new ValidationError("A rejection reason is required");
    const existing = await this.getById(id);
    const result = await prisma.cardPickupRequest.updateMany({
      where: { id, status: "PENDING_APPROVAL" },
      data: { status: "REJECTED", reviewedBy: adminId, reviewedAt: new Date(), rejectionReason: reason },
    });
    if (result.count === 0) throw new ValidationError("Card request has already been reviewed");

    await auditTrailService.logAction({
      adminId, actionType: ActionType.PREPAID_CARD_REJECT, resourceType: "CardPickupRequest", resourceId: id,
      previousState: { status: "PENDING_APPROVAL" }, newState: { status: "REJECTED" }, reason,
    });
    eventBus.publish(EventTypes.PREPAID_CARD_REJECTED, {
      requestId: id, userId: existing.userId, transactionId: existing.transactionId,
      referenceNumber: existing.transaction?.referenceNumber, reason,
    });
    return this.getById(id);
  }
}

export const cardPickupService = new CardPickupService();
