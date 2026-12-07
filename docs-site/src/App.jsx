import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { useEffect, useState } from 'react'
import { AMOUNT, balanceAfter, money, transferRows } from './ledger.js'

const REPO = 'https://github.com/Nayeemshaik29/SentinelBank'

const SCENARIOS = [
  ['accept', 'Partner bank accepts'],
  ['reject', 'Partner bank rejects'],
  ['down', 'Partner bank is down'],
]

const FAILURES = [
  ['The client retries or someone double-clicks Send', 'Idempotency keys return the first result, so money moves once.'],
  ['A service crashes between saving and publishing', 'A transactional outbox saves the event in the same database transaction as the state change.'],
  ['Kafka delivers a message twice', 'Consumers record processed event ids and skip repeats.'],
  ['Two requests change one balance at the same time', 'Optimistic locking makes the loser retry instead of overwriting.'],
  ['The partner bank rejects after the debit', 'The saga compensates by refunding the customer.'],
  ['A message keeps failing', 'It moves to a retry topic and then a dead-letter topic.'],
]

const SERVICES = [
  ['api-gateway', 8080, 'Routing, JWT check, rate limit'],
  ['auth-service', 8081, 'Registration, login, tokens, roles'],
  ['account-service', 8082, 'Accounts, ledger, idempotent debit and credit'],
  ['transaction-service', 8083, 'Transfer API, saga state, outbox'],
  ['partner-bank-service', 8084, 'Mock counterparty bank'],
  ['fraud-service', 8085, 'Flags large, round, rapid or new-payee transfers'],
  ['notification-service', 8086, 'Email on completion or failure'],
  ['audit-service', 8087, 'Append-only event trail'],
  ['ai-agent-service', 8088, 'Read-only spending assistant'],
]

function Ledger() {
  const reduce = useReducedMotion()
  const [run, setRun] = useState({ scenario: 'reject', recovered: false, replays: 0, id: 0 })
  const [shown, setShown] = useState(0)
  const rows = transferRows(run.scenario, run)
  const visible = rows.slice(0, reduce ? rows.length : shown)
  const playing = visible.length < rows.length
  const current = visible[visible.length - 1]

  useEffect(() => {
    if (reduce || shown >= rows.length) return undefined
    const timer = setTimeout(() => setShown((n) => n + 1), shown === 0 ? 250 : 800)
    return () => clearTimeout(timer)
  }, [reduce, shown, rows.length])

  const pick = (scenario) => {
    setRun((r) => ({ scenario, recovered: false, replays: 0, id: r.id + 1 }))
    setShown(0)
  }

  return (
    <section className="ledger" aria-labelledby="ledger-title">
      <h2 id="ledger-title">Send {money(AMOUNT)} and choose what goes wrong</h2>
      <div className="choices" role="group" aria-label="What the partner bank does">
        {SCENARIOS.map(([key, label]) => (
          <button key={key} type="button" aria-pressed={run.scenario === key} onClick={() => pick(key)}>
            {label}
          </button>
        ))}
      </div>

      <div className="balance">
        <span>Customer balance</span>
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.output
            key={balanceAfter(visible)}
            initial={{ opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -14 }}
          >
            {money(balanceAfter(visible))}
          </motion.output>
        </AnimatePresence>
      </div>

      <ol className="rows">
        {visible.map((r) => (
          <motion.li key={`${run.id}-${r.id}`} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}>
            <div className="what">
              <strong>{r.entry}</strong>
              <span>{r.note}</span>
              <code>{r.service}</code>
            </div>
            <span className="amount">{r.move ? `${r.move > 0 ? '+' : '−'}${money(Math.abs(r.move))}` : ''}</span>
            <span className={`state ${r.state.toLowerCase()}`}>{r.state}</span>
          </motion.li>
        ))}
      </ol>

      <p className="sr-only" role="status">
        {!playing && current ? `Transfer is ${current.state}. Balance ${money(balanceAfter(visible))}.` : ''}
      </p>

      <div className="followups">
        <button type="button" disabled={playing} onClick={() => setRun((r) => ({ ...r, replays: r.replays + 1 }))}>
          Send the same request again
        </button>
        {run.scenario === 'down' && !run.recovered && (
          <button type="button" disabled={playing} onClick={() => setRun((r) => ({ ...r, recovered: true, replays: 0 }))}>
            Bring the partner bank back
          </button>
        )}
      </div>
      <p className="fineprint">A model that runs in your browser. It is not connected to the backend, and the amounts are examples.</p>
    </section>
  )
}

export default function App() {
  return (
    <>
      <main>
        <header>
          <h1>SentinelBank</h1>
          <p>How do you move money correctly when networks fail, messages repeat and services crash?</p>
          <a href={REPO}>Read the code on GitHub</a>
        </header>

        <Ledger />

        <section aria-labelledby="failures">
          <h2 id="failures">What can go wrong, and what handles it</h2>
          <dl>
            {FAILURES.map(([problem, answer]) => (
              <div key={problem}>
                <dt>{problem}</dt>
                <dd>{answer}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section aria-labelledby="services">
          <h2 id="services">Nine services</h2>
          <p>Java 25 and Spring Boot behind one gateway, with an Angular app, PostgreSQL, MongoDB and Kafka.</p>
          <table>
            <thead>
              <tr><th scope="col">Service</th><th scope="col">Port</th><th scope="col">Job</th></tr>
            </thead>
            <tbody>
              {SERVICES.map(([name, port, job]) => (
                <tr key={name}><th scope="row">{name}</th><td>{port}</td><td>{job}</td></tr>
              ))}
            </tbody>
          </table>
        </section>

        <section aria-labelledby="run">
          <h2 id="run">Run the whole system</h2>
          <p>With Docker installed, clone the repository and start everything:</p>
          <pre tabIndex={0}><code>docker compose -f infra/docker-compose.yml up -d</code></pre>
          <p>The app opens at <code>http://localhost:4200</code>. The <a href={`${REPO}#getting-started`}>getting started guide</a> lists the demo users.</p>
        </section>
      </main>
      <footer>
        Built by Shaik Nayeem Basha, Associate Software Engineer.{' '}
        <a href="https://github.com/Nayeemshaik29">GitHub</a>{' '}
        <a href="https://www.linkedin.com/in/nayeem-shaik29/">LinkedIn</a>
      </footer>
    </>
  )
}
