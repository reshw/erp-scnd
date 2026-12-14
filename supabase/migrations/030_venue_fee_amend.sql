-- =============================================
-- 대관료 정정(수정 발행 v2~) 지원 — timetable "settlement-doc-issue-flow" 스레드
-- 접수 당시 금액/버전을 기록해 중복·조회 응답에 돌려주고, 정정은 차액 전표로 추가한다.
-- =============================================

ALTER TABLE venue_fee_postings
  ADD COLUMN IF NOT EXISTS counterparty_name   text,
  ADD COLUMN IF NOT EXISTS version             integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS snapshot_id         uuid,
  ADD COLUMN IF NOT EXISTS rent_supply_amount  numeric,
  ADD COLUMN IF NOT EXISTS rent_vat_amount     numeric,
  ADD COLUMN IF NOT EXISTS rent_total_amount   numeric;

COMMENT ON COLUMN venue_fee_postings.version IS '현재 반영된 timetable 발행본 버전 (정정 시 증가)';
COMMENT ON COLUMN venue_fee_postings.rent_total_amount IS '현재 반영된 대관료 합계(최초 접수 + 정정 차액 누적). 최초 접수값은 payload에 보존';

-- 기존 접수분(7·8·9월) 금액·거래처를 payload에서 채운다
UPDATE venue_fee_postings p
SET counterparty_name  = COALESCE(p.payload->>'counterparty_name', p.counterparty_name),
    rent_supply_amount = COALESCE((p.payload->>'rent_supply_amount')::numeric, p.rent_supply_amount),
    rent_vat_amount    = COALESCE((p.payload->>'rent_vat_amount')::numeric, p.rent_vat_amount),
    rent_total_amount  = COALESCE((p.payload->>'rent_total_amount')::numeric, p.rent_total_amount)
WHERE p.rent_total_amount IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS venue_fee_postings_snapshot_uniq
  ON venue_fee_postings(snapshot_id) WHERE snapshot_id IS NOT NULL;

-- 정정 이력 (append-only). 정정 1건 = 행 1개, 차액 전표가 있으면 journal_id로 연결
CREATE TABLE IF NOT EXISTS venue_fee_amendments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  posting_id          uuid NOT NULL REFERENCES venue_fee_postings(id) ON DELETE CASCADE,
  period              text NOT NULL,
  base_version        integer NOT NULL,
  version             integer NOT NULL,
  snapshot_id         uuid NOT NULL,
  reason              text NOT NULL,
  rent_supply_amount  numeric NOT NULL,
  rent_vat_amount     numeric NOT NULL,
  rent_total_amount   numeric NOT NULL,
  delta_supply        numeric NOT NULL,
  delta_vat           numeric NOT NULL,
  delta_total         numeric NOT NULL,
  journal_id          uuid REFERENCES journals(id) ON DELETE SET NULL,
  payload             jsonb NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (snapshot_id),
  UNIQUE (posting_id, version)
);

CREATE INDEX IF NOT EXISTS venue_fee_amendments_period_idx ON venue_fee_amendments(period);
