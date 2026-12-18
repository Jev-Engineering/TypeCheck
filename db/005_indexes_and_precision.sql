CREATE INDEX IF NOT EXISTS pack_definitions_guild_updated ON pack_definitions(guild_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS moderation_packs_guild_updated ON moderation_packs(guild_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_image_evaluations_guild_message ON image_evaluations(guild_id, (data->>'messageId'));
CREATE INDEX IF NOT EXISTS action_ledger_guild_created ON action_ledger(guild_id, created_at DESC);
CREATE INDEX IF NOT EXISTS auth_nonces_expiry ON auth_nonces(expires_at);
INSERT INTO schema_migrations(version) VALUES('005') ON CONFLICT (version) DO NOTHING;
