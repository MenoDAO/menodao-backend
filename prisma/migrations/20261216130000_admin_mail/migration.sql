-- AlterTable
ALTER TABLE "AdminUser" ALTER COLUMN "role" SET DEFAULT 'CUSTOMER_SERVICE';

-- CreateTable
CREATE TABLE "Mailbox" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "Mailbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MailboxAlias" (
    "id" TEXT NOT NULL,
    "mailboxId" TEXT NOT NULL,
    "canonical" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "MailboxAlias_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MailboxMembership" (
    "mailboxId" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "canRead" BOOLEAN NOT NULL DEFAULT false,
    "canSend" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "MailboxMembership_pkey" PRIMARY KEY ("mailboxId","adminId")
);

-- CreateTable
CREATE TABLE "NotificationDestination" (
    "mailboxId" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3),
    "enabled" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "NotificationDestination_pkey" PRIMARY KEY ("mailboxId")
);

-- CreateTable
CREATE TABLE "MailMessage" (
    "id" TEXT NOT NULL,
    "mailboxId" TEXT NOT NULL,
    "receiptId" TEXT,
    "receiptMetadata" JSONB,
    "rfcMessageId" TEXT,
    "threadId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "folder" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "sender" TEXT NOT NULL,
    "recipients" TEXT[],
    "deliveryAliases" TEXT[],
    "subject" TEXT NOT NULL,
    "replyTo" TEXT,
    "rawKey" TEXT NOT NULL,
    "bodyKey" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,

    CONSTRAINT "MailMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MailRead" (
    "messageId" TEXT NOT NULL,
    "adminId" TEXT NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MailRead_pkey" PRIMARY KEY ("messageId","adminId")
);

-- CreateTable
CREATE TABLE "MailAttachment" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mediaType" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "key" TEXT,
    "scan" TEXT NOT NULL,

    CONSTRAINT "MailAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MailOutbox" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "actorId" TEXT,
    "kind" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "providerMessageId" TEXT,
    "deliveryOutcome" TEXT,
    "destinationVerifiedAt" TIMESTAMP(3),

    CONSTRAINT "MailOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MailboxAlias_canonical_key" ON "MailboxAlias"("canonical");

-- CreateIndex
CREATE INDEX "MailboxAlias_mailboxId_idx" ON "MailboxAlias"("mailboxId");

-- CreateIndex
CREATE INDEX "MailboxMembership_adminId_idx" ON "MailboxMembership"("adminId");

-- CreateIndex
CREATE INDEX "MailMessage_mailboxId_folder_receivedAt_id_idx" ON "MailMessage"("mailboxId", "folder", "receivedAt", "id");

-- CreateIndex
CREATE INDEX "MailMessage_mailboxId_threadId_receivedAt_idx" ON "MailMessage"("mailboxId", "threadId", "receivedAt");

-- CreateIndex
CREATE INDEX "MailMessage_mailboxId_rfcMessageId_idx" ON "MailMessage"("mailboxId", "rfcMessageId");

-- CreateIndex
CREATE INDEX "MailMessage_expiresAt_idx" ON "MailMessage"("expiresAt");

-- CreateIndex
CREATE INDEX "MailMessage_rawKey_idx" ON "MailMessage"("rawKey");

-- CreateIndex
CREATE UNIQUE INDEX "MailMessage_mailboxId_receiptId_key" ON "MailMessage"("mailboxId", "receiptId");

-- CreateIndex
CREATE INDEX "MailAttachment_messageId_idx" ON "MailAttachment"("messageId");

-- CreateIndex
CREATE INDEX "MailOutbox_state_nextAttemptAt_idx" ON "MailOutbox"("state", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "MailOutbox_messageId_idx" ON "MailOutbox"("messageId");

-- CreateIndex
CREATE INDEX "MailOutbox_providerMessageId_idx" ON "MailOutbox"("providerMessageId");

-- AddForeignKey
ALTER TABLE "MailboxAlias" ADD CONSTRAINT "MailboxAlias_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "Mailbox"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailboxMembership" ADD CONSTRAINT "MailboxMembership_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "Mailbox"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailboxMembership" ADD CONSTRAINT "MailboxMembership_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationDestination" ADD CONSTRAINT "NotificationDestination_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "Mailbox"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailMessage" ADD CONSTRAINT "MailMessage_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "Mailbox"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailRead" ADD CONSTRAINT "MailRead_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "MailMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailRead" ADD CONSTRAINT "MailRead_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailAttachment" ADD CONSTRAINT "MailAttachment_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "MailMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MailOutbox" ADD CONSTRAINT "MailOutbox_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "MailMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A mailbox can only have one default alias, including concurrent updates.
CREATE UNIQUE INDEX "MailboxAlias_one_default_per_mailbox" ON "MailboxAlias"("mailboxId") WHERE "isDefault";
