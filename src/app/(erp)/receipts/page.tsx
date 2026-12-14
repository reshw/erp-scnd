import { redirect } from 'next/navigation'
import { getReceiptActor } from '@/lib/receipts/access'
import { loadReceiptsPage } from '@/lib/receipts/list'
import ReceiptsClient from '@/components/receipts/ReceiptsClient'

export const dynamic = 'force-dynamic'

export default async function ReceiptsPage({ searchParams }: { searchParams: Promise<{ all?: string }> }) {
  const actor = await getReceiptActor()
  if (!actor) redirect('/login')
  const showAll = (await searchParams).all === '1'
  const data = await loadReceiptsPage(actor, showAll)
  return <ReceiptsClient {...data} isAdmin={actor.isAdmin} showAll={showAll} basePath="/receipts" />
}
