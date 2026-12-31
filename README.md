# Mizan API

REST API for [Mizan](https://github.com/ebraheemhany/mizan_front), a multi-tenant CRM and accounting system for Egyptian companies.

**[Live site](https://mizanfront-production.up.railway.app/en)** · **[Front end](https://github.com/ebraheemhany/mizan_front)**

## What it handles

- **Double-entry ledger:** invoices, payments, expenses and payroll post their own journal entries. Closed months are locked, and only the owner can reopen one.
- **Access control:** owner, accountant, sales and viewer roles, plus custom roles, all enforced by the API.
- **Sign-in:** short-lived JWT access tokens with refresh tokens, Google sign-in, email verification, team invitations and password reset. Passwords are hashed with Argon2.
- **Payments:** subscriptions and invoice payments through Paymob, confirmed by webhook.
- **Scheduled jobs:** recurring invoices, subscription renewals and encrypted nightly database backups.
- **Assistant:** answers questions about the company's data and proposes changes, which run only after the user confirms them.

Egyptian Tax Authority e-invoicing is built but not in production yet.

## Stack

Node.js 24, Express 5, TypeScript, PostgreSQL, Prisma 7, Zod, Pino, Vitest and Supertest. GitHub Actions runs the type check, build and tests on each push to `main` and each pull request.

## Run it locally

You need Node 24 and PostgreSQL.

```bash
npm install
cp .env.example .env     # set DATABASE_URL and JWT_SECRET
npm run db:migrate
npm run dev              # http://localhost:4000
```

Email, Google sign-in, Paymob and the assistant are optional in development. [`.env.example`](.env.example) explains each variable.

## Tests

The tests run against a real PostgreSQL database. `TEST_DATABASE_URL` must point to one whose name ends in `_test`, because it gets wiped.

```bash
npm test
npm run typecheck
```

## Where things live

| Path | Contents |
| --- | --- |
| `src/modules` | One folder per feature: routes, schemas, service |
| `src/middleware` | Auth, validation, rate limits, errors |
| `src/lib` | Money, dates, permissions, mail, encryption |
| `prisma` | Schema and migrations |
| `postman` | Requests for the team and invitations flow |
