import { createAdminClient } from '@/lib/supabase/admin'
import type { ReceiptActor } from './access'

export type ReceiptRow = {
  id: string
  project_id: string | null
  file_name: string | null
  mime_type: string
  status: 'uploaded' | 'extracted' | 'failed' | 'drafted' | 'discarded'
  receipt_date: string | null
  merchant_name: string | null
  total_amount: number | null
  vat_amount: number | null
  payment_method: string | null
  card_last4: string | null
  extracted: any
  error: string | null
  draft_id: string | null
  created_at: string
}

export async function loadReceiptsPage(actor: ReceiptActor, showAll: boolean) {
  const db = createAdminClient() as any
  let q = db
    .from('receipts')
    .select('id, project_id, file_name, mime_type, status, receipt_date, merchant_name, total_amount, vat_amount, payment_method, card_last4, extracted, error, draft_id, created_at')
    .order('created_at', { ascending: false })
    .limit(100)
  if (!actor.isAdmin) q = q.eq('uploaded_by', actor.userId)
  if (!showAll) q = q.in('status', ['uploaded', 'extracted', 'failed'])

  const [{ data: receipts }, { data: projects }, { data: accounts }] = await Promise.all([
    q,
    db.from('projects').select('id, code').eq('is_active', true).order('code'),
    db.from('accounts').select('name').eq('is_active', true).order('name'),
  ])
  return {
    receipts: (receipts ?? []) as ReceiptRow[],
    projects: ((projects ?? []) as { id: string; code: string }[]).filter(p => actor.isAdmin || p.id === actor.fixedProjectId),
    accountNames: ((accounts ?? []) as { name: string }[]).map(a => a.name),
  }
}
