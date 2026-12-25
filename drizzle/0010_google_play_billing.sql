ALTER TABLE "exams" ADD COLUMN "googlePlayProductId" varchar(100);--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "purchaseToken" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "finalizedAt" timestamp;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "UQ_payments_purchase_token" UNIQUE("purchaseToken");