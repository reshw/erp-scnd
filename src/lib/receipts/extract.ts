import Anthropic from '@anthropic-ai/sdk'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

/**
 * 영수증 1장 → 구조화된 추출 결과 + 추천 분개.
 *
 * 모델은 계정명만 고르고, 계정 존재 여부·차대 균형·classification 도출은 호출 측
 * (src/lib/receipts/journal.ts)이 서버에서 다시 검증한다 — MCP preview와 같은 원칙.
 *
 * 비용: Max 플랜에 딸린 월 API 크레딧(Console 연결)으로 돌린다. 관행 문서(~2만 토큰)는
 * system 프롬프트 앞부분에 두고 캐시해서 두 번째 영수증부터는 캐시 읽기 단가로 계산된다.
 */

export const RECEIPT_MODEL = 'claude-opus-5-5'

export const extractionSchema = z.object({
  is_receipt: z.boolean().describe('영수증·카드전표·세금계산서·간이영수증 등 지출 증빙이면 true'),
  doc_type: z.enum(['card_slip', 'cash_receipt', 'tax_invoice', 'simple_receipt', 'invoice', 'bank_transfer', 'other']),
  date: z.string().nullable().describe('거래일 YYYY-MM-DD. 안 보이면 null'),
  merchant_name: z.string().nullable(),
  merchant_biz_no: z.string().nullable().describe('사업자등록번호 000-00-00000 형식'),
  total_amount: z.number().int().nullable().describe('결제 총액(원, 부가세 포함)'),
  supply_amount: z.number().int().nullable().describe('공급가액. 표시 없으면 null'),
  vat_amount: z.number().int().nullable().describe('부가세. 표시 없으면 null(면세·간이는 0 또는 null)'),
  payment_method: z.enum(['card', 'cash', 'transfer', 'unknown']),
  card_issuer: z.string().nullable().describe('카드사(하나, 신한 등)'),
  card_last4: z.string().nullable().describe('카드번호 끝 4자리'),
  items: z.array(z.object({ name: z.string(), amount: z.number().int().nullable() })),
  confidence: z.enum(['high', 'medium', 'low']).describe('금액·날짜 판독 신뢰도'),
  notes: z.string().describe('판독이 애매한 부분, 손글씨, 잘림 등. 없으면 빈 문자열'),
  journal: z.object({
    action: z.enum(['post_now', 'evidence_only']).describe(
      'post_now=지금 전표를 친다. evidence_only=관행상 지금 전표를 치지 않고 증빙으로만 보관(예: 하나카드 사용분은 카드대금 출금 시점에 처리)',
    ),
    reason: z.string().describe('그 판단의 근거 — 관행 문서 절 또는 참고한 과거 전표 번호'),
    description: z.string().describe('전표 적요. 과거 전표 적요 형식을 따른다'),
    lines: z.array(z.object({
      account: z.string().describe('계정과목명 — 반드시 제공된 계정 목록의 이름 그대로'),
      side: z.enum(['debit', 'credit']),
      amount: z.number().int(),
      counterparty: z.string().nullable(),
      note: z.string().nullable(),
    })).describe('evidence_only여도 나중에 쓸 수 있게 분개안을 채운다. 차변 합 = 대변 합'),
  }),
})
export type ReceiptExtraction = z.infer<typeof extractionSchema>

export type ExtractContext = {
  accounts: { name: string; normal_side: string; activity_type: string }[]
  projectCode: string | null
  similarJournals: string // 렌더링된 과거 전표 텍스트
  today: string
}

let conventionsCache: string | null = null
async function loadConventions(): Promise<string> {
  if (conventionsCache !== null) return conventionsCache
  try {
    conventionsCache = await readFile(path.join(process.cwd(), 'docs', 'manual-posting-conventions.md'), 'utf8')
  } catch {
    conventionsCache = '(관행 문서를 읽지 못함 — 과거 전표 패턴만 따를 것)'
  }
  return conventionsCache
}

