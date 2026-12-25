-- Old rows hold plain 4-digit codes that the 6-digit check never accepted.
DELETE FROM "password_resets";--> statement-breakpoint
CREATE TABLE "auth_throttle" (
	"key" varchar(320) PRIMARY KEY NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"windowStart" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "password_resets" ALTER COLUMN "code" SET DATA TYPE varchar(64);--> statement-breakpoint
ALTER TABLE "password_resets" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_password_resets_email" ON "password_resets" USING btree ("email");