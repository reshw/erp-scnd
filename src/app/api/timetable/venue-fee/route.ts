import { createAdminClient } from '@/lib/supabase/admin'
import {
  findPosting,
  findPostingBySnapshot,
  insertJournalWithLines,
  isUuid,
  postingView,
} from '@/lib/timetable/venueFee'
import { NextRequest, NextResponse } from 'next/server'

/**
 * POST /api/timetable/venue-fee
 *
 * timetable(나디아요가)이 월 마감 후 대관료(60%) 발행본을 보내면 미지급금 전표를 자동 발행한다.
 * 인증: Authorization: Bearer <TIMETABLE_ERP_WEBHOOK_SECRET> (Supabase 세션 아님 — proxy.ts에서 경로 제외됨)
 *
 * body:
 * {
 *   period: "2026-07",            // 필수, 대관료 산정 대상 매출월(YYYY-MM)
 *   journal_date?: "2026-07-31",  // 생략 시 period 말일
 *   gross_supply_amount?: number, // 참고용 원본 매출 공급가액 (전표에는 안 들어감)
 *   rent_supply_amount: number,   // 필수, 대관료 공급가액
 *   rent_vat_amount: number,      // 필수, 대관료 부가세
 *   rent_total_amount: number,    // 필수, supply+vat와 일치해야 함
 *   counterparty_name: string,    // 필수, 거래처명(자유텍스트)
 *   note?: string,
 *   kind?: "rental_fee",          // 선택(공통 모델 키). 다른 값은 거절 — 강사료는 pull(payout-forecast) 유지
 *   snapshot_id?: uuid,           // 선택, timetable 발행본 id(멱등/연결 키)
 *   version?: number,             // 선택, 발행본 버전(기본 1). v2 이상을 처음 보낼 때만 의미 있음
 * }
 *
 * period가 이미 접수된 경우 재전송해도 새 전표를 만들지 않고 `duplicate: true`와 함께
 * 접수 당시(=현재 반영된) 금액·version·전표번호·일자·지급 여부를 그대로 반환한다(멱등).
 * 정정(수정 발행 v2~)은 POST /api/timetable/venue-fee/amend 로 보낸다.
 */
