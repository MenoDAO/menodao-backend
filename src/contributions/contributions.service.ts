import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
  forwardRef,
  Inject,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BlockchainService } from '../blockchain/blockchain.service';
import {
  PaymentService,
  PaymentCallbackData,
  StkCallbackProof,
} from '../payments/payment.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { PackageTier, PaymentFrequency, PaymentStatus } from '@prisma/client';

@Injectable()
export class ContributionsService {
  private readonly logger = new Logger(ContributionsService.name);

  constructor(
    private prisma: PrismaService,
    private blockchainService: BlockchainService,
    private paymentService: PaymentService,
    @Inject(forwardRef(() => SubscriptionsService))
    private subscriptionsService: SubscriptionsService,
  ) {}

  /**
   * Initiate a contribution payment via M-Pesa STK Push
   */
  async initiatePayment(
    memberId: string,
    amount: number,
    paymentMethod: string,
    phoneNumber?: string,
    isUpgrade?: boolean,
    newTier?: string,
    paymentFrequency?: PaymentFrequency,
    expectedCharge?: { tier: PackageTier; amount: number; allowMonthlyToAnnual?: boolean },
    stkSource: 'WEB' | 'WHATSAPP' = 'WEB',
    botQuote?: { id: string; attempt: string },
  ) {
    // Verify member exists and has subscription
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      include: { subscription: true },
    });

    if (!member) {
      throw new BadRequestException('Member not found');
    }

    // For first-time subscriptions, subscription should exist but be inactive
    // For upgrades, subscription should exist and be active
    // Both cases should be allowed to proceed with payment
    if (!member.subscription) {
      this.logger.error(
        `Payment attempted without subscription for member ${memberId}`,
      );
      throw new BadRequestException(
        'Please subscribe to a package first. If you just selected a package, please try again in a moment.',
      );
    }

    this.logger.log(
      `Payment initiated for member ${memberId}, subscription: ${member.subscription.tier}, active: ${member.subscription.isActive}`,
    );

    // Use member's phone if not provided
    const paymentPhone = phoneNumber || member.phoneNumber;
    if (!paymentPhone) {
      throw new BadRequestException(
        'Phone number is required for M-Pesa payment',
      );
    }

    const normalizedFrequency =
      paymentFrequency || member.subscription.paymentFrequency || 'MONTHLY';
    const normalizedNewTier = newTier as PackageTier | undefined;
    let actualAmount = amount;

    if (isUpgrade && normalizedNewTier) {
      // Recalculate upgrade amount on the server to avoid client-side mismatch.
      const upgradeInfo = await this.subscriptionsService.upgrade(
        memberId,
        normalizedNewTier,
      );
      actualAmount = upgradeInfo.paymentAmount;
    } else {
      // Resolve charge from backend package pricing by selected frequency.
      const packages = this.subscriptionsService.getPackages();
      const memberPackage = packages.find(
        (p) => p.tier === member.subscription?.tier,
      );
      actualAmount =
        normalizedFrequency === 'ANNUAL'
          ? (memberPackage?.actualAnnualCharge ?? amount)
          : (memberPackage?.actualMonthlyCharge ?? amount);
    }

    this.logger.log(
      `Payment for ${member.subscription.tier} (${normalizedFrequency}): display=${amount}, actual=${actualAmount}`,
    );

    if (expectedCharge) {
      const annualSwitch =
        expectedCharge.allowMonthlyToAnnual &&
        member.subscription.isActive &&
        member.subscription.paymentFrequency === 'MONTHLY' &&
        normalizedFrequency === 'ANNUAL';
      if (
        member.subscription.tier !== expectedCharge.tier ||
        (!annualSwitch && member.subscription.paymentFrequency !== normalizedFrequency) ||
        actualAmount !== expectedCharge.amount
      ) {
        throw new BadRequestException('The membership quote has changed.');
      }
      await this.subscriptionsService.checkPaymentFrequencyRestriction(
        memberId,
        normalizedFrequency,
        annualSwitch ? { annualPaymentsOnly: true } : undefined,
      );
    }

    // Validate amount (use minimum 1 for dev environment)
    if (actualAmount < 1) {
      throw new BadRequestException('Minimum contribution is KES 1');
    }

    if (actualAmount > 100000) {
      throw new BadRequestException('Maximum contribution is KES 100,000');
    }

    const purchasedTier =
      isUpgrade && normalizedNewTier
        ? normalizedNewTier
        : member.subscription.tier;
    const purchasedPlan = this.subscriptionsService
      .getPackages()
      .find((plan) => plan.tier === purchasedTier);
    if (!purchasedPlan)
      throw new BadRequestException('Membership plan was not found.');
    const contribution = await this.prisma.contribution.create({
      data: {
        memberId,
        amount: actualAmount,
        month: new Date(),
        paymentMethod: 'MPESA',
        paymentFrequency: normalizedFrequency,
        status: PaymentStatus.PENDING,
        metadata: {
          ...(isUpgrade && normalizedNewTier
            ? { isUpgrade: true, newTier: normalizedNewTier }
            : {}),
          stkSource,
          ...(botQuote ? { botQuoteId: botQuote.id, botQuoteAttempt: botQuote.attempt } : {}),
          purchasedTier,
          purchasedMonthlyAmount: purchasedPlan.monthlyPrice,
          purchasedAnnualCap: purchasedPlan.annualCap,
          paymentFrequency: normalizedFrequency,
          displayAmount: amount,
          chargedAmount: actualAmount,
        },
      },
    });

    // Log for debugging
    if (isUpgrade) {
      this.logger.log(
        `[UPGRADE] Created upgrade contribution ${contribution.id} with metadata: ${JSON.stringify(contribution.metadata)}`,
      );
      this.logger.log(`[UPGRADE] Target tier: ${newTier}, Member: ${memberId}`);
    }

    // Initiate M-Pesa STK Push with actual charge amount
    const paymentResult = await this.paymentService.initiateSTKPush(
      memberId,
      paymentPhone,
      actualAmount, // Use actual (dev) amount for payment
      contribution.id,
      isUpgrade
        ? `MenoDAO Upgrade to ${normalizedNewTier}`
        : `MenoDAO ${member.subscription.tier} Contribution`,
    );

    if (!paymentResult.success) {
      await this.prisma.contribution.updateMany({
        where: { id: contribution.id, status: PaymentStatus.PENDING },
        data: { status: PaymentStatus.FAILED },
      });

      throw new BadRequestException(
        paymentResult.error || 'Payment initiation failed',
      );
    }

    this.logger.log(
      `Payment initiated for member ${memberId}, contribution ${contribution.id}${isUpgrade ? ` (upgrade to ${newTier})` : ''}`,
    );

    return {
      contributionId: contribution.id,
      amount: actualAmount,
      displayAmount: amount,
      paymentFrequency: normalizedFrequency,
      paymentMethod: 'MPESA',
      status: 'PENDING',
      reference: paymentResult.reference,
      checkoutRequestId: paymentResult.checkoutRequestId,
      message:
        'Please check your phone and enter M-Pesa PIN to complete payment',
    };
  }

  /**
   * Confirm payment after callback from payment provider
   */
  async confirmPayment(contributionId: string, paymentRef: string) {
    const contribution = await this.prisma.contribution.findUnique({
      where: { id: contributionId },
      include: { member: true },
    });

    if (!contribution) {
      throw new NotFoundException('Contribution not found');
    }

    // Record on blockchain
    let txHash: string | null = null;
    try {
      txHash = await this.blockchainService.recordContribution(
        contribution.memberId,
        contribution.amount,
      );
    } catch (error) {
      console.error('Blockchain recording failed:', error);
    }

    // Update contribution
    const updated = await this.prisma.contribution.update({
      where: { id: contributionId },
      data: {
        status: PaymentStatus.COMPLETED,
        paymentRef,
        txHash,
      },
    });

    return updated;
  }

  /**
   * Get contribution summary for a member
   */
  async getSummary(memberId: string) {
    const contributions = await this.prisma.contribution.findMany({
      where: { memberId, status: PaymentStatus.COMPLETED },
    });

    const totalContributed = contributions.reduce(
      (sum, c) => sum + c.amount,
      0,
    );
    const monthsContributed = contributions.length;

    return {
      totalContributed,
      monthsContributed,
      recentContributions: contributions.slice(0, 5),
    };
  }

  /**
   * Validate payment request (called before payment is processed)
   */
  async validatePayment(payload: PaymentCallbackData) {
    this.logger.log('Payment validation request received');
    return this.paymentService.validatePayment(payload);
  }

  /**
   * Handle payment callback/confirmation
   */
  async handlePaymentCallback(
    payload: PaymentCallbackData,
    proof?: StkCallbackProof,
  ) {
    this.logger.log('Payment callback received');

    const result = await this.paymentService.processCallback(payload, proof);

    if (result.contributionId) {
      try {
        const contribution = await this.prisma.contribution.findUnique({
          where: { id: result.contributionId },
        });
        if (contribution && !contribution.txHash) {
          const txHash = await this.blockchainService.recordContribution(
            contribution.memberId,
            contribution.amount,
          );
          if (txHash) {
            await this.prisma.contribution.update({
              where: { id: contribution.id },
              data: { txHash },
            });
          }
        }
      } catch (error) {
        this.logger.error(
          `Post-payment ledger recording failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return {
      success: result.success,
      message: result.message,
      retryable: result.retryable,
    };
  }

  /**
   * Check payment status for a contribution
   */
  async checkPaymentStatus(contributionId: string, memberId: string) {
    const contribution = await this.prisma.contribution.findFirst({
      where: { id: contributionId, memberId },
    });

    if (!contribution) {
      throw new NotFoundException('Contribution not found');
    }

    return {
      contributionId: contribution.id,
      status: contribution.status,
      amount: contribution.amount,
      paymentRef: contribution.paymentRef,
      txHash: contribution.txHash,
      createdAt: contribution.createdAt,
      updatedAt: contribution.updatedAt,
    };
  }

  /**
   * Legacy webhook handler (kept for backward compatibility)
   */
  async handlePaymentWebhook(payload: any) {
    return this.handlePaymentCallback(payload);
  }
}
