-- Runs once when the production Postgres volume is created.
\connect ai_workforce
CREATE EXTENSION IF NOT EXISTS vector;
