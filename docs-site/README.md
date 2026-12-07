# SentinelBank overview page

A single page that lets a visitor run the transfer saga in the browser: the partner bank accepts, rejects or is down, and a repeated request moves no money. It is a model for explaining the design and does not call the backend. Built with Vite, React and Framer Motion.

```bash
npm ci
npm run dev       # local development
npm test          # checks the ledger model
npm run build     # output in dist/
```

## Publish it

1. In the repository, open Settings, then Pages, and set the source to "GitHub Actions".
2. Open the Actions tab and run "Deploy overview page".

The page will be at `https://nayeemshaik29.github.io/SentinelBank/`.
