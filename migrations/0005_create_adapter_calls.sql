-- 0005_create_adapter_calls.sql
--
-- Audit trail for every federation ProviderAdapter invocation. Lets the
-- operator answer "why did this fragment resolve to that person?",
-- detect federations changing API shape, bound rate-limit retries, and
-- prove provenance when an auditor asks.

CREATE TABLE IF NOT EXISTS adapter_calls (
  call_id        uuid PRIMARY KEY,
  provider       text NOT NULL,
  operation      text NOT NULL,
  request        jsonb NOT NULL,
  status         text NOT NULL,
  response_meta  jsonb,
  duration_ms    int,
  called_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS adapter_calls_provider_called_at_idx
  ON adapter_calls (provider, called_at DESC);
