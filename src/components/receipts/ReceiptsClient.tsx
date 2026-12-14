'use client'

import { useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import type { ReceiptRow } from '@/lib/receipts/list'

type Line = { account: string; side: 'debit' | 'credit'; amount: number; counterparty: string | null; note: string | null }

const STATUS: Record<string, { text: string; cls: string }> = {
  uploaded: { text: '판독 대기', cls: 'bg-gray-100 text-gray-600' },
  extracted: { text: '판독 완료', cls: 'bg-blue-50 text-blue-700' },
  failed: { text: '판독 실패', cls: 'bg-red-50 text-red-700' },
  drafted: { text: '대기열 상신', cls: 'bg-green-50 text-green-700' },
  discarded: { text: '버림', cls: 'bg-gray-100 text-gray-400' },
}
const PAY: Record<string, string> = { card: '카드', cash: '현금', transfer: '이체', unknown: '-' }

function fmt(n: number | null | undefined) {
  return n == null ? '-' : new Intl.NumberFormat('ko-KR').format(Number(n))
}

async function sha256Hex(buf: ArrayBuffer) {
  const h = await crypto.subtle.digest('SHA-256', buf)
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** 사진은 긴 변 2000px JPEG로 줄여 올린다(폰 사진 5~10MB → 수백 KB, HEIC도 브라우저가 디코드하면 JPEG로 변환). */
async function prepareFile(file: File): Promise<{ blob: Blob; mime: string }> {
  if (file.type === 'application/pdf') return { blob: file, mime: 'application/pdf' }
  let bmp: ImageBitmap
  try {
    bmp = await createImageBitmap(file)
  } catch {
    throw new Error('이 브라우저에서 열 수 없는 이미지입니다 — JPG/PNG로 저장해서 올려 주세요')
  }
  const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bmp.width * scale)
  canvas.height = Math.round(bmp.height * scale)
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height)
  const blob = await new Promise<Blob>((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error('이미지 변환 실패'))), 'image/jpeg', 0.85))
  return { blob, mime: 'image/jpeg' }
}

