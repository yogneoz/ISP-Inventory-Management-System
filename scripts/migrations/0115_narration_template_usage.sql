-- Track where a narration template last applied so the Template screen can
-- show its effect. The journal still stores only the final text, never the id.
ALTER TABLE narration_templates ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE narration_templates ADD COLUMN IF NOT EXISTS last_used_ref VARCHAR(200);
