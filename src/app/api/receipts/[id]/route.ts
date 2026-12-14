import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getReceiptActor, loadReceiptFor } from '@/lib/receipts/access'

/** 원본 파일 보기: 5분짜리 서명 URL로 리다이렉트 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getReceiptActor()
  if (!actor) return NextResponse.json({ error: '권한이 없습니다' }, { status: 403 })
  const { id } = await params
  const receipt = await loadReceiptFor(actor, id)
  if (!receipt) return NextResponse.json({ error: '영수증을 찾을 수 없습니다' }, { status: 404 })
  const db = createAdminClient() as any
  const { data, error } = await db.storage.from('receipts').createSignedUrl(receipt.file_path, 300)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.redirect(data.signedUrl)
}

/** 버리기(파일은 증빙 보관을 위해 남겨 두고 상태만 discarded). 대기열에 올린 건은 대기열에서 반려/취소한다. */
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getReceiptActor()
  if (!actor) return NextResponse.json({ error: '권한이 없습니다' }, { status: 403 })
  const { id } = await params
  const receipt = await loadReceiptFor(actor, id)
  if (!receipt) return NextResponse.json({ error: '영수증을 찾을 수 없습니다' }, { status: 404 })
  if (receipt.status === 'drafted') {
    return NextResponse.json({ error: '대기열에 올린 영수증은 전표 대기열에서 반려/취소해 주세요' }, { status: 400 })
  }
  const db = createAdminClient() as any
  await db.from('receipts').update({ status: 'discarded', updated_at: new Date().toISOString() }).eq('id', id)
  return NextResponse.json({ ok: true })
}
