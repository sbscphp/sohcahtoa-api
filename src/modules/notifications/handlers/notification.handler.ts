import { eventBus, EventTypes } from '../../../events/event-bus';
import notificationService from '../services/notification.service';
import NotificationTemplates from '../templates/notification-templates';
import { NotificationChannel, NotificationType, NotificationPriority, PrismaClient } from '@prisma/client';
import { createLogger } from '../../../shared/utils/logger';
import { emailService } from '../../../shared/utils/email';
import { getComplianceAdminEmails } from '../../../shared/utils/admin-recipients';

const logger = createLogger('NotificationHandler');
const prisma = new PrismaClient();

// Fetch the minimum user fields needed to send an email
async function getUserEmailInfo(userId: string): Promise<{ email: string; firstName: string } | null> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, profile: { select: { firstName: true } } },
    });
    if (!user) return null;
    return { email: user.email, firstName: user.profile?.firstName || 'User' };
  } catch {
    return null;
  }
}

/**
 * Resolve an Agent record (by Agent.id) to the fields needed for notifications.
 * Agents authenticate as User records (role=AGENT) linked by email — so push
 * notifications must use the User.id, not the Agent.id.
 */
async function resolveAgentNotifyInfo(
  agentRecordId: string
): Promise<{ userId: string; email: string; firstName: string } | null> {
  try {
    const agent = await (prisma as any).agent.findUnique({
      where: { id: agentRecordId },
      select: { email: true, name: true },
    });
    if (!agent) return null;

    // Find the User row that corresponds to this agent (matched by email)
    const user = await prisma.user.findUnique({
      where: { email: agent.email },
      select: { id: true },
    });
    if (!user) return null;

    const firstName = agent.name?.split(' ')[0] || 'Agent';
    return { userId: user.id, email: agent.email, firstName };
  } catch {
    return null;
  }
}

/**
 * Convert a customer-facing actionUrl to an agent-facing one.
 * e.g. "transactions/detail/REF" → "agent/transactions/detail/REF"
 *      "/transactions/ID"        → "/agent/transactions/ID"
 */
function toAgentActionUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  if (url.startsWith('/transactions/')) return '/agent' + url;
  if (url.startsWith('transactions/')) return 'agent/' + url;
  return url;
}

async function getAgentEmailInfo(transactionId: string): Promise<{ email: string; firstName: string } | null> {
  try {
    const tx = await prisma.transaction.findUnique({
      where: { id: transactionId },
      select: { createdByAgentId: true },
    });
    if (!tx?.createdByAgentId) return null;
    const info = await resolveAgentNotifyInfo(tx.createdByAgentId);
    if (!info) return null;
    return { email: info.email, firstName: info.firstName };
  } catch {
    return null;
  }
}

export class NotificationHandler {
  /**
   * Initialize all notification event handlers
   */
  initialize() {
    logger.info('Initializing notification event handlers');

    // User & Authentication Events
    this.handleUserRegistered();
    this.handleUserLogin();
    this.handlePasswordReset();

    // KYC Events
    this.handleKycEvents();

    // Transaction Events
    this.handleTransactionEvents();

    // Payment & Settlement Events
    this.handlePaymentEvents();

    // Compliance Events
    this.handleComplianceEvents();

    // Document Verification Events
    this.handleDocumentEvents();

    // Account & Security Events
    this.handleSecurityEvents();

    // Support Ticket Events
    this.handleTicketEvents();

    // Admin Events
    this.handleAdminEvents();

    // FX Inventory Events
    this.handleFxInventoryEvents();

    logger.info('Notification event handlers initialized successfully');
  }

  /**
   * Handle user registration events
   */
  private handleUserRegistered() {
    eventBus.on(EventTypes.USER_REGISTERED, async (event: any) => {
      try {
        const { userId, email, profile } = event;

        const template = NotificationTemplates.WELCOME({
          firstName: profile?.firstName || 'User',
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.IN_APP,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
        });

        logger.info(`Welcome notification sent to user ${userId}`);
      } catch (error) {
        logger.error('Error sending welcome notification:', error);
      }
    });
  }

  /**
   * Handle login events
   */
  private handleUserLogin() {
    eventBus.on(EventTypes.USER_LOGIN, async (event: any) => {
      try {
        const { userId, ipAddress, userAgent } = event;

        // Send login alert for suspicious activity
        // This is a simple implementation - in production, you'd want more sophisticated detection
        const template = NotificationTemplates.LOGIN_ALERT({
          location: 'Unknown', // You can integrate IP geolocation service
          device: userAgent || 'Unknown device',
          time: new Date().toLocaleString(),
        });

        // Only send for high-priority logins (e.g., from new device/location)
        // For now, we'll skip this to avoid notification spam
        // Uncomment below to enable login alerts
        /*
        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.PUSH,
          priority: template.priority,
          title: template.title,
          body: template.body,
          skipPreferenceCheck: true, // Security notifications should always go through
        });
        */
      } catch (error) {
        logger.error('Error sending login notification:', error);
      }
    });
  }

