CREATE TABLE "canvas_scenes" (
	"node_id" uuid PRIMARY KEY NOT NULL,
	"elements" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "canvas_scenes" ADD CONSTRAINT "canvas_scenes_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Hand-written (add-live-canvas, design.md decision 6): announce every
-- scene write so the web server, a separate process from the MCP server
-- that applies agent ops, can push it to an open board. The payload is
-- small on purpose (pg_notify caps it at 8000 bytes); listeners re-read
-- the row.
CREATE OR REPLACE FUNCTION canvas_scenes_notify() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	PERFORM pg_notify('canvas_scene', json_build_object('id', NEW.node_id, 'version', NEW.version)::text);
	RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER canvas_scenes_notify_trg
AFTER INSERT OR UPDATE ON canvas_scenes
FOR EACH ROW EXECUTE FUNCTION canvas_scenes_notify();
