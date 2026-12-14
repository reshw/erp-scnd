import { createAdminClient } from '@/lib/supabase/admin'
import {
  findPosting,
  insertJournalWithLines,
  isUuid,
  postingView,
  todayKST,
  type LineSpec,
} from '@/lib/timetable/venueFee'
import { NextRequest, NextResponse } from 'next/server'

/**
 * POST /api/timetable/venue-fee/amend
 *
 * timetable "수정 발행"(v2, v3…)을 ERP에 반영한다. 기존 전표는 건드리지 않고
 * **새 금액과 현재 반영 금액의 차액만큼 증감 전표를 추가**하고 원 전표와 related_journals로 연결한다
 * (docs/decisions.md 2026-10-19). 이미 지급(반제)된 달도 거절하지 않는다 — 증액은 추가 지급,
 * 감액은 환급 청구가 되며 응답의 `settled`(정정 전표 반영 후 기준)와 `ap_outstanding`으로 알려 준다.
 *
 * 인증: Authorization: Bearer <TIMETABLE_ERP_WEBHOOK_SECRET>
 *
 * body:
 * {
 *   period: "2026-08",          // 필수, 이미 접수된 period여야 함(없으면 404)
 *   snapshot_id: uuid,          // 필수, 새 발행본 id — 멱등키(같은 id 재전송 시 기존 정정분 그대로 회신)
 *   base_version: number,       // 필수, timetable이 알고 있는 ERP 반영 버전. 현재 version과 다르면 409
 *   version?: number,           // 새 발행본 버전. 생략 시 base_version+1, 주면 base_version보다 커야 함
 *   reason: string,             // 필수, 수정 발행 사유
 *   rent_supply_amount, rent_vat_amount, rent_total_amount,  // 필수, 새 발행본 금액(합계 일치)
 *   journal_date?: "YYYY-MM-DD" // 정정 전표 일자. 생략 시 정정 접수일(KST 오늘) — 귀속월 소급 수정 없음
 * }
 *
 * 금액이 현재 반영 금액과 같으면 전표 없이 버전만 올린다(journal_no: null).
 */
