ALTER TABLE "board_snapshots" ADD COLUMN "previous_state" "bytea";--> statement-breakpoint
ALTER TABLE "board_snapshots" ADD COLUMN "previous_upto_seq" bigint;--> statement-breakpoint
ALTER TABLE "board_snapshots" ADD COLUMN "previous_for_seq" bigint;