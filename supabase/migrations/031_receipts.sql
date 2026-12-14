-- 영수증 취합: 업로드 → Claude 추출 → 전표 대기열(journal_drafts) 상신
--
-- 흐름: 관리자/직원이 /receipts(직원은 /staff/receipts)에서 영수증 사진·PDF를 올리면
-- 비공개 storage 버킷 receipts 에 저장되고, 서버가 Claude API로 날짜·가맹점·금액·결제수단을
-- 뽑아 계정 추천까지 붙인다. 사람이 화면에서 확인·수정한 뒤 "대기열 상신"을 누르면
-- journal_drafts 에 들어가고, 정식 반영은 기존 /journal-drafts 승인 절차를 그대로 탄다.
-- 이 테이블은 웹 라우트(admin client)만 읽고 쓴다 — 직원 AI용 DB 키에는 권한을 주지 않는다.

INSERT INTO storage.buckets (id, name, public)
VALUES ('receipts', 'receipts', false)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid REFERENCES projects(id),
  uploaded_by uuid,                    -- auth.users.id (웹 로그인)
  uploaded_by_role text,               -- 직원이면 staff_access.db_role, 관리자면 NULL
  file_path text NOT NULL,             -- storage receipts 버킷 내 경로
  file_name text,
  mime_type text NOT NULL,
  file_hash text NOT NULL UNIQUE,      -- SHA-256, 같은 파일 재업로드 차단
  status text NOT NULL DEFAULT 'uploaded'
    CHECK (status IN ('uploaded', 'extracted', 'failed', 'drafted', 'discarded')),
  receipt_date date,
  merchant_name text,
  merchant_biz_no text,
  total_amount numeric(15,0),
  vat_amount numeric(15,0),
  payment_method text,                 -- card / cash / transfer / unknown
  card_last4 text,
  extracted jsonb,                     -- Claude 추출 원본 + 추천 분개
  error text,
  draft_id uuid REFERENCES journal_drafts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX receipts_status_idx ON receipts (status, created_at DESC);
CREATE INDEX receipts_dup_idx ON receipts (receipt_date, total_amount, merchant_biz_no);

COMMENT ON TABLE receipts IS
  '영수증 취합함. status: uploaded(업로드만)→extracted(AI 추출 완료)→drafted(대기열 상신, draft_id 참조)
   / failed(추출 실패, error 확인) / discarded(버림). 정식 장부 반영은 journal_drafts 승인으로만 일어난다.';

ALTER TABLE receipts ENABLE ROW LEVEL SECURITY;
-- 정책 없음: 서비스 키(웹 라우트)만 접근. 브라우저는 storage 서명 URL로만 파일을 올리고 본다.