const INSTRUCTIONS = `너는 한 회사 ERP의 경리 보조다. 업로드된 지출 증빙(영수증·카드전표·세금계산서 등) 이미지/PDF 1장을 읽고
(1) 증빙의 사실관계를 정확히 뽑고, (2) 이 장부의 관행에 맞는 분개안을 제안한다.

판독 규칙
- 보이는 것만 적는다. 안 보이거나 잘린 값은 null로 두고 notes에 이유를 쓴다. 추측으로 채우지 않는다.
- 금액은 원 단위 정수. 쉼표·"원" 제거. 취소전표면 notes에 "취소"를 명시한다.
- 날짜가 연도 없이 찍혀 있으면 오늘 날짜 기준으로 가장 가까운 과거 연도로 본다.

분개 규칙
- 새 패턴을 만들지 않는다. 아래 관행 문서와 "같은 가맹점/비슷한 적요의 과거 전표"를 우선 따른다.
- 계정명은 제공된 계정 목록의 이름을 글자 그대로 쓴다. 목록에 없는 계정은 쓰지 않는다.
- 부가세가 영수증에 분리 표시된 과세 매입이면 공급가액은 비용 계정, 부가세는 부가세대급금으로 나눈다(과거 전표가 다르게 처리했으면 과거 전표를 따른다).
- 관행상 지금 전표를 치지 않는 건(예: 하나카드 사용분 — 카드대금 출금 시점에 선급금/인출금으로 처리)은 action=evidence_only로 두고 이유를 적는다.
- 확신이 없으면 reason에 무엇을 사람이 확인해야 하는지 쓴다. 최종 판단은 사람이 한다.`

export async function extractReceipt(
  file: { data: Buffer; mimeType: string },
  ctx: ExtractContext,
): Promise<{ result: ReceiptExtraction; model: string; usage: unknown }> {
  const client = new Anthropic() // ANTHROPIC_API_KEY
  const conventions = await loadConventions()

  const accountList = ctx.accounts
    .map(a => `- ${a.name} (정상측 ${a.normal_side === 'debit' ? '차변' : '대변'}, ${a.activity_type})`)
    .join('\n')

  const fileBlock: Anthropic.Beta.BetaContentBlockParam =
    file.mimeType === 'application/pdf'
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.data.toString('base64') } }
      : {
          type: 'image',
          source: {
            type: 'base64',
            media_type: file.mimeType as 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif',
            data: file.data.toString('base64'),
          },
        }

  const response = await client.beta.messages.create({
    model: RECEIPT_MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: {
      effort: 'medium',
      format: { type: 'json_schema', schema: z.toJSONSchema(extractionSchema) as Record<string, unknown> },
    },
    system: [
      // 안정적인 앞부분(지시문 + 관행 문서 + 계정 목록)만 캐시하고, 날짜·과거 전표처럼 매번 달라지는 건 뒤에 둔다.
      { type: 'text', text: `${INSTRUCTIONS}\n\n<관행문서>\n${conventions}\n</관행문서>\n\n<계정목록>\n${accountList}\n</계정목록>`, cache_control: { type: 'ephemeral' } },
    ],
    messages: [
      {
        role: 'user',
        content: [
          fileBlock,
          {
            type: 'text',
            text:
              `오늘: ${ctx.today}\n프로젝트: ${ctx.projectCode ?? '(미지정)'}\n\n` +
              `<과거전표 설명="같은 가맹점 또는 최근 지출 전표">\n${ctx.similarJournals || '(없음)'}\n</과거전표>\n\n` +
              '이 증빙을 판독하고 분개안을 JSON으로 답하라.',
          },
        ],
      },
    ],
  })

  if (response.stop_reason === 'refusal') {
    throw new Error('AI가 이 파일 처리를 거부했습니다(안전 정책). 직접 입력해 주세요.')
  }
  if (response.stop_reason === 'max_tokens') {
    throw new Error('AI 응답이 잘렸습니다. 다시 시도해 주세요.')
  }
  const text = response.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('AI 응답을 해석하지 못했습니다. 다시 시도해 주세요.')
  }
  const result = extractionSchema.parse(parsed)
  return { result, model: response.model, usage: response.usage }
}
