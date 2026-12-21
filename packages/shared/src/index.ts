export const DECISION_INBOX_DELIVERY_STATUSES = [
  'pending',
  'delivered',
  'failed',
  'superseded',
] as const

export type DecisionInboxDeliveryStatus = (typeof DECISION_INBOX_DELIVERY_STATUSES)[number]

export type DecisionInboxAnswerResult = {
  answerId: string
  deliveryStatus: DecisionInboxDeliveryStatus
}

export function isDecisionInboxDeliveryStatus(
  value: unknown,
): value is DecisionInboxDeliveryStatus {
  return (
    typeof value === 'string' &&
    DECISION_INBOX_DELIVERY_STATUSES.some((status) => {
      return status === value
    })
  )
}
