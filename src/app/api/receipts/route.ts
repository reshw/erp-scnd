import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getReceiptActor, RECEIPT_MIME_TYPES } from '@/lib/receipts/access'

/**
 * 영수증 업로드 시작: 행을 만들고 storage 서명 업로드 URL을 돌려준다.
 * 파일 본문은 이 라우트를 거치지 않고 브라우저가 storage에 직접 올린다(Vercel 요청 크기 제한 회피).
 */
export async function POST(req: NextRequest) {
  const actor = await getReceiptActor()
  if (!actor) return NextResponse.json({ error: '권한이 없습니다' }, { status: 403 })

  const body = await req.json().catch(() => null)
  const fileName = String(body?.file_name ?? '').slice(0, 200)
  const mimeType = String(body?.mime_type ?? '')
  const fileHash = String(body?.file_hash ?? '')
  if (!(RECEIPT_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return NextResponse.json({ error: `지원하지 않는 형식입니다(${mimeType || '알 수 없음'}) — 사진(JPG/PNG) 또는 PDF만 올려 주세요` }, { status: 400 })
  }
  if (!/^[0-9a-f]{64}$/.test(fileHash)) return NextResponse.json({ error: '파일 해시가 잘못됐습니다' }, { status: 400 })

  const projectId = actor.fixedProjectId ?? (body?.project_id || null)
  const db = createAdminClient() as any

  const { data: dup } = await db.from('receipts').select('id, status, file_name, created_at').eq('file_hash', fileHash).maybeSingle()
  if (dup) {
    return NextResponse.json({ error: `이미 올린 파일입니다(${dup.file_name ?? ''}, ${String(dup.created_at).slice(0, 10)})`, duplicate_id: dup.id }, { status: 409 })
  }

  const ext = mimeType === 'application/pdf' ? 'pdf' : mimeType.split('/')[1].replace('jpeg', 'jpg')
  const filePath = `${new Date().toISOString().slice(0, 7)}/${fileHash.slice(0, 16)}.${ext}`

  const { data: row, error } = await db
    .from('receipts')
    .insert({
      project_id: projectId,
      uploaded_by: actor.userId,
      uploaded_by_role: actor.isAdmin ? null : actor.draftRole,
      file_path: filePath,
      file_name: fileName || null,
      mime_type: mimeType,
      file_hash: fileHash,
    })
    .select('id')
    .single()
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const { data: signed, error: se } = await db.storage.from('receipts').createSignedUploadUrl(filePath)
  if (se) {
    await db.from('receipts').delete().eq('id', row.id)
    return NextResponse.json({ error: `업로드 URL 발급 실패: ${se.message}` }, { status: 500 })
  }

  return NextResponse.json({ id: row.id, path: filePath, token: signed.token })
}
