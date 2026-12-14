import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getReceiptActor, loadReceiptFor } from '@/lib/receipts/access'
import { buildDraftLines, insertDraft, type DraftLineInput } from '@/lib/receipts/journal'

/** 화면에서 확인·수정한 분개안을 전표 대기열(journal_drafts)에 올린다. 정식 반영은 /journal-drafts 승인. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const actor = await getReceiptActor()
  if (!actor) return NextResponse.json({ error: '권한이 없습니다' }, { status: 403 })
  const { id } = await params
  const receipt = await loadReceiptFor(actor, id)
  if (!receipt) return NextResponse.json({ error: '영수증을 찾을 수 없습니다' }, { status: 404 })
  if (receipt.status === 'drafted') return NextResponse.json({ error: '이미 대기열에 올린 영수증입니다' }, { status: 400 })

  const body = await req.json().catch(() => null)
  const date = String(body?.date ?? '')
  const description = String(body?.description ?? '').trim()
  const projectId = actor.fixedProjectId ?? (body?.project_id || receipt.project_id)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: '날짜를 YYYY-MM-DD로 입력해 주세요' }, { status: 400 })
  if (!description) return NextResponse.json({ error: '적요를 입력해 주세요' }, { status: 400 })
  if (!projectId) return NextResponse.json({ error: '프로젝트를 선택해 주세요' }, { status: 400 })

  const db = createAdminClient() as any
  try {
    const { lines } = await buildDraftLines(db, (body?.lines ?? []) as DraftLineInput[])
    const draftId = await insertDraft(db, {
      date,
      description: `${description} [영수증]`,
      project_id: projectId,
      created_by_role: actor.draftRole,
      lines,
    })
    await db.from('receipts')
      .update({ status: 'drafted', draft_id: draftId, project_id: projectId, updated_at: new Date().toISOString() })
      .eq('id', id)
    return NextResponse.json({ ok: true, draft_id: draftId })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 })
  }
}