export default function ReceiptsClient(props: {
  receipts: ReceiptRow[]
  projects: { id: string; code: string }[]
  accountNames: string[]
  isAdmin: boolean
  showAll: boolean
  basePath: string
}) {
  const router = useRouter()
  const inputRef = useRef<HTMLInputElement>(null)
  const [projectId, setProjectId] = useState(props.projects.length === 1 ? props.projects[0].id : '')
  const [progress, setProgress] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  const log = (s: string) => setProgress(p => [...p, s])

  async function handleFiles(files: FileList | null) {
    if (!files?.length) return
    setBusy(true)
    setProgress([])
    const supabase = createClient()
    const ids: { id: string; name: string }[] = []

    for (const file of Array.from(files)) {
      try {
        const { blob, mime } = await prepareFile(file)
        const hash = await sha256Hex(await blob.arrayBuffer())
        const res = await fetch('/api/receipts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file_name: file.name, mime_type: mime, file_hash: hash, project_id: projectId || null }),
        })
        const j = await res.json()
        if (!res.ok) { log(`✗ ${file.name}: ${j.error}`); continue }
        const { error } = await supabase.storage.from('receipts').uploadToSignedUrl(j.path, j.token, blob, { contentType: mime })
        if (error) { log(`✗ ${file.name}: 업로드 실패 ${error.message}`); continue }
        log(`↑ ${file.name} 업로드됨`)
        ids.push({ id: j.id, name: file.name })
      } catch (e) {
        log(`✗ ${file.name}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }

    // 판독은 2건씩 동시에(한도·비용 폭주 방지)
    let next = 0
    const worker = async () => {
      while (next < ids.length) {
        const { id, name } = ids[next++]
        const res = await fetch(`/api/receipts/${id}/extract`, { method: 'POST' })
        const j = await res.json().catch(() => ({}))
        if (!res.ok) log(`✗ ${name}: ${j.error ?? '판독 실패'}`)
        else log(`✓ ${name}: ${j.extracted?.merchant_name ?? '?'} ${fmt(j.extracted?.total_amount)}원${j.possible_duplicate ? ' (⚠ 같은 날짜·금액 영수증이 이미 있음)' : ''}`)
      }
    }
    await Promise.all([worker(), worker()])

    if (inputRef.current) inputRef.current.value = ''
    setBusy(false)
    router.refresh()
  }

  return (
    <div className="space-y-4">
      <div className="flex items-end justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-xl font-bold">영수증 접수</h2>
          <p className="text-sm text-gray-500 mt-0.5">사진·PDF를 올리면 AI가 날짜·가맹점·금액을 읽고 분개안을 붙입니다. 장부 반영은 확인 후 대기열 상신 → 승인.</p>
        </div>
        <a href={props.showAll ? props.basePath : `${props.basePath}?all=1`} className="text-sm text-gray-500 hover:text-black">
          {props.showAll ? '처리 대기만 보기' : '전체 보기(상신·버림 포함)'}
        </a>
      </div>

      <div className="border-2 border-dashed rounded-lg bg-white p-6 text-center space-y-3"
        onDragOver={e => e.preventDefault()}
        onDrop={e => { e.preventDefault(); if (!busy) handleFiles(e.dataTransfer.files) }}>
        {props.projects.length > 1 && (
          <select value={projectId} onChange={e => setProjectId(e.target.value)} className="border rounded px-2 py-1 text-sm">
            <option value="">프로젝트 (나중에 지정)</option>
            {props.projects.map(p => <option key={p.id} value={p.id}>{p.code}</option>)}
          </select>
        )}
        <div>
          <input ref={inputRef} type="file" multiple accept="image/*,application/pdf" className="hidden"
            onChange={e => handleFiles(e.target.files)} />
          <button disabled={busy} onClick={() => inputRef.current?.click()}
            className="px-4 py-2 rounded bg-black text-white text-sm disabled:opacity-50">
            {busy ? '처리 중…' : '영수증 올리기 (여러 장 가능)'}
          </button>
          <p className="text-xs text-gray-400 mt-2">휴대폰에서는 카메라로 바로 찍을 수 있습니다 · 여기로 끌어다 놓아도 됩니다</p>
        </div>
        {progress.length > 0 && (
          <ul className="text-left text-xs text-gray-600 max-w-xl mx-auto space-y-0.5">
            {progress.map((p, i) => <li key={i}>{p}</li>)}
          </ul>
        )}
      </div>

      {props.receipts.length === 0 && (
        <div className="text-sm text-gray-400 py-12 text-center border rounded-lg bg-white">접수된 영수증이 없습니다.</div>
      )}

      <div className="space-y-3">
        {props.receipts.map(r => (
          <ReceiptCard key={r.id} r={r} projects={props.projects} accountNames={props.accountNames} />
        ))}
      </div>
    </div>
  )
}

function ReceiptCard({ r, projects, accountNames }: { r: ReceiptRow; projects: { id: string; code: string }[]; accountNames: string[] }) {
  const router = useRouter()
  const ex = r.extracted ?? {}
  const sugg = ex.journal ?? null
  const [open, setOpen] = useState(false)
  const [date, setDate] = useState<string>(r.receipt_date ?? '')
  const [desc, setDesc] = useState<string>(sugg?.description ?? r.merchant_name ?? '')
  const [projectId, setProjectId] = useState<string>(r.project_id ?? (projects.length === 1 ? projects[0].id : ''))
  const [lines, setLines] = useState<Line[]>(sugg?.lines ?? [])
  const [msg, setMsg] = useState<string | null>(null)
  const [working, setWorking] = useState(false)

  const dr = lines.filter(l => l.side === 'debit').reduce((s, l) => s + Number(l.amount || 0), 0)
  const cr = lines.filter(l => l.side === 'credit').reduce((s, l) => s + Number(l.amount || 0), 0)
  const st = STATUS[r.status] ?? STATUS.uploaded
  const editable = r.status === 'extracted' || r.status === 'failed' || r.status === 'uploaded'

  const setLine = (i: number, patch: Partial<Line>) => setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)))

  async function call(url: string, init: RequestInit) {
    setWorking(true); setMsg(null)
    const res = await fetch(url, init)
    const j = await res.json().catch(() => ({}))
    setWorking(false)
    if (!res.ok) { setMsg(j.error ?? '실패'); return false }
    router.refresh()
    return true
  }

  return (
    <div className="border rounded-lg bg-white overflow-hidden">
      <div className="flex items-center gap-3 px-4 py-2.5 bg-gray-50 border-b text-sm flex-wrap">
        <span className={`px-2 py-0.5 rounded text-xs ${st.cls}`}>{st.text}</span>
        <span>{r.receipt_date ?? '날짜?'}</span>
        <span className="font-medium">{r.merchant_name ?? r.file_name ?? '(가맹점 미상)'}</span>
        <span className="tabular-nums">{fmt(r.total_amount)}원</span>
        {r.vat_amount ? <span className="text-xs text-gray-400">부가세 {fmt(r.vat_amount)}</span> : null}
        <span className="text-xs text-gray-500">{PAY[r.payment_method ?? 'unknown']}{r.card_last4 ? ` *${r.card_last4}` : ''}{ex.card_issuer ? ` ${ex.card_issuer}` : ''}</span>
        {ex.confidence && ex.confidence !== 'high' && <span className="text-xs text-amber-600">판독 신뢰도 {ex.confidence === 'low' ? '낮음' : '보통'}</span>}
        <div className="ml-auto flex items-center gap-3">
          <a href={`/api/receipts/${r.id}`} target="_blank" rel="noreferrer" className="text-xs text-gray-500 hover:text-black">원본</a>
          {editable && (
            <button disabled={working} onClick={() => call(`/api/receipts/${r.id}/extract`, { method: 'POST' })} className="text-xs text-gray-500 hover:text-black">
              다시 판독
            </button>
          )}
          {editable && <button onClick={() => setOpen(o => !o)} className="text-xs text-blue-600">{open ? '접기' : '분개 확인'}</button>}
          {editable && (
            <button disabled={working} onClick={() => confirm('이 영수증을 버릴까요?') && call(`/api/receipts/${r.id}`, { method: 'DELETE' })} className="text-xs text-red-500">
              버리기
            </button>
          )}
        </div>
      </div>

      {r.error && <div className="px-4 py-2 text-xs text-red-600">{r.error}</div>}
      {(sugg?.reason || ex.notes) && (
        <div className="px-4 py-2 text-xs text-gray-600 space-y-0.5">
          {sugg && <div><b>{sugg.action === 'evidence_only' ? '증빙 보관 권장' : '전표 처리 권장'}</b> — {sugg.reason}</div>}
          {ex.notes && <div className="text-gray-400">판독 메모: {ex.notes}</div>}
        </div>
      )}
      {msg && <div className="px-4 py-2 text-xs text-red-600">{msg}</div>}

      {open && editable && (
        <div className="px-4 py-3 border-t space-y-2 text-sm">
          <div className="flex gap-2 flex-wrap">
            <input type="date" value={date} onChange={e => setDate(e.target.value)} className="border rounded px-2 py-1" />
            {projects.length > 1 && (
              <select value={projectId} onChange={e => setProjectId(e.target.value)} className="border rounded px-2 py-1">
                <option value="">프로젝트 선택</option>
                {projects.map(p => <option key={p.id} value={p.id}>{p.code}</option>)}
              </select>
            )}
            <input value={desc} onChange={e => setDesc(e.target.value)} placeholder="적요" className="border rounded px-2 py-1 flex-1 min-w-48" />
          </div>
          <datalist id="receipt-accounts">{accountNames.map(n => <option key={n} value={n} />)}</datalist>
          <table className="w-full text-sm">
            <thead className="text-xs text-gray-400">
              <tr><th className="text-left font-normal">차/대</th><th className="text-left font-normal">계정과목</th><th className="text-right font-normal">금액</th><th className="text-left font-normal pl-2">거래처</th><th className="text-left font-normal">비고</th><th /></tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <td><select value={l.side} onChange={e => setLine(i, { side: e.target.value as Line['side'] })} className="border rounded px-1 py-0.5">
                    <option value="debit">차변</option><option value="credit">대변</option></select></td>
                  <td><input list="receipt-accounts" value={l.account} onChange={e => setLine(i, { account: e.target.value })} className="border rounded px-1 py-0.5 w-44" /></td>
                  <td className="text-right"><input type="number" value={l.amount} onChange={e => setLine(i, { amount: Number(e.target.value) })} className="border rounded px-1 py-0.5 w-28 text-right" /></td>
                  <td className="pl-2"><input value={l.counterparty ?? ''} onChange={e => setLine(i, { counterparty: e.target.value })} className="border rounded px-1 py-0.5 w-32" /></td>
                  <td><input value={l.note ?? ''} onChange={e => setLine(i, { note: e.target.value })} className="border rounded px-1 py-0.5 w-full" /></td>
                  <td><button onClick={() => setLines(ls => ls.filter((_, j) => j !== i))} className="text-xs text-gray-400 px-1">✕</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex items-center gap-3">
            <button onClick={() => setLines(ls => [...ls, { account: '', side: 'debit', amount: 0, counterparty: null, note: null }])} className="text-xs text-gray-500">+ 줄 추가</button>
            <span className={`text-xs ${dr === cr && dr > 0 ? 'text-gray-500' : 'text-red-600'}`}>차변 {fmt(dr)} / 대변 {fmt(cr)}</span>
            <button disabled={working || dr !== cr || dr === 0}
              onClick={() => call(`/api/receipts/${r.id}/draft`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ date, description: desc, project_id: projectId || null, lines }),
              })}
              className="ml-auto px-3 py-1.5 rounded bg-blue-600 text-white text-xs disabled:opacity-40">
              전표 대기열에 상신
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
