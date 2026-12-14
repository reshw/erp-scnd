import { NextRequest, NextResponse } from 'next/server'
import Anthropic from '@anthropic-ai/sdk'
import { createAdminClient } from '@/lib/supabase/admin'
import { getReceiptActor, loadReceiptFor } from '@/lib/receipts/access'
import { extractReceipt } from '@/lib/receipts/extract'
import { findReferenceJournals } from '@/lib/receipts/journal'

export const maxDuration = 120

/** 업로드된 영수증을 Claude로 판독하고 분개안을 붙인다. 실패해도 행은 남겨 재시도할 수 있게 한다. */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getReceiptActor()
  if (!actor) return NextResponse.json({ error: '권한이 없습니다' }, { status: 403 })
  const { id } = await params
  const receipt = await loadReceiptFor(actor, id)
  if (!receipt) return NextResponse.json({ error: '영수증을 찾을 수 없습니다' }, { status: 404 })
  if (receipt.status === 'drafted') return NextResponse.json({ error: '이미 대기열에 올린 영수증입니다' }, { status: 400 })

  if (!process.env.ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: 'ANTHROPIC_API_KEY가 설정되지 않았습니다' }, { status: 500 })
  }

  const db = createAdminClient() as any
  const fail = async (msg: string, status = 500) => {
    await db.from('receipts').update({ status: 'failed', error: msg, updated_at: new Date().toISOString() }).eq('id', id)
    return NextResponse.json({ error: msg }, { status })
  }

  const { data: blob, error: de } = await db.storage.from('receipts').download(receipt.file_path)
  if (de || !blob) return fail(`파일을 내려받지 못했습니다: ${de?.message ?? '파일 없음'} — 업로드가 끝나지 않았을 수 있습니다`, 400)
  const data = Buffer.from(await blob.arrayBuffer())

  const [{ data: accounts }, { data: project }] = await Promise.all([
    db.from('accounts').select('name, normal_side, activity_type').eq('is_active', true).order('name'),
    receipt.project_id
      ? db.from('projects').select('code').eq('id', receipt.project_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ])

  try {
    // 판독 전이라 가맹점을 모르므로, 파일명에 가맹점명이 들어 있으면 그걸로 과거 전표를 미리 찾고
    // 없으면 같은 프로젝트 최근 전표만 참고로 준다. 분개안 최종 보정은 사람이 화면에서 한다.
    const hint = (receipt.file_name ?? '').replace(/\.[a-z0-9]+$/i, '')
    const similarJournals = await findReferenceJournals(db, hint.length >= 2 ? hint : null, receipt.project_id)

    const { result, model, usage } = await extractReceipt(
      { data, mimeType: receipt.mime_type },
      {
        accounts: accounts ?? [],
        projectCode: project?.code ?? null,
        similarJournals,
        today: new Date().toISOString().slice(0, 10),
      },
    )

    // 판독된 가맹점의 과거 전표가 있으면 화면에 같이 보여줄 수 있게 저장해 둔다.
    const merchantRefs = result.merchant_name
      ? await findReferenceJournals(db, result.merchant_name, null).then(t => t.split('\n\n[같은 프로젝트')[0])
      : ''

    const update = {
      status: 'extracted',
      error: null,
      receipt_date: result.date && /^\d{4}-\d{2}-\d{2}$/.test(result.date) ? result.date : null,
      merchant_name: result.merchant_name,
      merchant_biz_no: result.merchant_biz_no,
      total_amount: result.total_amount,
      vat_amount: result.vat_amount,
      payment_method: result.payment_method,
      card_last4: result.card_last4,
      extracted: { ...result, _model: model, _usage: usage, _merchant_refs: merchantRefs || null },
      updated_at: new Date().toISOString(),
    }
    await db.from('receipts').update(update).eq('id', id)

    // 같은 날짜·금액·사업자번호 영수증이 이미 있으면(다른 사진으로 찍은 같은 영수증) 경고만 한다.
    let possibleDuplicate: string | null = null
    if (update.receipt_date && update.total_amount) {
      let q = db.from('receipts').select('id, file_name').neq('id', id)
        .eq('receipt_date', update.receipt_date).eq('total_amount', update.total_amount).neq('status', 'discarded')
      if (update.merchant_biz_no) q = q.eq('merchant_biz_no', update.merchant_biz_no)
      const { data: dups } = await q.limit(1)
      if (dups?.length) possibleDuplicate = dups[0].id
    }

    return NextResponse.json({ ok: true, extracted: result, possible_duplicate: possibleDuplicate })
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return fail('AI 요청 한도 초과 — 잠시 후 다시 시도해 주세요', 429)
    if (e instanceof Anthropic.AuthenticationError) return fail('ANTHROPIC_API_KEY가 잘못됐습니다', 500)
    if (e instanceof Anthropic.APIError && e.status === 402) return fail('API 크레딧이 소진됐습니다(Console 결제 화면 확인)', 402)
    if (e instanceof Anthropic.APIError) return fail(`AI 오류(${e.status}): ${e.message}`, 502)
    return fail(e instanceof Error ? e.message : String(e))
  }
}
