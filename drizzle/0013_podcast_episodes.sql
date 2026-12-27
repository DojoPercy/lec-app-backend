CREATE TABLE "podcast_episodes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"feed" varchar(20) NOT NULL,
	"guid" varchar(200) NOT NULL,
	"title" varchar(300) NOT NULL,
	"description" text,
	"audioUrl" varchar(600) NOT NULL,
	"imageUrl" varchar(600),
	"durationSec" integer,
	"sizeBytes" integer,
	"publishedAt" timestamp NOT NULL,
	"isHidden" boolean DEFAULT false NOT NULL,
	"createdAt" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "UQ_podcast_episodes_feed_guid" UNIQUE("feed","guid")
);
--> statement-breakpoint
CREATE INDEX "idx_podcast_episodes_feed_published" ON "podcast_episodes" USING btree ("feed","publishedAt");