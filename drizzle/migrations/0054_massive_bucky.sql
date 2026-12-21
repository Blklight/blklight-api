ALTER TABLE "exercise_submissions" DROP CONSTRAINT "exercise_submissions_exercise_id_tutorial_exercises_id_fk";
--> statement-breakpoint
ALTER TABLE "tutorial_exercises" ADD COLUMN "level" text DEFAULT 'beginner' NOT NULL;--> statement-breakpoint
ALTER TABLE "tutorial_exercises" ADD COLUMN "position" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "exercise_submissions" ADD CONSTRAINT "exercise_submissions_exercise_id_tutorial_exercises_id_fk" FOREIGN KEY ("exercise_id") REFERENCES "public"."tutorial_exercises"("id") ON DELETE cascade ON UPDATE no action;