export async function POST(req: NextRequest) {
  if (req.headers.get('authorization') !== `Bearer ${process.env.TIMETABLE_ERP_WEBHOOK_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await req.json().catch(() => null) as any
  if (!body) return NextResponse.json({ error: '잘못된 요청 본문입니다' }, { status: 400 })

  const { period, snapshot_id, base_version, version, reason, rent_supply_amount, rent_vat_amount, rent_total_amount, journal_date } = body

  if (!/^\d{4}-\d{2}$/.test(period ?? '')) {
    return NextResponse.json({ error: 'period는 YYYY-MM 형식이어야 합니다' }, { status: 400 })
  }
  if (!isUuid(snapshot_id)) {
    return NextResponse.json({ error: 'snapshot_id(uuid)가 필요합니다' }, { status: 400 })
  }
  if (!Number.isInteger(base_version) || base_version < 1) {
    return NextResponse.json({ error: 'base_version은 1 이상의 정수여야 합니다' }, { status: 400 })
  }
  const newVersion = version ?? base_version + 1
  if (!Number.isInteger(newVersion) || newVersion <= base_version) {
    return NextResponse.json({ error: `version(${newVersion})은 base_version(${base_version})보다 커야 합니다` }, { status: 400 })
  }
  if (typeof reason !== 'string' || !reason.trim()) {
    return NextResponse.json({ error: 'reason(수정 발행 사유)이 필요합니다' }, { status: 400 })
  }
  if (![rent_supply_amount, rent_vat_amount, rent_total_amount].every((n) => Number.isInteger(n) && n >= 0)) {
    return NextResponse.json({ error: 'rent_supply_amount / rent_vat_amount / rent_total_amount는 0 이상의 정수여야 합니다' }, { status: 400 })
  }
  if (rent_supply_amount + rent_vat_amount !== rent_total_amount) {
    return NextResponse.json({ error: `rent_total_amount(${rent_total_amount})가 supply+vat(${rent_supply_amount + rent_vat_amount})와 일치하지 않습니다` }, { status: 400 })
  }
  if (journal_date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(journal_date)) {
    return NextResponse.json({ error: 'journal_date는 YYYY-MM-DD 형식이어야 합니다' }, { status: 400 })
  }

  const db = createAdminClient() as any

  const posting = await findPosting(db, period)
  if (!posting) {
    return NextResponse.json({ error: `period ${period}는 접수된 적이 없습니다. 먼저 POST /api/timetable/venue-fee 로 발행하세요`, posted: false }, { status: 404 })
  }

  // 멱등 — 같은 snapshot_id의 정정이 이미 있으면 그대로 회신
  const { data: prior } = await db
    .from('venue_fee_amendments')
    .select('id, posting_id, version, base_version, journal_id, delta_supply, delta_vat, delta_total, journals(journal_no)')
    .eq('snapshot_id', snapshot_id)
    .maybeSingle()
  if (prior) {
    if (prior.posting_id !== posting.id) {
      return NextResponse.json({ error: 'snapshot_id가 다른 period의 정정에 이미 사용되었습니다' }, { status: 409 })
    }
    const view = await postingView(db, posting)
    return NextResponse.json({
      ok: true,
      duplicate: true,
      ...view,
      amended: { version: prior.version, base_version: prior.base_version, journal_no: prior.journals?.journal_no ?? null, delta_supply: Number(prior.delta_supply), delta_vat: Number(prior.delta_vat), delta_total: Number(prior.delta_total) },
    })
  }

  if (posting.version !== base_version) {
    return NextResponse.json({
      error: `base_version(${base_version})이 ERP 현재 version(${posting.version})과 다릅니다`,
      code: 'version_conflict',
      current: await postingView(db, posting),
    }, { status: 409 })
  }

  const delta = {
    supply: rent_supply_amount - posting.rent_supply_amount,
    vat: rent_vat_amount - posting.rent_vat_amount,
    total: rent_total_amount - posting.rent_total_amount,
  }
  const counterparty = posting.counterparty_name ?? posting.payload?.counterparty_name
  if (!counterparty) {
    return NextResponse.json({ error: '원 접수분에 거래처명이 없어 정정 전표를 만들 수 없습니다' }, { status: 500 })
  }

  // 1) 차액 전표 (차액이 전부 0이면 전표 없이 버전만 올림)
  let correction: { id: string; journal_no: number } | null = null
  if (delta.supply !== 0 || delta.vat !== 0 || delta.total !== 0) {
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

    // 라벨은 계정 마스터의 증가/감소 라벨 그대로 (지급임차료 매입/취소, 부가세대급금 대급/환급, 미지급금(매입) 비용발생/반제처리)
    const lines: LineSpec[] = []
    if (delta.supply !== 0) {
      lines.push(delta.supply > 0
        ? { account_id: rentAccId, debit: delta.supply, credit: 0, activity_type: '영업', activity_subtype: '매입', classification: '영업 - 매입' }
        : { account_id: rentAccId, debit: 0, credit: -delta.supply, activity_type: '영업', activity_subtype: '취소', classification: '영업 - 취소' })
    }
    if (delta.vat !== 0) {
      lines.push(delta.vat > 0
        ? { account_id: vatAccId, debit: delta.vat, credit: 0, activity_type: '세무', activity_subtype: '대급', classification: '세무 - 대급' }
        : { account_id: vatAccId, debit: 0, credit: -delta.vat, activity_type: '세무', activity_subtype: '환급', classification: '세무 - 환급' })
    }
    if (delta.total !== 0) {
      lines.push(delta.total > 0
        ? { account_id: apAccId, debit: 0, credit: delta.total, activity_type: '영업', activity_subtype: '', classification: '비용발생' }
        : { account_id: apAccId, debit: -delta.total, credit: 0, activity_type: '영업', activity_subtype: '반제처리', classification: '비용집행' })
    }

    const date = journal_date || todayKST()
    const description = `${period} 대관료 정정 v${base_version}→v${newVersion} (${reason.trim()})`
    try {
      correction = await insertJournalWithLines(db, {
        date,
        description,
        project_id: project?.id ?? null,
        related_journals: [{ journal_no: posting.journals?.journal_no, relation: `원 대관료 전표(${period})` }],
        counterparty_name: counterparty,
        note: description,
        lines,
      })
    } catch (e: any) {
      return NextResponse.json({ error: e.message }, { status: 500 })
    }
  }

  // 2) 접수분 갱신 — version을 조건으로 낙관적 잠금(동시 정정 방지)
  const { data: updated, error: ue } = await db
    .from('venue_fee_postings')
    .update({ version: newVersion, snapshot_id, rent_supply_amount, rent_vat_amount, rent_total_amount })
    .eq('id', posting.id)
    .eq('version', base_version)
    .select('id')
  if (ue || !updated?.length) {
    if (correction) await db.from('journals').delete().eq('id', correction.id)
    if (ue) return NextResponse.json({ error: ue.message }, { status: 500 })
    return NextResponse.json({ error: '동시에 다른 정정이 반영되어 취소했습니다. 다시 조회 후 시도하세요', code: 'version_conflict' }, { status: 409 })
  }

  // 3) 정정 이력
  const { error: ae } = await db.from('venue_fee_amendments').insert({
    posting_id: posting.id,
    period,
    base_version,
    version: newVersion,
    snapshot_id,
    reason: reason.trim(),
    rent_supply_amount,
    rent_vat_amount,
    rent_total_amount,
    delta_supply: delta.supply,
    delta_vat: delta.vat,
    delta_total: delta.total,
    journal_id: correction?.id ?? null,
    payload: body,
  })
  if (ae) {
    // 이력 저장 실패 — 접수분과 전표를 원상복구해 반쪽 정정을 남기지 않는다
    await db.from('venue_fee_postings').update({
      version: posting.version, snapshot_id: posting.snapshot_id,
      rent_supply_amount: posting.rent_supply_amount, rent_vat_amount: posting.rent_vat_amount, rent_total_amount: posting.rent_total_amount,
    }).eq('id', posting.id)
    if (correction) await db.from('journals').delete().eq('id', correction.id)
    return NextResponse.json({ error: ae.message }, { status: 500 })
  }

  // 4) 원 전표 쪽 연계 기록(양방향) — JSONB는 JSON.stringify 없이 그대로 넣는다
  if (correction) {
    const { data: orig } = await db.from('journals').select('related_journals').eq('id', posting.journal_id).single()
    const prev: any[] = Array.isArray(orig?.related_journals) ? orig.related_journals : []
    await db.from('journals').update({
      related_journals: [...prev, { journal_no: correction.journal_no, relation: `대관료 정정 v${newVersion}(${todayKST()})` }],
    }).eq('id', posting.journal_id)
  }

  const fresh = await findPosting(db, period)
  const view = await postingView(db, fresh!)
  return NextResponse.json({
    ok: true,
    ...view,
    amended: {
      base_version,
      version: newVersion,
      journal_no: correction?.journal_no ?? null,
      delta_supply: delta.supply,
      delta_vat: delta.vat,
      delta_total: delta.total,
    },
  })
}
