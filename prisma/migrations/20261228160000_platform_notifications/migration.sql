-- Platform-level alerts about library subscriptions (super admin only).
ALTER TYPE "NotificationType" ADD VALUE 'SUBSCRIPTION_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE 'SUBSCRIPTION_EXPIRING';
ALTER TYPE "NotificationType" ADD VALUE 'SUBSCRIPTION_EXPIRED';
