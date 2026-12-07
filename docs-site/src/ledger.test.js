import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AMOUNT, OPENING, balanceAfter, transferRows } from './ledger.js'

const last = (rows) => rows[rows.length - 1].state

test('a settled transfer debits once', () => {
  const rows = transferRows('accept')
  assert.equal(last(rows), 'COMPLETED')
  assert.equal(balanceAfter(rows), OPENING - AMOUNT)
})

test('a rejected transfer is refunded', () => {
  const rows = transferRows('reject')
  assert.equal(last(rows), 'REVERSED')
  assert.equal(balanceAfter(rows), OPENING)
})

test('an outage holds the transfer until the partner bank returns', () => {
  assert.equal(last(transferRows('down')), 'DEBITED')
  assert.equal(last(transferRows('down', { recovered: true })), 'COMPLETED')
})

test('replaying a request never moves money again', () => {
  for (const scenario of ['accept', 'reject', 'down']) {
    assert.equal(balanceAfter(transferRows(scenario, { replays: 3 })), balanceAfter(transferRows(scenario)))
  }
})
