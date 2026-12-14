import { ACCOUNT_META_COLUMNS, lineClassification, type AccountMeta } from '@/lib/journal'

/**
 * 영수증 → 전표 대기열 공용 로직. 모델이 낸 분개안이든 사람이 화면에서 고친 분개안이든
 * 여기서 계정 존재·차대 균형·classification 도출을 다시 검증한 뒤에만 journal_drafts에 넣는다.
 */

const VALID_ACTIVITY_TYPES = new Set(['영업', '재무', '투자', '개인', '현금', '세무'])

export type DraftLineInput = {
  account: string
  side: 'debit' | 'credit'
  amount: number
  counterparty?: string | null
  note?: string | null
}

type Db = any

function won(n: number) {
  return Number(n).toLocaleString('ko-KR')
}

async function renderJournals(db: Db, journals: any[]): Promise<string> {
  if (!journals.length) return ''
  const { data: lines } = await db
    .from('journal_lines')
    .select('journal_id, debit, credit, counterparty_name, note, accounts(name)')
    .in('journal_id', journals.map(j => j.id))
  const byJ = new Map<string, any[]>()
  for (const l of lines ?? []) {
    if (!byJ.has(l.journal_id)) byJ.set(l.journal_id, [])
    byJ.get(l.journal_id)!.push(l)
  }
  return journals
    .map(j => {
      const ls = (byJ.get(j.id) ?? []).map(l => {
        const side = Number(l.debit) > 0 ? '차' : '대'
        const amt = Number(l.debit) > 0 ? l.debit : l.credit
        return `  ${side} ${l.accounts?.name ?? '?'} ${won(amt)}${l.counterparty_name ? ` (${l.counterparty_name})` : ''}${l.note ? ` // ${l.note}` : ''}`
      })
      return [`#${j.journal_no} ${j.date} ${j.description ?? ''}`, ...ls].join('\n')
    })
    .join('\n\n')
}

/** 같은 가맹점(적요·거래처·라인 비고 부분일치) 과거 전표 + 최근 비용 전표 몇 건을 예시로 렌더링한다. */
export async function findReferenceJournals(db: Db, merchant: string | null, projectId: string | null): Promise<string> {
  const ids = new Set<string>()
  const term = (merchant ?? '').replace(/\(주\)|㈜|주식회사/g, '').trim().slice(0, 20)
  if (term.length >= 2) {
    const pattern = `%${term}%`
    const [{ data: byDesc }, { data: byLine }] = await Promise.all([
      db.from('journals').select('id').eq('is_cancelled', false).ilike('description', pattern).limit(10),
      db.from('journal_lines').select('journal_id').or(`counterparty_name.ilike.${pattern},note.ilike.${pattern}`).limit(20),
    ])
    for (const r of byDesc ?? []) ids.add(r.id)
    for (const r of byLine ?? []) ids.add(r.journal_id)
  }

  const similar = ids.size
    ? (await db.from('journals').select('id, journal_no, date, description').in('id', [...ids]).eq('is_cancelled', false)
        .order('date', { ascending: false }).limit(8)).data ?? []
    : []

  // 형식 참고용: 같은 프로젝트의 최근 전표(영수증성 비용 전표 위주가 아니어도 적요 스타일 파악에 충분)
  let recentQ = db.from('journals').select('id, journal_no, date, description').eq('is_cancelled', false)
    .order('date', { ascending: false }).order('journal_no', { ascending: false }).limit(6)
  if (projectId) recentQ = recentQ.eq('project_id', projectId)
  const recent = ((await recentQ).data ?? []).filter((j: any) => !ids.has(j.id))

  const parts: string[] = []
  if (similar.length) parts.push(`[같은 가맹점 과거 전표]\n${await renderJournals(db, similar)}`)
  if (recent.length) parts.push(`[같은 프로젝트 최근 전표 — 적요 형식 참고]\n${await renderJournals(db, recent)}`)
  return parts.join('\n\n')
}

export type BuiltDraftLine = {
  account_id: string
  account_name: string
  debit: number
  credit: number
  counterparty_id: string | null
  counterparty_name: string | null
  note: string | null
  classification: string
  activity_type: string
  activity_subtype: string
}

export async function buildDraftLines(db: Db, input: DraftLineInput[]): Promise<{ lines: BuiltDraftLine[]; total: number }> {
  if (!Array.isArray(input) || input.length < 2) throw new Error('분개 라인은 최소 2줄(차변·대변)이어야 합니다')

  const { data: accounts } = await db.from('accounts').select(ACCOUNT_META_COLUMNS).eq('is_active', true)
  const byName = new Map<string, AccountMeta>(((accounts ?? []) as AccountMeta[]).map(a => [a.name, a]))
  const { data: cps } = await db.from('counterparties').select('id, name')
  const cpByName = new Map<string, string>(((cps ?? []) as any[]).map(c => [c.name, c.id]))

  let debit = 0
  let credit = 0
  const lines = input.map((l, i) => {
    const acc = byName.get(String(l.account ?? '').trim())
    if (!acc) throw new Error(`${i + 1}번째 줄: 계정 "${l.account}"이 계정과목 목록에 없습니다`)
    if (l.side !== 'debit' && l.side !== 'credit') throw new Error(`${i + 1}번째 줄: 차/대 구분이 없습니다`)
    const amount = Number(l.amount)
    if (!Number.isInteger(amount) || amount <= 0) throw new Error(`${i + 1}번째 줄: 금액은 0보다 큰 원 단위 정수여야 합니다`)
    const derived = lineClassification(acc, l.side)
    if (!VALID_ACTIVITY_TYPES.has(derived.activity_type)) {
      throw new Error(`"${acc.name}" 계정의 activity_type("${derived.activity_type}")이 허용값이 아닙니다`)
    }
    if (l.side === 'debit') debit += amount
    else credit += amount
    const cpName = (l.counterparty ?? '').trim() || null
    return {
      account_id: acc.id,
      account_name: acc.name,
      debit: l.side === 'debit' ? amount : 0,
      credit: l.side === 'credit' ? amount : 0,
      counterparty_id: cpName ? cpByName.get(cpName) ?? null : null,
      counterparty_name: cpName,
      note: (l.note ?? '').trim() || null,
      ...derived,
    }
  })
  if (debit !== credit) throw new Error(`차변 합(${won(debit)})과 대변 합(${won(credit)})이 다릅니다`)
  return { lines, total: debit }
}

export async function insertDraft(
  db: Db,
  p: { date: string; description: string; project_id: string; created_by_role: string; lines: BuiltDraftLine[] },
): Promise<string> {
  const { data: draft, error: de } = await db
    .from('journal_drafts')
    .insert({ date: p.date, description: p.description, project_id: p.project_id, status: 'pending', created_by_role: p.created_by_role })
    .select('id')
    .single()
  if (de) throw new Error(de.message)

  const { error: le } = await db.from('journal_draft_lines').insert(
    p.lines.map(({ account_name: _n, ...l }) => ({ ...l, draft_id: draft.id, date: p.date, note: l.note ?? p.description })),
  )
  if (le) {
    // 반쪽 대기열 항목을 남기지 않는다(MCP erp_create_draft와 같은 패턴).
    await db.from('journal_drafts').delete().eq('id', draft.id)
    throw new Error(`대기열 라인 저장 실패: ${le.message}`)
  }
  return draft.id
}
