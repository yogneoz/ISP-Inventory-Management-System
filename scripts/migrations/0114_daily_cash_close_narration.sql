-- 0114 - daily cash close stores the rendered CASH narration template text.
--
-- Closing a branch day resolves the active narration template whose
-- transaction type is CASH and fills {branch} and {date} from the close itself.
-- The stored text is the final narration, never the template id, so editing a
-- template later cannot rewrite a close already taken. Nullable: closes taken
-- before this migration (or with no active CASH template) have none.

ALTER TABLE daily_cash_closes ADD COLUMN IF NOT EXISTS narration TEXT;
