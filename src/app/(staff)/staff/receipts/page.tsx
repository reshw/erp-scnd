import { getReceiptActor } from '@/lib/receipts/access'
import { loadReceiptsPage } from '@/lib/receipts/list'
import ReceiptsClient from '@/components/receipts/ReceiptsClient'

export const dynamic = 'force-dynamic'

export default async function StaffReceiptsPage({ searchParams }: { searchParams: Promise<{ all?: string }> }) {
  const actor = await getReceiptActor()
  if (!actor || actor.isAdmin) {
    return <div className="text-sm text-gray-500">직원 접근 권한이 없습니다. 관리자에게 문의해 주세요.</div>
  }
  const showAll = (await searchParams).all === '1'
  const data = await loadReceiptsPage(actor, showAll)
  return <ReceiptsClient {...data} isAdmin={false} showAll={showAll} basePath="/staff/receipts" />
}
