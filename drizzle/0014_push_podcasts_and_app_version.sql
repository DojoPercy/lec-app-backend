ALTER TABLE "push_tokens" ADD COLUMN "appVersion" varchar(20);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "notifyPodcasts" boolean DEFAULT true NOT NULL;