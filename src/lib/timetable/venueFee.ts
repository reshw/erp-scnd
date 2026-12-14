import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * timetable 대관료 접수(`venue_fee_postings`) 공통 헬퍼 — POST/GET/amend 라우트가 같이 쓴다.
 * 정정은 기존 전표를 건드리지 않고 차액 전표를 추가한다(docs/decisions.md 2026-10-19 참조).
 */

export interface PostingRow {
  id: string
  period: string
  journal_id: string
  version: number
  snapshot_id: string | null
  counterparty_name: string | null
  rent_supply_amount: number
  rent_vat_amount: number
  rent_total_amount: number
  payload: any
  journals?: { journal_no: number; date: string } | null
}

export const POSTING_SELECT =
  'id, period, journal_id, version, snapshot_id, counterparty_name, rent_supply_amount, rent_vat_amount, rent_total_amount, payload, journals(journal_no, date)'

const num = (v: any) => Number(v ?? 0)

export function normalizePosting(row: any): PostingRow {
  return {
    ...row,
    rent_supply_amount: num(row.rent_supply_amount),
    rent_vat_amount: num(row.rent_vat_amount),
    rent_total_amount: num(row.rent_total_amount),
  }
}

export async function findPosting(db: SupabaseClient, period: string): Promise<PostingRow | null> {
  const { data } = await db.from('venue_fee_postings').select(POSTING_SELECT).eq('period', period).maybeSingle()
  return data ? normalizePosting(data) : null
}

export async function findPostingBySnapshot(db: SupabaseClient, snapshotId: string): Promise<PostingRow | null> {
  const { data } = await db.from('venue_fee_postings').select(POSTING_SELECT).eq('snapshot_id', snapshotId).maybeSingle()
  return data ? normalizePosting(data) : null
}

/**
 * 지급(반제) 여부 — 거래처명 기준 근사치.
 * billed = 이 period 이하 접수분 전표(정정 차액 전표 포함)의 미지급금(매입) 순대변,
 * paid   = 같은 거래처의 미지급금(매입) 차변 중 위 전표들이 아닌 것(= 실제 반제/지급).
 * paid >= billed 이면 settled. 거래처 라인에 counterparty_id가 없고 이름만 있어서 이름으로 묶는다.
 */
export async function computeSettlement(db: SupabaseClient, counterpartyName: string | null, period: string) {
  if (!counterpartyName) return { settled: false, billed: 0, paid: 0, ap_outstanding: 0 }

  const { data: postings } = await db
    .from('venue_fee_postings')
    .select('id, journal_id')
    .eq('counterparty_name', counterpartyName)
    .lte('period', period)
  const postingIds = (postings ?? []).map((p: any) => p.id)
  const postingJournalIds: string[] = (postings ?? []).map((p: any) => p.journal_id)

  let amendmentJournalIds: string[] = []
  if (postingIds.length) {
    const { data: ams } = await db.from('venue_fee_amendments').select('journal_id').in('posting_id', postingIds)
    amendmentJournalIds = (ams ?? []).map((a: any) => a.journal_id).filter(Boolean)
  }
  const billedJournalIds = new Set([...postingJournalIds, ...amendmentJournalIds])

  const { data: acc } = await db.from('accounts').select('id').eq('name', '미지급금(매입)').single()
  if (!acc) return { settled: false, billed: 0, paid: 0, ap_outstanding: 0 }

  const { data: lines } = await db
    .from('journal_lines')
    .select('journal_id, debit, credit, journals!inner(is_cancelled)')
    .eq('account_id', acc.id)
    .eq('counterparty_name', counterpartyName)
    .eq('journals.is_cancelled', false)

  let billed = 0
  let paid = 0
  let total = 0
  for (const l of (lines ?? []) as any[]) {
    const d = num(l.debit)
    const c = num(l.credit)
    total += c - d
    if (billedJournalIds.has(l.journal_id)) billed += c - d
    else paid += d // 이후 달 접수분의 대변은 지급액에서 빼지 않는다
  }
  return { settled: paid >= billed, billed, paid, ap_outstanding: total }
}

/** 접수 응답 공통 필드 — 접수 당시(=현재 반영) 금액·version·전표 정보 */
export async function postingView(db: SupabaseClient, p: PostingRow) {
  const settlement = await computeSettlement(db, p.counterparty_name, p.period)
  const { data: ams } = await db
    .from('venue_fee_amendments')
    .select('version, base_version, reason, delta_total, created_at, journals(journal_no)')
    .eq('posting_id', p.id)
    .order('version')
  return {
    period: p.period,
    kind: 'rental_fee',
    journal_id: p.journal_id,
    journal_no: p.journals?.journal_no,
    journal_date: p.journals?.date,
    version: p.version,
    snapshot_id: p.snapshot_id,
    counterparty_name: p.counterparty_name,
    rent_supply_amount: p.rent_supply_amount,
    rent_vat_amount: p.rent_vat_amount,
    rent_total_amount: p.rent_total_amount,
    settled: settlement.settled,
    ap_outstanding: settlement.ap_outstanding,
    amendments: (ams ?? []).map((a: any) => ({
      version: a.version,
      base_version: a.base_version,
      reason: a.reason,
      delta_total: num(a.delta_total),
      journal_no: a.journals?.journal_no ?? null,
      created_at: a.created_at,
    })),
  }
}

export interface LineSpec {
  account_id: string
  debit: number
  credit: number
  activity_type: string
  activity_subtype: string
  classification: string
}

/** 전표번호 채번 재시도 + 라인 실패 시 롤백 (venue-fee/route.ts와 같은 패턴) */
export async function insertJournalWithLines(
  db: SupabaseClient,
  params: {
    date: string
    description: string
    project_id: string | null
    related_journals?: unknown
    counterparty_name: string
    note: string
    lines: LineSpec[]
  },
): Promise<{ id: string; journal_no: number }> {
  let journal: { id: string; journal_no: number } | null = null
  for (let attempt = 0; attempt < 5 && !journal; attempt++) {
    const { data: lastJ } = await db
      .from('journals').select('journal_no').order('journal_no', { ascending: false }).limit(1).single()
    const nextNo = (lastJ?.journal_no ?? 0) + 1
    const row: any = { journal_no: nextNo, date: params.date, project_id: params.project_id, description: params.description }
    if (params.related_journals) row.related_journals = params.related_journals
    const { data: created, error } = await db.from('journals').insert(row).select('id, journal_no').single()
    if (!error) { journal = created; break }
    if (error.code !== '23505') throw new Error(error.message)
  }
  if (!journal) throw new Error('전표번호 채번에 반복 실패했습니다')

  const { error: le } = await db.from('journal_lines').insert(
    params.lines.map((l) => ({
      ...l,
      journal_id: journal!.id,
      counterparty_name: params.counterparty_name,
      note: params.note,
      date: params.date,
    })),
  )
  if (le) {
    await db.from('journals').delete().eq('id', journal.id)
    throw new Error(le.message)
  }
  return journal
}

export function todayKST(): string {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

export const isUuid = (v: unknown) =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