export async function POST(req: NextRequest) {
  if (req.headers.get('authorization') !== `Bearer ${process.env.TIMETABLE_ERP_WEBHOOK_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await req.json().catch(() => null) as any
  if (!body) return NextResponse.json({ error: '잘못된 요청 본문입니다' }, { status: 400 })

  const {
    period,
    journal_date,
    rent_supply_amount,
    rent_vat_amount,
    rent_total_amount,
    counterparty_name,
    note,
    kind,
    snapshot_id,
    version,
  } = body

  if (kind !== undefined && kind !== 'rental_fee') {
    return NextResponse.json({ error: `kind=${kind}는 지원하지 않습니다(rental_fee만). 강사료는 payout-forecast pull을 유지합니다` }, { status: 400 })
  }
  if (!/^\d{4}-\d{2}$/.test(period ?? '')) {
    return NextResponse.json({ error: 'period는 YYYY-MM 형식이어야 합니다' }, { status: 400 })
  }
  if (![rent_supply_amount, rent_vat_amount, rent_total_amount].every((n) => Number.isInteger(n) && n >= 0)) {
    return NextResponse.json({ error: 'rent_supply_amount / rent_vat_amount / rent_total_amount는 0 이상의 정수여야 합니다' }, { status: 400 })
  }
  if (rent_supply_amount + rent_vat_amount !== rent_total_amount) {
    return NextResponse.json({ error: `rent_total_amount(${rent_total_amount})가 supply+vat(${rent_supply_amount + rent_vat_amount})와 일치하지 않습니다` }, { status: 400 })
  }
  if (!counterparty_name?.trim()) {
    return NextResponse.json({ error: 'counterparty_name이 필요합니다' }, { status: 400 })
  }
  if (snapshot_id !== undefined && snapshot_id !== null && !isUuid(snapshot_id)) {
    return NextResponse.json({ error: 'snapshot_id는 uuid여야 합니다' }, { status: 400 })
  }
  if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
    return NextResponse.json({ error: 'version은 1 이상의 정수여야 합니다' }, { status: 400 })
  }

  const supabase = createAdminClient()
  const db = supabase as any

  /** 기존 접수분 그대로 회신 — 요청 금액과 비교한 차이도 같이 준다 */
  const duplicateResponse = async (posting: NonNullable<Awaited<ReturnType<typeof findPosting>>>) => {
    const view = await postingView(db, posting)
    return NextResponse.json({
      ok: true,
      duplicate: true,
      ...view,
      matches_request:
        posting.rent_supply_amount === rent_supply_amount &&
        posting.rent_vat_amount === rent_vat_amount &&
        posting.rent_total_amount === rent_total_amount,
      request_diff: {
        supply: rent_supply_amount - posting.rent_supply_amount,
        vat: rent_vat_amount - posting.rent_vat_amount,
        total: rent_total_amount - posting.rent_total_amount,
      },
    })
  }

  // 이미 접수된 period(또는 같은 snapshot_id)면 기존 접수분 그대로 반환 (멱등)
  const existing = await findPosting(db, period)
  if (existing) return duplicateResponse(existing)
  if (snapshot_id) {
    const bySnap = await findPostingBySnapshot(db, snapshot_id)
    if (bySnap) return duplicateResponse(bySnap)
  }

  const [y, m] = period.split('-').map(Number)
  const date = journal_date || new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)

  const [{ data: accounts }, { data: project }] = await Promise.all([
    db.from('accounts').select('id, name').in('name', ['지급임차료', '부가세대급금', '미지급금(매입)']),
    db.from('projects').select('id').eq('code', 'NADIA').single(),
  ])

  const accId = (name: string) => (accounts ?? []).find((a: any) => a.name === name)?.id
  const rentAccId = accId('지급임차료')
  const vatAccId = accId('부가세대급금')
  const apAccId = accId('미지급금(매입)')
  if (!rentAccId || !vatAccId || !apAccId) {
    return NextResponse.json({ error: '필요한 계정과목(지급임차료/부가세대급금/미지급금(매입))을 찾을 수 없습니다' }, { status: 500 })
  }

  const description = note?.trim() || `${period} 대관료`
  let journal: { id: string; journal_no: number }
  try {
    journal = await insertJournalWithLines(db, {
      date,
      description,
      project_id: project?.id ?? null,
      counterparty_name,
      note: description,
      lines: [
        { account_id: rentAccId, debit: rent_supply_amount, credit: 0, activity_type: '영업', activity_subtype: '매입', classification: '영업 - 매입' },
        { account_id: vatAccId, debit: rent_vat_amount, credit: 0, activity_type: '세무', activity_subtype: '대급', classification: '세무 - 대급' },
        { account_id: apAccId, debit: 0, credit: rent_total_amount, activity_type: '영업', activity_subtype: '', classification: '비용발생' },
      ],
    })
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 })
  }

  const { error: pe } = await db.from('venue_fee_postings').insert({
    period,
    journal_id: journal.id,
    payload: body,
    counterparty_name,
    version: version ?? 1,
    snapshot_id: snapshot_id ?? null,
    rent_supply_amount,
    rent_vat_amount,
    rent_total_amount,
  })
  if (pe) {
    // 동시요청 경합으로 이미 다른 요청이 같은 period를 접수한 경우 — 방금 만든 전표는 버리고 기존 걸 반환
    await supabase.from('journals').delete().eq('id', journal.id)
    const winner = await findPosting(db, period)
    if (winner) return duplicateResponse(winner)
    return NextResponse.json({ error: pe.message }, { status: 500 })
  }

  const created = await findPosting(db, period)
  const view = created ? await postingView(db, created) : { period, journal_id: journal.id, journal_no: journal.journal_no }
  return NextResponse.json({ ok: true, ...view })
}

/**
 * GET /api/timetable/venue-fee?period=2026-07
 *
 * 해당 period가 이미 접수·전표발행됐는지 확인용. POST 응답이 네트워크 문제로 유실됐거나
 * 인증 오류 등으로 실패 여부가 불확실할 때, 재전송 전에 먼저 이걸로 확인해서 중복발행
 * 우려 없이 판단할 수 있다. POST와 마찬가지로 Bearer 인증 필요.
 * 접수분이 있으면 금액·version·snapshot_id·지급 여부(settled)·정정 이력(amendments)을 같이 준다.
 */
export async function GET(req: NextRequest) {
  if (req.headers.get('authorization') !== `Bearer ${process.env.TIMETABLE_ERP_WEBHOOK_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const period = req.nextUrl.searchParams.get('period') ?? ''
  if (!/^\d{4}-\d{2}$/.test(period)) {
    return NextResponse.json({ error: 'period 쿼리파라미터가 YYYY-MM 형식이어야 합니다' }, { status: 400 })
  }

  const db = createAdminClient() as any
  const existing = await findPosting(db, period)
  if (!existing) return NextResponse.json({ ok: true, period, posted: false })
  return NextResponse.json({ ok: true, posted: true, ...(await postingView(db, existing)) })
}
