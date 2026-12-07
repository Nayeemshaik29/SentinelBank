// A browser-only model of the transfer saga. Amounts are in minor units (paise or cents).
export const OPENING = 100000
export const AMOUNT = 25000

const row = (id, entry, service, state, note, move = 0) => ({ id, entry, service, state, note, move })

const start = [
  row('pending', 'Transfer recorded', 'transaction-service', 'PENDING',
    'The request and its Idempotency-Key are saved before any money moves.'),
  row('debit', 'Customer account debited', 'account-service', 'DEBITED',
    'The debit is idempotent. DEBITED and the outbox event are then saved in one transaction.', -AMOUNT),
  row('publish', 'transfer.initiated published', 'transaction-service', 'DEBITED',
    'The outbox poller sends the saved event to Kafka.'),
]

const settled = [
  row('credit', 'Partner bank credits the payee', 'partner-bank-service', 'DEBITED',
    'It publishes transfer.completed.'),
  row('done', 'Transfer settled', 'transaction-service', 'COMPLETED',
    'The notification service emails the customer and the audit service records the event.'),
]

const rejected = [
  row('reject', 'Partner bank rejects the credit', 'partner-bank-service', 'DEBITED',
    'It publishes transfer.failed. In the real demo, a payee that starts with FAIL- does this.'),
  row('compensating', 'Compensation starts', 'transaction-service', 'COMPENSATING',
    'The money already left the account, so the saga has to undo it.'),
  row('refund', 'Refund to the customer', 'account-service', 'REVERSED',
    'The balance is back where it started.', AMOUNT),
]

const outage = [
  row('down', 'Partner bank is down', 'Kafka', 'DEBITED',
    'The message waits in the topic. Nothing is lost, and the transfer stays DEBITED.'),
]

export function transferRows(scenario, { recovered = false, replays = 0 } = {}) {
  const tail = scenario === 'reject' ? rejected : scenario === 'down' ? outage : settled
  const rows = [...start, ...tail, ...(scenario === 'down' && recovered ? settled : [])]
  const state = rows[rows.length - 1].state
  for (let i = 1; i <= replays; i += 1) {
    rows.push(row(`replay-${i}`, 'Same request sent again', 'transaction-service', state,
      'Same Idempotency-Key, so the first result is returned. No second debit.'))
  }
  return rows
}

export const balanceAfter = (rows) => rows.reduce((sum, r) => sum + r.move, OPENING)

export const money = (minor) =>
  (minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
