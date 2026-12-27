CREATE TABLE "announcement_images" (
	"announcementId" uuid PRIMARY KEY NOT NULL,
	"contentType" varchar(50) NOT NULL,
	"data" "bytea" NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "announcement_images" ADD CONSTRAINT "FK_announcement_images_announcement" FOREIGN KEY ("announcementId") REFERENCES "public"."announcements"("id") ON DELETE cascade ON UPDATE no action;