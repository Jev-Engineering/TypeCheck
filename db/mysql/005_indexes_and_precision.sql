CREATE INDEX idx_image_evaluations_guild_message ON image_evaluations(guild_id, (CAST(JSON_UNQUOTE(JSON_EXTRACT(data, '$.messageId')) AS CHAR(32)) COLLATE utf8mb4_bin));
CREATE INDEX action_ledger_guild_created ON action_ledger(guild_id, created_at DESC);
CREATE INDEX auth_nonces_expiry ON auth_nonces(expires_at);
INSERT INTO schema_migrations(version) VALUES('005') ON DUPLICATE KEY UPDATE version=version;
