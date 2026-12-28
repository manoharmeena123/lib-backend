-- Platform-wide settings owned by the super admin (separate from library_settings).
ALTER TYPE "AuditAction" ADD VALUE 'PLATFORM_SETTING_CHANGE';

CREATE TABLE "platform_settings" (
    "id" TEXT NOT NULL,
    "subscriptionExpiryAlertDays" INTEGER[] DEFAULT ARRAY[7, 3, 2, 1]::INTEGER[],
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("id")
);
