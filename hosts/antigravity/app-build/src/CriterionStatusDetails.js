import React from 'react'

export function describeCriterionSignatureLines(card) {
  if (!card || typeof card !== 'object') return []
  const lines = []
  if (card.statusDetail) lines.push(card.statusDetail)
  if (card.currentSignature && card.currentSignature.status === 'passed' && card.currentSignature.reviewVerdict === 'pass') {
    lines.push('独立验收签字：✓ 当前有效核验通过')
  }
  if (Array.isArray(card.historicalSignatures) && card.historicalSignatures.length > 0) {
    const parts = card.historicalSignatures.map((sig) => {
      const verdict = sig.reviewVerdict === 'pass'
        ? '曾通过'
        : (sig.reviewVerdict === 'needs_revision' ? '曾要求返修' : (sig.reviewVerdict || sig.status || '历史'))
      return `${verdict} · ${sig.reviewId}${sig.status === 'passed' ? ' · 已失效/历史' : ''}`
    })
    lines.push(`历史签字（不作为当前通过依据）：${parts.join('；')}`)
  }
  return lines
}

export function CriterionStatusDetails({ card }) {
  const lines = describeCriterionSignatureLines(card)
  if (lines.length === 0) return null
  return React.createElement(
    'div',
    { className: 'ad-criterion-signoff', style: { marginTop: 6, display: 'grid', gap: 4 } },
    ...lines.map((line, idx) => {
      const isCurrent = line.startsWith('独立验收签字：')
      const isHistory = line.startsWith('历史签字')
      return React.createElement(
        'div',
        {
          key: `sig-${idx}`,
          className: isHistory ? 'ad-muted ad-small' : 'ad-small',
          style: isCurrent
            ? { color: 'var(--ad-ok)', fontWeight: 600 }
            : (isHistory ? { color: 'var(--ad-text-3)' } : { color: 'var(--ad-text-2)' }),
        },
        line,
      )
    }),
  )
}

export default CriterionStatusDetails
