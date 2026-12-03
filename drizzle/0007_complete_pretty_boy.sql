CREATE TABLE "calls" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"to_number" text NOT NULL,
	"target" text NOT NULL,
	"to_name" text DEFAULT '' NOT NULL,
	"purpose" text DEFAULT '' NOT NULL,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calls_user_time_idx" ON "calls" USING btree ("user_id","created_at");