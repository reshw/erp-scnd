import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { getScope } from '@/lib/auth/scope'

export const RECEIPT_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'] as const

export type ReceiptActor = {
  userId: string
  isAdmin: boolean
  /** 직원이면 고정 프로젝트, 관리자면 null(요청마다 선택) */
  fixedProjectId: string | null
  /** 대기열 created_by_role 에 넣을 값 — 직원은 staff_access.db_role(내 상신함에 보이도록), 관리자는 'receipt' */
  draftRole: string
}

export async function getReceiptActor(): Promise<ReceiptActor | null> {
  const session = await createClient()
  const { data: { user } } = await session.auth.getUser()
  if (!user) return null
  const scope = await getScope()
  if (scope.role === 'admin') {
    return { userId: user.id, isAdmin: true, fixedProjectId: null, draftRole: 'receipt' }
  }
  const db = createAdminClient() as any
  const { data: access } = await db
    .from('staff_access')
    .select('db_role, revoked_at')
    .eq('auth_user_id', user.id)
    .eq('project_id', scope.allowedProjectId)
    .maybeSingle()
  if (!access || access.revoked_at) return null
  return { userId: user.id, isAdmin: false, fixedProjectId: scope.allowedProjectId, draftRole: access.db_role }
}

/** 본인(직원) 또는 관리자만 해당 영수증 행에 접근 */
export async function loadReceiptFor(actor: ReceiptActor, id: string) {
  const db = createAdminClient() as any
  const { data } = await db.from('receipts').select('*').eq('id', id).maybeSingle()
  if (!data) return null
  if (!actor.isAdmin && data.uploaded_by !== actor.userId) return null
  return data
}