  /**
   * Handle password reset events
   */
  private handlePasswordReset() {
    eventBus.on(EventTypes.PASSWORD_RESET_REQUESTED, async (event: any) => {
      try {
        const { userId } = event;

        const template = NotificationTemplates.PASSWORD_RESET_REQUESTED();

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          skipPreferenceCheck: true, // Security notifications should always go through
        });

        logger.info(`Password reset notification sent to user ${userId}`);
      } catch (error) {
        logger.error('Error sending password reset notification:', error);
      }
    });

    eventBus.on(EventTypes.PASSWORD_RESET_COMPLETED, async (event: any) => {
      try {
        const { userId } = event;

        const template = NotificationTemplates.PASSWORD_RESET_COMPLETED();

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          skipPreferenceCheck: true,
        });

        logger.info(`Password changed notification sent to user ${userId}`);
      } catch (error) {
        logger.error('Error sending password changed notification:', error);
      }
    });
  }

  /**
   * Handle KYC events
   */
  private handleKycEvents() {
    eventBus.on(EventTypes.KYC_SUBMITTED, async (event: any) => {
      try {
        const { userId, firstName } = event;

        const template = NotificationTemplates.KYC_SUBMITTED({ firstName });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
        });
      } catch (error) {
        logger.error('Error sending KYC submitted notification:', error);
      }
    });

    eventBus.on(EventTypes.KYC_APPROVED, async (event: any) => {
      try {
        const { userId, firstName } = event;

        const template = NotificationTemplates.KYC_APPROVED({ firstName });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
        });

        const user = await getUserEmailInfo(userId);
        if (user) {
          await emailService.sendKycApprovedEmail(user.email, user.firstName).catch((e) =>
            logger.error('Error sending KYC approved email:', e)
          );
        }
      } catch (error) {
        logger.error('Error sending KYC approved notification:', error);
      }
    });

    eventBus.on(EventTypes.KYC_REJECTED, async (event: any) => {
      try {
        const { userId, firstName, reason } = event;

        const template = NotificationTemplates.KYC_REJECTED({ firstName, reason });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
        });

        const user = await getUserEmailInfo(userId);
        if (user) {
          await emailService.sendKycRejectedEmail(user.email, user.firstName, reason || 'No reason provided').catch((e) =>
            logger.error('Error sending KYC rejected email:', e)
          );
        }
      } catch (error) {
        logger.error('Error sending KYC rejected notification:', error);
      }
    });

    eventBus.on(EventTypes.BVN_VERIFIED, async (event: any) => {
      try {
        const { userId, firstName } = event;

        const template = NotificationTemplates.BVN_VERIFIED({ firstName });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.PUSH,
          priority: template.priority,
          title: template.title,
          body: template.body,
        });
      } catch (error) {
        logger.error('Error sending BVN verified notification:', error);
      }
    });
  }

  /**
   * Handle transaction lifecycle events
   */
  private handleTransactionEvents() {
    eventBus.on(EventTypes.TRANSACTION_CREATED, async (event: any) => {
      try {
        const { userId, transactionId, referenceNumber } = event;

        const trx = await prisma.transaction.findUnique({
          where: { id: transactionId },
          include: { user: { include: { profile: true } } },
        }).catch(() => null);

        const template = NotificationTemplates.TRANSACTION_CREATED({
          referenceNumber: referenceNumber || trx?.referenceNumber || '',
          amount: trx?.foreignAmount?.toString() || '0',
          currency: trx?.currency || 'USD',
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId,
        });

        // Notify Compliance/Control/Super Admin of the new transaction request
        if (trx) {
          const customerName = trx.user?.profile
            ? `${trx.user.profile.firstName || ''} ${trx.user.profile.lastName || ''}`.trim()
            : (trx.user?.email || '');
          const amountStr = `${trx.currency || 'NGN'} ${Number(trx.nairaEquivalent || trx.foreignAmount || 0).toLocaleString()}`;

          const recipients = await getComplianceAdminEmails();
          for (const recipient of recipients) {
            await emailService
              .sendTransactionInitiatedAdminEmail(recipient, {
                transactionRef: trx.referenceNumber,
                customerName,
                transactionType: trx.type,
                amount: amountStr,
                dateTime: trx.createdAt,
              })
              .catch((e) => logger.error('Error sending transaction initiated email to admin:', e));
          }
        }
      } catch (error) {
        logger.error('Error sending transaction created notification:', error);
      }
    });

    eventBus.on(EventTypes.TRANSACTION_SUBMITTED, async (event: any) => {
      try {
        const { userId, transaction } = event;

        const template = NotificationTemplates.TRANSACTION_SUBMITTED({
          referenceNumber: transaction.referenceNumber,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });
      } catch (error) {
        logger.error('Error sending transaction submitted notification:', error);
      }
    });

    eventBus.on(EventTypes.TRANSACTION_INFO_REQUESTED, async (event: any) => {
      try {
        const { userId, transaction, info } = event;

        const template = NotificationTemplates.ADDITIONAL_INFO_REQUIRED({
          referenceNumber: transaction.referenceNumber,
          info,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });

        const user = await getUserEmailInfo(userId);
        if (user) {
          await emailService.sendAdditionalInfoRequiredEmail(user.email, user.firstName, transaction.referenceNumber, info).catch((e) =>
            logger.error('Error sending transaction info requested email:', e)
          );
        }
      } catch (error) {
        logger.error('Error sending transaction info requested notification:', error);
      }
    });

    eventBus.on(EventTypes.TRANSACTION_APPROVED, async (event: any) => {
      try {
        const { userId, transaction, performedBy } = event;

        const template = NotificationTemplates.TRANSACTION_APPROVED({
          referenceNumber: transaction.referenceNumber,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });

        const user = await getUserEmailInfo(userId);
        if (user) {
          const amount = transaction.foreignAmount
            ? `${transaction.foreignAmount} ${transaction.currency || ''}`.trim()
            : transaction.nairaEquivalent
            ? `NGN ${transaction.nairaEquivalent}`
            : '';
          await emailService.sendTransactionApprovedEmail(user.email, user.firstName, transaction.referenceNumber, amount).catch((e) =>
            logger.error('Error sending transaction approved email:', e)
          );
        }
        const agentTx = await prisma.transaction.findUnique({
          where: { id: transaction.id },
          include: { user: { include: { profile: true } } },
        });
        const agentInfo = agentTx?.createdByAgentId ? await resolveAgentNotifyInfo(agentTx.createdByAgentId) : null;
        if (agentInfo) {
          await notificationService.sendNotification({
            userId: agentInfo.userId,
            type: NotificationType.PUSH,
            channel: NotificationChannel.ALL,
            priority: template.priority,
            title: template.title,
            body: template.body,
            data: { actionUrl: toAgentActionUrl(template.actionUrl) },
            transactionId: transaction.id,
          });
          const amount = transaction.foreignAmount
            ? `${transaction.foreignAmount} ${transaction.currency || ''}`.trim()
            : transaction.nairaEquivalent
            ? `NGN ${transaction.nairaEquivalent}`
            : '';
          await emailService.sendTransactionApprovedEmail(agentInfo.email, agentInfo.firstName, transaction.referenceNumber, amount, userId).catch((e) =>
            logger.error('Error sending transaction approved email to agent:', e)
          );
        }

        // Notify Compliance/Control/Super Admin of the approval activity
        if (agentTx) {
          const adminInfo = performedBy
            ? await prisma.adminUser.findUnique({ where: { id: performedBy }, select: { fullName: true } }).catch(() => null)
            : null;
          const customerName = agentTx.user?.profile
            ? `${agentTx.user.profile.firstName || ''} ${agentTx.user.profile.lastName || ''}`.trim()
            : (agentTx.user?.email || '');
          const amountStr = `${agentTx.currency || 'NGN'} ${Number(agentTx.nairaEquivalent || agentTx.foreignAmount || 0).toLocaleString()}`;

          const recipients = await getComplianceAdminEmails();
          for (const recipient of recipients) {
            await emailService.sendAdminTransactionActivityEmail(recipient, 'Admin', {
              transactionRef: transaction.referenceNumber,
              activityType: 'Approved',
              customerName,
              transactionType: agentTx.type,
              amount: amountStr,
              performedBy: adminInfo?.fullName || performedBy || 'Admin',
              dateTime: agentTx.updatedAt,
            }).catch((e) => logger.error('Error sending transaction activity email to admin:', e));
          }
        }
      } catch (error) {
        logger.error('Error sending transaction approved notification:', error);
      }
    });

    eventBus.on(EventTypes.TRANSACTION_REJECTED, async (event: any) => {
      try {
        const { userId, transaction, reason, performedBy } = event;

        const template = NotificationTemplates.TRANSACTION_REJECTED({
          referenceNumber: transaction.referenceNumber,
          reason,
        });

        // Push to customer
        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });

        const fullTx = await prisma.transaction.findUnique({
          where: { id: transaction.id },
          include: { user: { include: { profile: true } } },
        });

        // Push to agent
        const agentInfo = fullTx?.createdByAgentId ? await resolveAgentNotifyInfo(fullTx.createdByAgentId) : null;
        if (agentInfo) {
          await notificationService.sendNotification({
            userId: agentInfo.userId,
            type: NotificationType.PUSH,
            channel: NotificationChannel.ALL,
            priority: template.priority,
            title: template.title,
            body: template.body,
            data: { actionUrl: toAgentActionUrl(template.actionUrl) },
            transactionId: transaction.id,
          });
        }

        const user = await getUserEmailInfo(userId);
        if (user) {
          await emailService.sendTransactionRejectedEmail(user.email, user.firstName, transaction.referenceNumber, reason || 'No reason provided').catch((e) =>
            logger.error('Error sending transaction rejected email:', e)
          );
        }
        if (agentInfo) {
          await emailService.sendTransactionRejectedEmail(agentInfo.email, agentInfo.firstName, transaction.referenceNumber, reason || 'No reason provided').catch((e) =>
            logger.error('Error sending transaction rejected email to agent:', e)
          );
        }

        // Notify Compliance/Control/Super Admin of the rejection activity
        if (fullTx) {
          const adminInfo = performedBy
            ? await prisma.adminUser.findUnique({ where: { id: performedBy }, select: { fullName: true } }).catch(() => null)
            : null;
          const customerName = fullTx.user?.profile
            ? `${fullTx.user.profile.firstName || ''} ${fullTx.user.profile.lastName || ''}`.trim()
            : (fullTx.user?.email || '');
          const amountStr = `${fullTx.currency || 'NGN'} ${Number(fullTx.nairaEquivalent || fullTx.foreignAmount || 0).toLocaleString()}`;

          const recipients = await getComplianceAdminEmails();
          for (const recipient of recipients) {
            await emailService.sendAdminTransactionActivityEmail(recipient, 'Admin', {
              transactionRef: transaction.referenceNumber,
              activityType: 'Rejected',
              customerName,
              transactionType: fullTx.type,
              amount: amountStr,
              performedBy: adminInfo?.fullName || performedBy || 'Admin',
              dateTime: fullTx.updatedAt,
              details: reason,
            }).catch((e) => logger.error('Error sending transaction activity email to admin:', e));
          }
        }
      } catch (error) {
        logger.error('Error sending transaction rejected notification:', error);
      }
    });

    eventBus.on(EventTypes.TRANSACTION_REVERSED, async (event: any) => {
      try {
        const { userId, transaction, reason } = event;

        const template = NotificationTemplates.TRANSACTION_REVERSED({
          referenceNumber: transaction.referenceNumber,
          reason,
        });

        // Push to customer
        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });

        // Push + email to agent
        const agentInfo = await (async () => {
          const tx = await prisma.transaction.findUnique({ where: { id: transaction.id }, select: { createdByAgentId: true } });
          return tx?.createdByAgentId ? resolveAgentNotifyInfo(tx.createdByAgentId) : null;
        })();
        if (agentInfo) {
          await notificationService.sendNotification({
            userId: agentInfo.userId,
            type: NotificationType.PUSH,
            channel: NotificationChannel.ALL,
            priority: template.priority,
            title: template.title,
            body: template.body,
            data: { actionUrl: toAgentActionUrl(template.actionUrl) },
            transactionId: transaction.id,
          });
        }
      } catch (error) {
        logger.error('Error sending transaction reversed notification:', error);
      }
    });

    eventBus.on(EventTypes.TRANSACTION_COMPLETED, async (event: any) => {
      try {
        const { userId, transaction, settlement } = event;

        const template = NotificationTemplates.TRANSACTION_COMPLETED({
          referenceNumber: transaction.referenceNumber,
          amount: transaction.foreignAmount?.toString() || '0',
          currency: transaction.currency,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });

        const user = await getUserEmailInfo(userId);
        if (user && transaction.type) {
          // Build human-readable amount display
          const fxAmount   = transaction.foreignAmount ? `${transaction.currency || 'USD'} ${transaction.foreignAmount}` : null;
          const nairaStr   = transaction.nairaEquivalent ? `NGN ${transaction.nairaEquivalent}` : null;
          const amountDisplay = fxAmount && nairaStr ? `${fxAmount} (${nairaStr})` : fxAmount || nairaStr || '0';

          // Receipt URL is the frontend transaction detail page where the customer can download it
          const appUrl   = process.env.APP_URL || '';
          const receiptUrl = `${appUrl}/transactions/${transaction.referenceNumber}`;

          await emailService.sendSettledTransactionEmail(
            transaction.type,
            user.email,
            user.firstName,
            {
              transactionId:      transaction.referenceNumber,
              amountDisplay,
              receiptUrl,
              // PTA / BTA
              bankName:           settlement?.beneficiaryBank    || undefined,
              accountNumber:      settlement?.beneficiaryAccount || undefined,
              // School / Medical / Professional Body
              beneficiaryName:    settlement?.beneficiaryName    || undefined,
              beneficiaryAccount: settlement?.beneficiaryAccount || undefined,
            },
          ).catch((e) => logger.error('Error sending settled transaction email:', e));
        }
        const agentInfo = await getAgentEmailInfo(transaction.id);
        if (agentInfo) {
          const fxAmount   = transaction.foreignAmount ? `${transaction.currency || 'USD'} ${transaction.foreignAmount}` : null;
          const nairaStr   = transaction.nairaEquivalent ? `NGN ${transaction.nairaEquivalent}` : null;
          const amountDisplay = fxAmount && nairaStr ? `${fxAmount} (${nairaStr})` : fxAmount || nairaStr || '0';
          const appUrl   = process.env.APP_URL || '';
          const receiptUrl = `${appUrl}/transactions/${transaction.referenceNumber}?userId=${userId}`;
          await emailService.sendSettledTransactionEmail(
            transaction.type,
            agentInfo.email,
            agentInfo.firstName,
            {
              transactionId: transaction.referenceNumber,
              amountDisplay,
              receiptUrl,
              bankName:           settlement?.beneficiaryBank    || undefined,
              accountNumber:      settlement?.beneficiaryAccount || undefined,
              beneficiaryName:    settlement?.beneficiaryName    || undefined,
              beneficiaryAccount: settlement?.beneficiaryAccount || undefined,
            },
          ).catch((e) => logger.error('Error sending settled transaction email to agent:', e));
        }
      } catch (error) {
        logger.error('Error sending transaction completed notification:', error);
      }
    });

    eventBus.on(EventTypes.TRANSACTION_SUBMITTED, async (event: any) => {
      try {
        const { userId, transaction } = event;

        const template = NotificationTemplates.TRANSACTION_SUBMITTED({
          referenceNumber: transaction.referenceNumber,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });
      } catch (error) {
        logger.error('Error sending transaction submitted notification:', error);
      }
    });

    eventBus.on(EventTypes.TRANSACTION_CANCELLED, async (event: any) => {
      try {
        const { userId, transaction, reason } = event;

        const template = NotificationTemplates.TRANSACTION_CANCELLED({
          referenceNumber: transaction.referenceNumber,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl, reason },
          transactionId: transaction.id,
        });
      } catch (error) {
        logger.error('Error sending transaction cancelled notification:', error);
      }
    });
  }

  /**
   * Handle payment and settlement events
   */
  private handlePaymentEvents() {
    eventBus.on(EventTypes.DEPOSIT_INITIATED, async (event: any) => {
      try {
        const { userId, transaction, amount } = event;

        const template = NotificationTemplates.AWAITING_DEPOSIT({
          referenceNumber: transaction.referenceNumber,
          amount: amount?.toString() || '0',
          currency: 'NGN',
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl, transactionId: transaction.id, referenceNumber: transaction.referenceNumber },
          transactionId: transaction.id,
        });
      } catch (error) {
        logger.error('Error sending deposit initiated notification:', error);
      }
    });

    eventBus.on(EventTypes.DEPOSIT_CONFIRMED, async (event: any) => {
      try {
        const { userId, transaction, amount } = event;

        const template = NotificationTemplates.DEPOSIT_CONFIRMED({
          referenceNumber: transaction.referenceNumber,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl, transactionId: transaction.id, referenceNumber: transaction.referenceNumber },
          transactionId: transaction.id,
        });

        const user = await getUserEmailInfo(userId);
        if (user) {
          const amountStr = amount ? `NGN ${amount}` : transaction.nairaEquivalent ? `NGN ${transaction.nairaEquivalent}` : '';
          await emailService.sendDepositConfirmedEmail(user.email, user.firstName, transaction.referenceNumber, amountStr).catch((e) =>
            logger.error('Error sending deposit confirmed email:', e)
          );
        }
        const agent = await getAgentEmailInfo(transaction.id);
        if (agent) {
          const amountStr = amount ? `NGN ${amount}` : transaction.nairaEquivalent ? `NGN ${transaction.nairaEquivalent}` : '';
          await emailService.sendDepositConfirmedEmail(agent.email, agent.firstName, transaction.referenceNumber, amountStr, userId).catch((e) =>
            logger.error('Error sending deposit confirmed email to agent:', e)
          );
        }
      } catch (error) {
        logger.error('Error sending deposit confirmed notification:', error);
      }
    });

    // Note: CASH_PICKUP_ISSUED event not yet defined in EventTypes
    // Uncomment when event is added to EventTypes
    /*
    eventBus.on('cash.pickup.issued', async (event: any) => {
      try {
        const { userId, transaction, pickupCode, location } = event;

        const template = NotificationTemplates.CASH_PICKUP_READY({
          referenceNumber: transaction.referenceNumber,
          pickupCode,
          location,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });
      } catch (error) {
        logger.error('Error sending cash pickup notification:', error);
      }
    });
    */

    eventBus.on(EventTypes.PREPAID_CARD_APPROVED, async (event: any) => {
      try {
        const template = NotificationTemplates.PREPAID_CARD_APPROVED({
          referenceNumber: event.referenceNumber,
          pickupStation: event.pickupStationName,
        });
        await notificationService.sendNotification({
          userId: event.userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: event.transactionId,
        });
      } catch (error) {
        logger.error('Error sending prepaid card approved notification:', error);
      }
    });

    eventBus.on(EventTypes.PREPAID_CARD_REJECTED, async (event: any) => {
      try {
        const template = NotificationTemplates.PREPAID_CARD_REJECTED({
          referenceNumber: event.referenceNumber,
          reason: event.reason,
        });
        await notificationService.sendNotification({
          userId: event.userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: event.transactionId,
        });
      } catch (error) {
        logger.error('Error sending prepaid card rejected notification:', error);
      }
    });

    // Note: PREPAID_CARD_ISSUED event not yet defined in EventTypes
    // Uncomment when event is added to EventTypes
    /*
    eventBus.on('prepaid.card.issued', async (event: any) => {
      try {
        const { userId, transaction } = event;

        const template = NotificationTemplates.PREPAID_CARD_READY({
          referenceNumber: transaction.referenceNumber,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });
      } catch (error) {
        logger.error('Error sending prepaid card notification:', error);
      }
    });
    */
  }

  /**
   * Handle compliance events
   */
  private handleComplianceEvents() {
    const notifyInternalControl = async (payload: any) => {
      try {
        const { getDatabase } = require('../../../config/database');
        const prisma = getDatabase();

        const data = payload?.data || payload;
        const transactionId = data?.transactionId || payload?.transactionId || payload?.transaction?.id;
        const transactionRef = data?.referenceNumber || payload?.transaction?.referenceNumber || transactionId || 'N/A';
        const reason = data?.description || data?.reason || data?.flagType || 'Transaction flagged for compliance review';
        const severity = data?.severity || payload?.severity || 'HIGH';
        const flaggedBy = data?.flaggedBy || payload?.flaggedBy || 'Compliance Engine';
        const userId = data?.userId || payload?.userId;

        let customerName = '';
        let amountStr = '';
        let transactionType = '';
        let transactionDate: Date | null = null;

        if (transactionId) {
          const trx = await prisma.transaction.findFirst({
            where: {
              OR: [
                { id: transactionId },
                { referenceNumber: transactionId },
              ],
            },
            include: { user: { include: { profile: true } } },
          }).catch(() => null);

          if (trx) {
            const userProfile = trx.user?.profile;
            customerName = userProfile ? `${userProfile.firstName || ''} ${userProfile.lastName || ''}`.trim() : (trx.user?.email || '');
            amountStr = `${trx.currency || 'NGN'} ${Number(trx.nairaEquivalent || trx.foreignAmount || 0).toLocaleString()}`;
            transactionType = trx.type || '';
            transactionDate = trx.createdAt || null;
          }
        }

        if (!customerName && userId) {
          const u = await prisma.user.findUnique({
            where: { id: userId },
            include: { profile: true },
          }).catch(() => null);
          if (u) {
            customerName = u.profile ? `${u.profile.firstName || ''} ${u.profile.lastName || ''}`.trim() : (u.email || '');
          }
        }

        const recipients = await getComplianceAdminEmails();

        for (const recipient of recipients) {
          await emailService.sendFlaggedTransactionEscalationEmail(recipient, {
            transactionRef,
            reason,
            severity,
            amount: amountStr,
            customerName,
            flaggedBy,
            transactionType,
            transactionDate,
          }).catch((e) => logger.error('Failed to send flagged transaction escalation email to Internal Control:', { recipient, error: e?.message || e }));
        }
      } catch (err) {
        logger.error('Error handling Internal Control escalation email:', err);
      }
    };

    eventBus.on(EventTypes.AML_CHECK_COMPLETED, async (event: any) => {
      try {
        const { userId, transaction, status } = event;

        if (status === 'FLAGGED') {
          if (userId && transaction?.referenceNumber) {
            const template = NotificationTemplates.COMPLIANCE_REVIEW({
              referenceNumber: transaction.referenceNumber,
            });

            await notificationService.sendNotification({
              userId,
              type: NotificationType.PUSH,
              channel: NotificationChannel.ALL,
              priority: template.priority,
              title: template.title,
              body: template.body,
              data: { actionUrl: template.actionUrl },
              transactionId: transaction.id,
            }).catch(() => null);
          }

          await notifyInternalControl(event);
        }
      } catch (error) {
        logger.error('Error sending compliance notification:', error);
      }
    });

    eventBus.on(EventTypes.AML_FLAG_RAISED, async (event: any) => {
      try {
        const { userId, transaction, severity } = event;

        if (userId && transaction?.referenceNumber) {
          const template = NotificationTemplates.AML_FLAG_RAISED({
            referenceNumber: transaction.referenceNumber,
            severity: severity || 'HIGH',
          });

          await notificationService.sendNotification({
            userId,
            type: NotificationType.PUSH,
            channel: NotificationChannel.PUSH,
            priority: template.priority,
            title: template.title,
            body: template.body,
            data: { actionUrl: template.actionUrl },
            transactionId: transaction.id,
          }).catch(() => null);
        }

        await notifyInternalControl(event);
      } catch (error) {
        logger.error('Error sending AML flag notification:', error);
      }
    });

    eventBus.on(EventTypes.COMPLIANCE_REVIEW_REQUIRED, async (event: any) => {
      try {
        await notifyInternalControl(event);
      } catch (error) {
        logger.error('Error handling COMPLIANCE_REVIEW_REQUIRED event:', error);
      }
    });
  }

  /**
   * Handle document verification events
   */
  private handleDocumentEvents() {
    eventBus.on(EventTypes.DOCUMENT_VERIFIED, async (event: any) => {
      try {
        const { userId, agentId, transaction, documentType } = event;

        const template = NotificationTemplates.VERIFICATION_COMPLETED({
          referenceNumber: transaction.referenceNumber,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });

        if (agentId) {
          const agentInfo = await resolveAgentNotifyInfo(agentId);
          if (agentInfo) {
            await notificationService.sendNotification({
              userId: agentInfo.userId,
              type: NotificationType.PUSH,
              channel: NotificationChannel.ALL,
              priority: template.priority,
              title: template.title,
              body: template.body,
              data: { actionUrl: toAgentActionUrl(template.actionUrl) },
              transactionId: transaction.id,
            });
            await emailService
              .sendDocumentApprovedEmail(agentInfo.email, agentInfo.firstName, transaction.referenceNumber, documentType || 'document')
              .catch((e) => logger.error('Error sending document approved email to agent:', e));
          }
        }

        const user = await getUserEmailInfo(userId);
        if (user) {
          await emailService
            .sendDocumentApprovedEmail(user.email, user.firstName, transaction.referenceNumber, documentType || 'document')
            .catch((e) => logger.error('Error sending document approved email:', e));
        }
      } catch (error) {
        logger.error('Error sending document verified notification:', error);
      }
    });

    eventBus.on(EventTypes.DOCUMENT_REJECTED, async (event: any) => {
      try {
        const { userId, agentId, transaction, reason, documentType } = event;

        const template = NotificationTemplates.VERIFICATION_FAILED({
          referenceNumber: transaction.referenceNumber,
          reason,
        });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          transactionId: transaction.id,
        });

        if (agentId) {
          const agentInfo = await resolveAgentNotifyInfo(agentId);
          if (agentInfo) {
            await notificationService.sendNotification({
              userId: agentInfo.userId,
              type: NotificationType.PUSH,
              channel: NotificationChannel.ALL,
              priority: template.priority,
              title: template.title,
              body: template.body,
              data: { actionUrl: toAgentActionUrl(template.actionUrl) },
              transactionId: transaction.id,
            });
            await emailService
              .sendDocumentRejectedEmail(agentInfo.email, agentInfo.firstName, transaction.referenceNumber, documentType || 'document', reason || '')
              .catch((e) => logger.error('Error sending document rejected email to agent:', e));
          }
        }

        const user = await getUserEmailInfo(userId);
        if (user) {
          await emailService
            .sendDocumentRejectedEmail(user.email, user.firstName, transaction.referenceNumber, documentType || "document", reason || "")
            .catch((e) => logger.error("Error sending document rejected email:", e));
        }
      } catch (error) {
        logger.error("Error sending document rejected notification:", error);
      }
    });

    eventBus.on(EventTypes.DOCUMENT_MORE_INFO_REQUESTED, async (event: any) => {
      try {
        const { userId, agentId, transaction, documentType, comment } = event;

        const notifBody = "More information is required for your " + (documentType || "document") + " on transaction " + transaction.referenceNumber + ".";

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: NotificationPriority.HIGH,
          title: "Additional Information Required",
          body: notifBody,
          data: { actionUrl: `transactions/detail/${transaction.referenceNumber}`, transactionId: transaction.id, referenceNumber: transaction.referenceNumber },
          transactionId: transaction.id,
        });

        if (agentId) {
          const agentInfo = await resolveAgentNotifyInfo(agentId);
          if (agentInfo) {
            await notificationService.sendNotification({
              userId: agentInfo.userId,
              type: NotificationType.PUSH,
              channel: NotificationChannel.ALL,
              priority: NotificationPriority.HIGH,
              title: "Additional Information Required",
              body: notifBody,
              data: { actionUrl: `agent/transactions/detail/${transaction.referenceNumber}`, transactionId: transaction.id, referenceNumber: transaction.referenceNumber },
              transactionId: transaction.id,
            });
            await emailService
              .sendDocumentResubmissionEmail(agentInfo.email, agentInfo.firstName, transaction.referenceNumber, documentType || 'document', comment || '')
              .catch((e) => logger.error('Error sending document resubmission email to agent:', e));
          }
        }

        const user = await getUserEmailInfo(userId);
        if (user) {
          await emailService
            .sendDocumentResubmissionEmail(user.email, user.firstName, transaction.referenceNumber, documentType || "document", comment || "")
            .catch((e) => logger.error("Error sending document resubmission email:", e));
        }
      } catch (error) {
        logger.error("Error sending document more info requested notification:", error);
      }
    });

    eventBus.on(EventTypes.TRANSACTION_UPDATED, async (event: any) => {
      try {
        const { userId, agentId, transaction, status } = event;
        if (status !== "VERIFICATION_COMPLETED") return;

        const va = await prisma.virtualAccount.findFirst({
          where: { transactionId: transaction.id },
          select: { accountNumber: true, bankName: true, accountName: true },
        });

        const paymentBody = va
          ? "Your documents have been verified. Please make payment to " + va.bankName + " - " + va.accountNumber + " (" + va.accountName + ") for transaction " + transaction.referenceNumber + "."
          : "Your documents have been verified for transaction " + transaction.referenceNumber + ". Please proceed with payment.";

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: NotificationPriority.HIGH,
          title: "Documents Verified - Payment Required",
          body: paymentBody,
          data: { actionUrl: "/transactions/" + transaction.id },
          transactionId: transaction.id,
        });

        if (agentId) {
          const agentInfo = await resolveAgentNotifyInfo(agentId);
          if (agentInfo) {
            await notificationService.sendNotification({
              userId: agentInfo.userId,
              type: NotificationType.PUSH,
              channel: NotificationChannel.ALL,
              priority: NotificationPriority.HIGH,
              title: "Documents Verified - Payment Required",
              body: paymentBody,
              data: { actionUrl: "/agent/transactions/" + transaction.id },
              transactionId: transaction.id,
            });
          }
        }

        const user = await getUserEmailInfo(userId);
        if (user && va) {
          await emailService
            .sendPaymentDetailsEmail(
              user.email,
              user.firstName,
              transaction.referenceNumber,
              transaction.amount ? transaction.amount.toString() : "",
              transaction.currency || "",
              va,
            )
            .catch((e) => logger.error("Error sending payment details email:", e));
        }
      } catch (error) {
        logger.error("Error sending verification completed notification:", error);
      }
    });
  }

  /**
   * Handle security events
   */
  private handleSecurityEvents() {
    eventBus.on(EventTypes.USER_SUSPENDED, async (event: any) => {
      try {
        const { userId, reason } = event;

        const template = NotificationTemplates.ACCOUNT_SUSPENDED({ reason });

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
          skipPreferenceCheck: true,
        });

        const user = await getUserEmailInfo(userId);
        if (user) {
          await emailService.sendAccountSuspendedEmail(user.email, user.firstName, reason || 'Policy violation').catch((e) =>
            logger.error('Error sending account suspended email:', e)
          );
        }
      } catch (error) {
        logger.error('Error sending account suspended notification:', error);
      }
    });

    eventBus.on(EventTypes.USER_ACTIVATED, async (event: any) => {
      try {
        const { userId } = event;

        const template = NotificationTemplates.ACCOUNT_ACTIVATED();

        await notificationService.sendNotification({
          userId,
          type: NotificationType.PUSH,
          channel: NotificationChannel.ALL,
          priority: template.priority,
          title: template.title,
          body: template.body,
          data: { actionUrl: template.actionUrl },
        });

        const user = await getUserEmailInfo(userId);
        if (user) {
          await emailService.sendAccountActivatedEmail(user.email, user.firstName).catch((e) =>
            logger.error('Error sending account activated email:', e)
          );
        }
      } catch (error) {
        logger.error('Error sending account activated notification:', error);
      }
    });
  }

  /**
   * Handle ticket events
   */
  private handleTicketEvents() {
    // Ticket events can be added here when the ticket system events are implemented
  }

  /**
   * Handle admin events
   */
  private handleAdminEvents() {
    eventBus.on(EventTypes.ADMIN_ACTION_PERFORMED, async (event: any) => {
      try {
        const { actionType, resourceType, resourceId, adminId } = event;

        // Notify relevant admins about critical actions
        // This is a placeholder - implement based on your admin notification requirements
        logger.info(`Admin action performed: ${actionType} on ${resourceType}:${resourceId}`);
      } catch (error) {
        logger.error('Error handling admin action event:', error);
      }
    });

    eventBus.on(EventTypes.ADMIN_REVIEW_REQUIRED, async (event: any) => {
      try {
        const payload = event.data || event;
        let { adminIds = [], transactionId, transaction } = payload;

        const { getDatabase } = require('../../../config/database');
        const prisma = getDatabase();

        // If transaction is not provided, fetch it
        if (!transaction && transactionId) {
          transaction = await prisma.transaction.findUnique({
            where: { id: transactionId },
            include: {
              user: { include: { profile: true } },
              currentWorkflowStage: {
                include: { assignees: true }
              }
            }
          });
        }

        if (!transaction) {
          logger.warn('ADMIN_REVIEW_REQUIRED: Transaction not found');
          return;
        }

        // If adminIds is empty, try to get them from the current workflow stage or fallback
        if (adminIds.length === 0) {
          if (transaction.currentWorkflowStage?.assignees?.length > 0) {
            adminIds = transaction.currentWorkflowStage.assignees.map((a: any) => a.adminId);
          } else {
            // Fallback: get all admins with SUPER_ADMIN role or a default role
            const fallbackAdmins = await prisma.adminUser.findMany({
              where: {
                OR: [
                  { role: { name: 'SUPER_ADMIN' } },
                  { role: { name: 'OPERATIONS' } }
                ]
              },
              select: { id: true }
            });
            adminIds = fallbackAdmins.map((a: any) => a.id);
          }
        }

        if (adminIds.length === 0) {
          logger.warn('ADMIN_REVIEW_REQUIRED: No admins found to notify');
          return;
        }

        const template = NotificationTemplates.NEW_TRANSACTION_ADMIN({
          referenceNumber: transaction.referenceNumber,
          amount: String(transaction.nairaEquivalent || transaction.foreignAmount || 0),
          type: String(transaction.type || ""),
          customerName: transaction.customerName || (transaction.user?.profile ? `${transaction.user.profile.firstName} ${transaction.user.profile.lastName}` : 'Customer'),
        });

        const targetAdmins = await prisma.adminUser.findMany({
          where: { id: { in: adminIds }, isActive: true },
          select: { id: true, email: true, fullName: true },
        });

        for (const admin of targetAdmins) {
          await notificationService.sendNotification({
            userId: admin.id,
            type: NotificationType.IN_APP,
            channel: NotificationChannel.ALL,
            priority: template.priority,
            title: template.title,
            body: template.body,
            data: { 
              actionUrl: template.actionUrl, 
              transactionId: transaction.id,
              reference: transaction.referenceNumber 
            },
            transactionId: transaction.id,
          });

          if (admin.email) {
            await emailService
              .sendAdminTransactionActivityEmail(admin.email, admin.fullName, {
                transactionRef: transaction.referenceNumber,
                activityType: 'Transaction Review Required',
                amount: String(transaction.nairaEquivalent || transaction.foreignAmount || 0),
                customerName: transaction.customerName || 'Customer',
                details: `Transaction ${transaction.referenceNumber} requires administrative review.`,
              })
              .catch((e) => logger.error('Error sending admin transaction activity email:', e));
          }
        }
        logger.info(`Admin review notifications and emails sent for transaction ${transaction.id} to ${targetAdmins.length} admins`);
      } catch (error) {
        logger.error('Error sending admin review required notifications:', error);
      }
    });

    // Handle User creation notification
    eventBus.on(EventTypes.USER_CREATED, async (event: any) => {
      try {
        const { userId, name, email, role } = event;
        logger.info(`User created notification triggered for ${name || email}`);
        if (userId) {
          const template = NotificationTemplates.USER_CREATED({ name: name || email || 'User', email: email || '', role });
          await notificationService.sendNotification({
            userId,
            type: NotificationType.IN_APP,
            channel: NotificationChannel.IN_APP,
            priority: template.priority,
            title: template.title,
            body: template.body,
          }).catch((e) => logger.warn('Failed to send user creation in-app notification:', e));
        }
      } catch (error) {
        logger.error('Error handling USER_CREATED event:', error);
      }
    });

    // Handle Branch creation notification
    eventBus.on(EventTypes.BRANCH_CREATED, async (event: any) => {
      try {
        const { branchName, state } = event;
        logger.info(`Branch created notification triggered for ${branchName}`);
      } catch (error) {
        logger.error('Error handling BRANCH_CREATED event:', error);
      }
    });

    // Handle Agent creation notification
    eventBus.on(EventTypes.AGENT_CREATED, async (event: any) => {
      try {
        const { name, email } = event;
        logger.info(`Agent created notification triggered for ${name} (${email})`);
      } catch (error) {
        logger.error('Error handling AGENT_CREATED event:', error);
      }
    });

    // Handle Role creation notification
    eventBus.on(EventTypes.ROLE_CREATED, async (event: any) => {
      try {
        const { name, createdById } = event;
        logger.info(`Role created notification triggered for ${name}`);
        if (createdById) {
          const template = NotificationTemplates.ROLE_CREATED({ name });
          await notificationService.sendNotification({
            userId: createdById,
            type: NotificationType.IN_APP,
            channel: NotificationChannel.IN_APP,
            priority: template.priority,
            title: template.title,
            body: template.body,
          }).catch((e) => logger.warn('Failed to send role creation notification:', e));
        }
      } catch (error) {
        logger.error('Error handling ROLE_CREATED event:', error);
      }
    });

    // Handle Department creation notification
    eventBus.on(EventTypes.DEPARTMENT_CREATED, async (event: any) => {
      try {
        const { name, createdById } = event;
        logger.info(`Department created notification triggered for ${name}`);
        if (createdById) {
          const template = NotificationTemplates.DEPARTMENT_CREATED({ name });
          await notificationService.sendNotification({
            userId: createdById,
            type: NotificationType.IN_APP,
            channel: NotificationChannel.IN_APP,
            priority: template.priority,
            title: template.title,
            body: template.body,
          }).catch((e) => logger.warn('Failed to send department creation notification:', e));
        }
      } catch (error) {
        logger.error('Error handling DEPARTMENT_CREATED event:', error);
      }
    });
  }

  /**
   * FX Inventory: cash disbursement (Admin -> Agent) and cash lodgment (Agent -> Admin) events.
   */
  private handleFxInventoryEvents() {
    const notifyAdmin = async (adminId: string | null | undefined, title: string, body: string) => {
      if (!adminId) return;
      const admin = await prisma.adminUser.findUnique({ where: { id: adminId }, select: { id: true, email: true } }).catch(() => null);
      if (!admin) return;
      await notificationService.sendNotification({
        userId: admin.id,
        type: NotificationType.IN_APP,
        channel: NotificationChannel.IN_APP,
        priority: NotificationPriority.NORMAL,
        title,
        body,
      }).catch((e) => logger.warn('Failed to send FX inventory in-app notification to admin:', e));
      if (admin.email) {
        await emailService.sendEmail({ to: admin.email, subject: title, text: body }).catch((e) =>
          logger.warn('Failed to send FX inventory email to admin:', e)
        );
      }
    };

    const notifyAgent = async (agentId: string | null | undefined, title: string, body: string) => {
      if (!agentId) return;
      const info = await resolveAgentNotifyInfo(agentId);
      if (!info) return;
      await notificationService.sendNotification({
        userId: info.userId,
        type: NotificationType.IN_APP,
        channel: NotificationChannel.ALL,
        priority: NotificationPriority.NORMAL,
        title,
        body,
      }).catch((e) => logger.warn('Failed to send FX inventory notification to agent:', e));
      if (info.email) {
        await emailService.sendEmail({ to: info.email, subject: title, text: body }).catch((e) =>
          logger.warn('Failed to send FX inventory email to agent:', e)
        );
      }
    };

    eventBus.on(EventTypes.FX_DISBURSEMENT_REVIEW_REQUIRED, async (event: any) => {
      try {
        const { disbursementId, adminIds = [] } = event;
        for (const adminId of adminIds) {
          await notifyAdmin(
            adminId,
            'Cash Disbursement Awaiting Your Approval',
            `A cash disbursement request (${disbursementId}) requires your approval.`
          );
        }
      } catch (error) {
        logger.error('Error handling FX_DISBURSEMENT_REVIEW_REQUIRED event:', error);
      }
    });

    eventBus.on(EventTypes.FX_DISBURSEMENT_APPROVED, async (event: any) => {
      try {
        const { disbursementId, agentId, initiatedBy, approvedBy } = event;
        const body = `Cash disbursement (${disbursementId}) was approved and balances have been updated.`;
        await notifyAdmin(initiatedBy, 'Cash Disbursement Approved', body);
        if (approvedBy && approvedBy !== initiatedBy) {
          await notifyAdmin(approvedBy, 'Cash Disbursement Approved', body);
        }
        await notifyAgent(agentId, 'Cash Disbursement Completed', body);
      } catch (error) {
        logger.error('Error handling FX_DISBURSEMENT_APPROVED event:', error);
      }
    });

    eventBus.on(EventTypes.FX_DISBURSEMENT_RECEIPT_CONFIRMED, async (event: any) => {
      try {
        const { disbursementId, initiatedBy, approvedBy } = event;
        const body = `The agent has confirmed receipt of cash disbursement (${disbursementId}). Balances have been updated and it is now marked Completed.`;
        await notifyAdmin(initiatedBy, 'Cash Disbursement Completed', body);
        if (approvedBy && approvedBy !== initiatedBy) {
          await notifyAdmin(approvedBy, 'Cash Disbursement Completed', body);
        }
      } catch (error) {
        logger.error('Error handling FX_DISBURSEMENT_RECEIPT_CONFIRMED event:', error);
      }
    });

    eventBus.on(EventTypes.FX_DISBURSEMENT_RECEIPT_REJECTED, async (event: any) => {
      try {
        const { disbursementId, initiatedBy, approvedBy, reason } = event;
        const body = `The agent disputed receipt of cash disbursement (${disbursementId}). Reason: ${reason}. It remains awaiting the agent's confirmation.`;
        await notifyAdmin(initiatedBy, 'Cash Disbursement Receipt Rejected by Agent', body);
        if (approvedBy && approvedBy !== initiatedBy) {
          await notifyAdmin(approvedBy, 'Cash Disbursement Receipt Rejected by Agent', body);
        }
      } catch (error) {
        logger.error('Error handling FX_DISBURSEMENT_RECEIPT_REJECTED event:', error);
      }
    });

    eventBus.on(EventTypes.FX_DISBURSEMENT_REJECTED, async (event: any) => {
      try {
        const { disbursementId, agentId, initiatedBy, reason } = event;
        const suffix = reason ? ` Reason: ${reason}` : '';
        await notifyAdmin(initiatedBy, 'Cash Disbursement Rejected', `Your cash disbursement request (${disbursementId}) was rejected.${suffix}`);
        await notifyAgent(agentId, 'Cash Disbursement Rejected', `A cash disbursement (${disbursementId}) intended for you was rejected.${suffix}`);
      } catch (error) {
        logger.error('Error handling FX_DISBURSEMENT_REJECTED event:', error);
      }
    });

    eventBus.on(EventTypes.FX_LODGMENT_SUBMITTED, async (event: any) => {
      try {
        const { lodgmentId, currency, amount } = event;
        const recipients = await getComplianceAdminEmails();
        for (const email of recipients) {
          await emailService.sendEmail({
            to: email,
            subject: 'Cash Lodgment Pending Verification',
            text: `An agent has submitted a cash lodgment (${lodgmentId}) of ${currency} ${amount} for verification.`,
          }).catch((e) => logger.warn('Failed to send FX lodgment submitted email:', e));
        }
      } catch (error) {
        logger.error('Error handling FX_LODGMENT_SUBMITTED event:', error);
      }
    });

    eventBus.on(EventTypes.FX_LODGMENT_CONFIRMED, async (event: any) => {
      try {
        const { lodgmentId, agentId, varianceAmount } = event;
        const varianceNote = varianceAmount && Number(varianceAmount) !== 0
          ? ` A variance of ${varianceAmount} was recorded against your stated amount.`
          : '';
        await notifyAgent(agentId, 'Cash Lodgment Confirmed', `Your cash lodgment (${lodgmentId}) has been confirmed.${varianceNote}`);
      } catch (error) {
        logger.error('Error handling FX_LODGMENT_CONFIRMED event:', error);
      }
    });

    eventBus.on(EventTypes.FX_LODGMENT_REJECTED, async (event: any) => {
      try {
        const { lodgmentId, agentId, reason } = event;
        const suffix = reason ? ` Reason: ${reason}` : '';
        await notifyAgent(agentId, 'Cash Lodgment Rejected', `Your cash lodgment (${lodgmentId}) was rejected.${suffix}`);
      } catch (error) {
        logger.error('Error handling FX_LODGMENT_REJECTED event:', error);
      }
    });
  }
}

export default new NotificationHandler();
